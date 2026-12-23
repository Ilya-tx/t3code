import {
  type AccountCooldown,
  AccountEpoch,
  AccountHandleId,
  AccountPinRefusedError,
  type FailoverStatus,
  type FailoverStatusInput,
  type SetAccountPinInput,
} from "@t3tools/contracts/phase2/failover";
import { NonNegativeInt, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as DueHint from "../../scheduling/DueHint.ts";
import { layerAdapterFenceGuard } from "./fenceGuard.ts";

type SessionStopper = (threadId: ThreadId) => Effect.Effect<void>;

export interface ThreadAccountBinding {
  readonly accountEpoch: AccountEpoch;
  readonly pinned: boolean;
}

/**
 * Which account (provider instance) each thread is bound to. A thread gets a row when it is first
 * pinned or first moved by a usage limit; without one the fences and this service stay out of the way.
 */
export class AccountFailoverService extends Context.Service<
  AccountFailoverService,
  {
    readonly getStatus: (input: FailoverStatusInput) => Effect.Effect<FailoverStatus>;
    readonly getBinding: (threadId: ThreadId) => Effect.Effect<ThreadAccountBinding | undefined>;
    /** Pins the thread to the account it is on, or releases that pin. Never moves the thread. */
    readonly setPin: (
      input: SetAccountPinInput,
    ) => Effect.Effect<FailoverStatus, AccountPinRefusedError>;
    /**
     * Drains the thread's old account and binds the new one, before the switch commits and under
     * the thread's lock. Succeeds with the undo for a commit that does not land.
     */
    readonly beginSwitch: (input: {
      readonly threadId: ThreadId;
      readonly target: ProviderInstanceId;
      /** The run whose usage limit caused the switch; null for a switch a person made. */
      readonly limitedRunId: RunId | null;
    }) => Effect.Effect<Effect.Effect<void>>;
    readonly recordCooldown: (input: {
      readonly handleId: AccountHandleId;
      readonly providerDriver: ProviderDriverKind;
      readonly resetsAt: string;
    }) => Effect.Effect<void>;
    /** Accounts of the driver whose usage limit has not reset yet. */
    readonly activeCooldowns: (
      providerDriver: ProviderDriverKind,
    ) => Effect.Effect<ReadonlyArray<AccountCooldown>>;
    readonly registerSessionStopper: (
      stopper: SessionStopper,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** When the limit sweep next has work; releasing a pin makes it due. */
    readonly limitDue: ReturnType<typeof DueHint.make>;
  }
>()("t3/phase2/failover/service/AccountFailoverService") {}

interface EpochRow {
  readonly thread_id: string;
  readonly provider_driver: string;
  readonly active_handle_id: string | null;
  readonly account_epoch: number;
  /** Equal to the epoch while pinned, else behind it. */
  readonly human_floor_epoch: number;
  /** The limited run this account took over from. */
  readonly active_run_id: string | null;
  readonly updated_at: string;
}

const isPinned = (row: EpochRow | undefined) =>
  row !== undefined && row.human_floor_epoch > 0 && row.human_floor_epoch === row.account_epoch;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const providerInstances = yield* Effect.serviceOption(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
  );
  const stoppers = new Set<SessionStopper>();
  const limitDue = DueHint.make();

  const driverOf = (instanceId: ProviderInstanceId) =>
    Option.isNone(providerInstances)
      ? Effect.undefined
      : Effect.map(
          providerInstances.value.getInstance(instanceId),
          (instance) => instance?.driverKind,
        );

  // A stop in the middle of a switch can leave the row revoked or ahead of the thread. No session
  // is live yet, so the account the thread is on is the one bound.
  const staleBindings = yield* sql<{
    readonly thread_id: string;
    readonly provider_instance_id: string;
    readonly default_provider: string;
  }>`
    SELECT binding.thread_id, thread.provider_instance_id, thread.default_provider
    FROM phase2_account_epochs AS binding
    INNER JOIN orchestration_v2_projection_threads AS thread
      ON thread.thread_id = binding.thread_id
    WHERE binding.active_handle_id IS NOT thread.provider_instance_id
  `.pipe(Effect.orDie);
  for (const stale of staleBindings) {
    const provider_driver =
      (yield* driverOf(ProviderInstanceId.make(stale.provider_instance_id))) ??
      stale.default_provider;
    yield* sql`
      UPDATE phase2_account_epochs
      SET active_run_id = NULL,
          active_handle_id = ${stale.provider_instance_id},
          provider_driver = ${provider_driver},
          account_epoch = MAX(account_epoch, 1)
      WHERE thread_id = ${stale.thread_id}
    `.pipe(Effect.orDie);
  }

  const readRow = (threadId: ThreadId) =>
    sql<EpochRow>`SELECT * FROM phase2_account_epochs WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.orDie,
    );

  const writeRow = (row: EpochRow) =>
    sql`
      INSERT INTO phase2_account_epochs ${sql.insert({ ...row })}
      ON CONFLICT (thread_id) DO UPDATE SET
        provider_driver = excluded.provider_driver,
        active_handle_id = excluded.active_handle_id,
        account_epoch = excluded.account_epoch,
        human_floor_epoch = excluded.human_floor_epoch,
        active_run_id = excluded.active_run_id,
        updated_at = excluded.updated_at
    `.pipe(Effect.asVoid, Effect.orDie);

  const activeCooldowns = Effect.fn("Phase2Failover.activeCooldowns")(function* (
    providerDriver: ProviderDriverKind,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql<{
      readonly handle_id: string;
      readonly resets_at: string;
      readonly attempt_count: number;
    }>`
      SELECT handle_id, resets_at, attempt_count FROM phase2_account_cooldowns
      WHERE provider_driver = ${providerDriver} AND julianday(resets_at) > julianday(${now})
      ORDER BY julianday(resets_at), handle_id
    `.pipe(Effect.orDie);
    return rows.map((row): AccountCooldown => ({
      handleId: AccountHandleId.make(row.handle_id),
      providerDriver,
      resetsAt: row.resets_at,
      attemptCount: NonNegativeInt.make(row.attempt_count),
    }));
  });

  const recordCooldown = Effect.fn("Phase2Failover.recordCooldown")(function* (input: {
    readonly handleId: AccountHandleId;
    readonly providerDriver: ProviderDriverKind;
    readonly resetsAt: string;
  }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
        INSERT INTO phase2_account_cooldowns
          (handle_id, provider_driver, resets_at, attempt_count, exhausted_until)
        VALUES (${input.handleId}, ${input.providerDriver}, ${input.resetsAt}, 1, ${input.resetsAt})
        ON CONFLICT (handle_id) DO UPDATE SET
          attempt_count = CASE
            WHEN julianday(resets_at) > julianday(${now}) THEN attempt_count + 1 ELSE 1 END,
          provider_driver = excluded.provider_driver,
          resets_at = excluded.resets_at,
          exhausted_until = excluded.exhausted_until
        WHERE resets_at IS NULL
           OR julianday(resets_at) <= julianday(${now})
           OR julianday(excluded.resets_at) > julianday(resets_at)
      `;
  }, Effect.orDie);

  const getStatus = Effect.fn("Phase2Failover.getStatus")(function* (input: FailoverStatusInput) {
    const stored = yield* readRow(input.threadId);
    const row = stored?.provider_driver === input.providerDriver ? stored : undefined;
    const cooldowns = yield* activeCooldowns(input.providerDriver);
    const pool = Option.isNone(providerInstances)
      ? []
      : (yield* providerInstances.value.listInstances).filter(
          (instance) => instance.enabled && instance.driverKind === input.providerDriver,
        );
    const accounts = new Set<string>(pool.map((instance) => instance.instanceId));
    const limited = cooldowns.filter((cooldown) => accounts.has(cooldown.handleId));
    const exhausted = accounts.size > 0 && limited.length === accounts.size;
    return {
      threadId: input.threadId,
      providerDriver: input.providerDriver,
      activeHandleId:
        row === undefined || row.active_handle_id === null
          ? null
          : AccountHandleId.make(row.active_handle_id),
      accountEpoch: AccountEpoch.make(row?.account_epoch ?? 0),
      pinned: isPinned(row),
      rotatedFromRunId: row?.active_run_id == null ? null : RunId.make(row.active_run_id),
      state: exhausted
        ? ("PAUSED_EXHAUSTED" as const)
        : row?.active_run_id != null
          ? ("ROTATED" as const)
          : ("BOUND" as const),
      nextResetAt: exhausted ? (limited[0]?.resetsAt ?? null) : null,
      cooldowns,
      updatedAt: row?.updated_at ?? DateTime.formatIso(yield* DateTime.now),
    } satisfies FailoverStatus;
  });

  const getBinding = Effect.fn("Phase2Failover.getBinding")(function* (threadId: ThreadId) {
    const row = yield* readRow(threadId);
    return row === undefined
      ? undefined
      : { accountEpoch: AccountEpoch.make(row.account_epoch), pinned: isPinned(row) };
  });

  const setPin = Effect.fn("Phase2Failover.setPin")(function* (input: SetAccountPinInput) {
    // The orchestrator's own lock, so a pin never lands halfway through an account switch.
    return yield* threadCommands.withLock(
      input.threadId,
      Effect.gen(function* () {
        const [thread] = yield* sql<{ readonly provider_instance_id: string }>`
          SELECT provider_instance_id FROM orchestration_v2_projection_threads
          WHERE thread_id = ${input.threadId} AND deleted_at IS NULL
        `.pipe(Effect.orDie);
        if (thread === undefined || thread.provider_instance_id !== input.expectedHandleId) {
          return yield* new AccountPinRefusedError({ threadId: input.threadId });
        }
        const row = yield* readRow(input.threadId);
        const updated_at = DateTime.formatIso(yield* DateTime.now);
        if (input.pinned) {
          const account_epoch = Math.max(row?.account_epoch ?? 0, 1);
          yield* writeRow({
            thread_id: input.threadId,
            provider_driver: input.providerDriver,
            active_handle_id: input.expectedHandleId,
            account_epoch,
            human_floor_epoch: account_epoch,
            active_run_id: row?.active_run_id ?? null,
            updated_at,
          });
        } else if (row !== undefined) {
          yield* writeRow({ ...row, human_floor_epoch: 0, updated_at });
        }
        yield* limitDue.invalidate;
        return yield* getStatus(input);
      }),
    );
  });

  const beginSwitch: AccountFailoverService["Service"]["beginSwitch"] = Effect.fn(
    "Phase2Failover.beginSwitch",
  )(function* ({ threadId, target, limitedRunId }) {
    const row = yield* readRow(threadId);
    const unbound = row === undefined && limitedRunId === null;
    if (unbound || row?.active_handle_id === target) return Effect.void;
    const pinned = isPinned(row);
    // The sweep skips pinned threads; this catches a pin placed after it looked.
    if (pinned && limitedRunId !== null) {
      return yield* Effect.die(new Error(`Thread ${threadId} was pinned to its account.`));
    }
    const previous: EpochRow = row ?? {
      thread_id: threadId,
      provider_driver: "",
      active_handle_id: null,
      account_epoch: 0,
      human_floor_epoch: 0,
      active_run_id: null,
      updated_at: "",
    };
    const updated_at = DateTime.formatIso(yield* DateTime.now);
    const provider_driver = (yield* driverOf(target)) ?? previous.provider_driver;
    const undo =
      row === undefined
        ? sql`DELETE FROM phase2_account_epochs WHERE thread_id = ${threadId}`.pipe(
            Effect.asVoid,
            Effect.orDie,
          )
        : writeRow(row);

    return yield* Effect.gen(function* () {
      yield* writeRow({ ...previous, provider_driver, active_handle_id: null, updated_at });
      yield* Effect.forEach(stoppers, (stop) => stop(threadId), { discard: true });
      const account_epoch = previous.account_epoch + 1;
      yield* writeRow({
        thread_id: threadId,
        provider_driver,
        active_handle_id: target,
        account_epoch,
        // A person choosing another account keeps the pin, on the account they chose.
        human_floor_epoch: pinned ? account_epoch : 0,
        active_run_id: limitedRunId,
        updated_at,
      });
      return undo;
    }).pipe(Effect.onError(() => undo));
  });

  const registerSessionStopper = Effect.fn("Phase2Failover.registerSessionStopper")(function* (
    stopper: SessionStopper,
  ) {
    yield* Effect.acquireRelease(
      Effect.sync(() => stoppers.add(stopper)),
      () => Effect.sync(() => stoppers.delete(stopper)),
    );
  });

  return AccountFailoverService.of({
    getStatus,
    getBinding,
    setPin,
    beginSwitch,
    recordCooldown,
    activeCooldowns,
    registerSessionStopper,
    limitDue,
  });
});

export const layer = Layer.merge(
  layerAdapterFenceGuard,
  Layer.effect(AccountFailoverService, make).pipe(Layer.provide(ThreadCommandExecutor.layer)),
);
