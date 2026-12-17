import {
  AccountEpoch,
  AccountHandleId,
  type AccountCooldown,
  type AccountFailoverError,
  type AdapterFenceBoundary,
  type AdapterFenceToken,
  type FailoverBetweenTurnsInput,
  type FailoverBetweenTurnsResult,
  type FailoverStatus,
  type FailoverStatusInput,
  HumanFloorBlockedError,
  NonNegativeInt,
  ProviderDriverKind,
  type RecordAccountCooldownInput,
  RunId,
  StaleAccountFencedError,
  type SwitchHumanAccountInput,
  type SwitchHumanAccountResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { makeHostAccountMutationQueue } from "./HostAccountMutationQueue.ts";
import * as FailoverTestHooks from "./testHooks.ts";

export class AdapterFenceGuard extends Context.Service<
  AdapterFenceGuard,
  {
    readonly assertActive: (
      token: AdapterFenceToken,
      boundary: AdapterFenceBoundary,
    ) => Effect.Effect<void, StaleAccountFencedError>;
    readonly activeEpoch: (threadId: ThreadId) => Effect.Effect<AccountEpoch>;
  }
>()("t3/phase2/failover/service/AdapterFenceGuard") {}

export class AccountFailoverService extends Context.Service<
  AccountFailoverService,
  {
    readonly getStatus: (
      input: FailoverStatusInput,
    ) => Effect.Effect<FailoverStatus, AccountFailoverError>;
    readonly failoverBetweenTurns: (
      input: FailoverBetweenTurnsInput,
    ) => Effect.Effect<FailoverBetweenTurnsResult, AccountFailoverError>;
    readonly switchHumanAccount: (
      input: SwitchHumanAccountInput,
    ) => Effect.Effect<SwitchHumanAccountResult, AccountFailoverError>;
    readonly recordCooldown: (
      input: RecordAccountCooldownInput,
    ) => Effect.Effect<AccountCooldown, AccountFailoverError>;
  }
>()("t3/phase2/failover/service/AccountFailoverService") {}

interface EpochRow {
  readonly thread_id: string;
  readonly provider_driver: string;
  readonly active_handle_id: string | null;
  readonly account_epoch: number;
  readonly human_floor_epoch: number;
  readonly active_run_id: string | null;
  readonly updated_at: string;
}

interface CooldownRow {
  readonly handle_id: string;
  readonly provider_driver: string;
  readonly resets_at: string | null;
  readonly attempt_count: number;
  readonly exhausted_until: string | null;
}

const parseEpochMillis = (iso: string | null): number | null => {
  if (iso === null) return null;
  const parsed = DateTime.make(iso);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : null;
};

const isCooldownActive = (resetsAt: string | null, nowMs: number): boolean => {
  if (resetsAt === null) return true;
  const resetsAtMs = parseEpochMillis(resetsAt);
  return resetsAtMs === null || resetsAtMs > nowMs;
};

const readEpochRow = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<EpochRow>`
    SELECT
      thread_id,
      provider_driver,
      active_handle_id,
      account_epoch,
      human_floor_epoch,
      active_run_id,
      updated_at
    FROM phase2_account_epochs
    WHERE thread_id = ${threadId}
  `.pipe(
    Effect.map((rows) => rows[0]),
    Effect.orDie,
  );

const readCooldownsByDriver = (sql: SqlClient.SqlClient, providerDriver: ProviderDriverKind) =>
  sql<CooldownRow>`
    SELECT
      handle_id,
      provider_driver,
      resets_at,
      attempt_count,
      exhausted_until
    FROM phase2_account_cooldowns
    WHERE provider_driver = ${providerDriver}
    ORDER BY handle_id
  `.pipe(Effect.orDie);

const readCooldownByHandle = (sql: SqlClient.SqlClient, handleId: AccountHandleId) =>
  sql<CooldownRow>`
    SELECT
      handle_id,
      provider_driver,
      resets_at,
      attempt_count,
      exhausted_until
    FROM phase2_account_cooldowns
    WHERE handle_id = ${handleId}
  `.pipe(
    Effect.map((rows) => rows[0]),
    Effect.orDie,
  );

const toCooldownRecord = (row: CooldownRow): AccountCooldown => ({
  handleId: AccountHandleId.make(row.handle_id),
  providerDriver: ProviderDriverKind.make(row.provider_driver),
  resetsAt: row.resets_at,
  attemptCount: NonNegativeInt.make(row.attempt_count),
  exhaustedUntil: row.exhausted_until,
});

interface ChainState {
  readonly attempted: ReadonlySet<AccountHandleId>;
  readonly exhaustedNextResetAtMs: number | null;
}

const EMPTY_HANDLES: ReadonlySet<AccountHandleId> = new Set();

const effectiveChainAttempted = (
  chain: ChainState | undefined,
  isPausedExhausted: boolean,
  nowMs: number,
): ReadonlySet<AccountHandleId> => {
  if (chain === undefined) {
    return EMPTY_HANDLES;
  }
  if (
    isPausedExhausted &&
    chain.exhaustedNextResetAtMs !== null &&
    nowMs >= chain.exhaustedNextResetAtMs
  ) {
    return EMPTY_HANDLES;
  }
  return chain.attempted;
};

const selectCandidate = (input: {
  readonly pool: ReadonlyArray<AccountHandleId>;
  readonly failedHandleId: AccountHandleId;
  readonly cooldownRows: ReadonlyArray<CooldownRow>;
  readonly attempted: ReadonlySet<AccountHandleId>;
  readonly nowMs: number;
}): AccountHandleId | null => {
  const cooldowns = new Map<AccountHandleId, CooldownRow>(
    input.cooldownRows.map((row) => [AccountHandleId.make(row.handle_id), row]),
  );

  for (const candidate of input.pool) {
    if (candidate === input.failedHandleId) continue;
    if (input.attempted.has(candidate)) continue;

    const cooldown = cooldowns.get(candidate);
    if (cooldown !== undefined && isCooldownActive(cooldown.resets_at, input.nowMs)) {
      continue;
    }

    return candidate;
  }

  return null;
};

const earliestNextResetAt = (
  pool: ReadonlyArray<AccountHandleId>,
  cooldownRows: ReadonlyArray<CooldownRow>,
  failedHandleId: AccountHandleId,
  failedResetsAt: string | null,
  nowMs: number,
): string | null => {
  const poolSet = new Set(pool);
  let earliest: { readonly iso: string; readonly ms: number } | undefined;

  const consider = (iso: string | null) => {
    const ms = parseEpochMillis(iso);
    if (iso === null || ms === null || ms <= nowMs) return;
    if (earliest === undefined || ms < earliest.ms) {
      earliest = { iso, ms };
    }
  };

  for (const row of cooldownRows) {
    const handleId = AccountHandleId.make(row.handle_id);
    if (handleId === failedHandleId) continue;
    if (poolSet.size === 0 || poolSet.has(handleId)) {
      consider(row.resets_at);
    }
  }
  if (poolSet.size === 0 || poolSet.has(failedHandleId)) {
    consider(failedResetsAt);
  }

  return earliest?.iso ?? null;
};

const makeAdapterFenceGuard = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const assertActive = Effect.fn("Phase2Failover.assertFence")(function* (
    token: AdapterFenceToken,
    boundary: AdapterFenceBoundary,
  ) {
    const row = yield* readEpochRow(sql, token.threadId);
    const activeEpochValue = AccountEpoch.make(row?.account_epoch ?? 0);
    const isMatch =
      row !== undefined &&
      row.active_handle_id !== null &&
      row.account_epoch === token.accountEpoch &&
      (row.active_run_id === null || row.active_run_id === token.runId);
    if (isMatch) {
      return;
    }

    const handleId =
      row?.active_handle_id !== null && row?.active_handle_id !== undefined
        ? AccountHandleId.make(row.active_handle_id)
        : undefined;

    yield* Effect.logWarning("stale_account_fenced", {
      threadId: token.threadId,
      runId: token.runId,
      tokenEpoch: token.accountEpoch,
      activeEpoch: activeEpochValue,
      boundary,
      ...(handleId === undefined ? {} : { handleId }),
    });

    return yield* new StaleAccountFencedError({
      threadId: token.threadId,
      runId: token.runId,
      tokenEpoch: token.accountEpoch,
      activeEpoch: activeEpochValue,
      boundary,
      ...(handleId === undefined ? {} : { handleId }),
    });
  });

  const activeEpoch = Effect.fn("Phase2Failover.activeEpoch")(function* (threadId: ThreadId) {
    const row = yield* readEpochRow(sql, threadId);
    return AccountEpoch.make(row?.account_epoch ?? 0);
  });

  return AdapterFenceGuard.of({ assertActive, activeEpoch });
});

const makeAccountFailover = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const hooks = Option.getOrUndefined(
    yield* Effect.serviceOption(FailoverTestHooks.AccountFailoverTestHooks),
  );
  const providerInstances = yield* Effect.serviceOption(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
  );
  const queue = makeHostAccountMutationQueue();
  const chainByThread = new Map<ThreadId, ChainState>();

  const resolvePool = Effect.fn("Phase2Failover.resolvePool")(function* (
    providerDriver: ProviderDriverKind,
  ) {
    if (hooks?.accountPool !== undefined) {
      return hooks.accountPool.get(providerDriver) ?? [];
    }
    if (Option.isSome(providerInstances)) {
      const instances = yield* providerInstances.value.listInstances;
      return instances
        .filter((instance) => instance.enabled && instance.driverKind === providerDriver)
        .map((instance) => AccountHandleId.make(instance.instanceId));
    }
    return [] as ReadonlyArray<AccountHandleId>;
  });

  const revokeAndDrainEpoch = Effect.fn("Phase2Failover.revokeAndDrainEpoch")(function* (token: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly accountEpoch: AccountEpoch;
  }) {
    if (hooks?.onEpochDrain === undefined) return;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql
      .withTransaction(
        sql`
          UPDATE phase2_account_epochs
          SET active_handle_id = NULL,
              updated_at = ${updatedAt}
          WHERE thread_id = ${token.threadId}
        `,
      )
      .pipe(Effect.orDie);
    yield* hooks.onEpochDrain(token);
  });

  const upsertEpochRow = (input: {
    readonly threadId: ThreadId;
    readonly providerDriver: ProviderDriverKind;
    readonly activeHandleId: AccountHandleId | null;
    readonly accountEpoch: AccountEpoch;
    readonly humanFloorEpoch: AccountEpoch;
    readonly activeRunId: RunId | null;
    readonly updatedAt: string;
  }) => sql`
    INSERT INTO phase2_account_epochs (
      thread_id,
      provider_driver,
      active_handle_id,
      account_epoch,
      human_floor_epoch,
      active_run_id,
      updated_at
    ) VALUES (
      ${input.threadId},
      ${input.providerDriver},
      ${input.activeHandleId},
      ${input.accountEpoch},
      ${input.humanFloorEpoch},
      ${input.activeRunId},
      ${input.updatedAt}
    )
    ON CONFLICT (thread_id) DO UPDATE SET
      active_handle_id = excluded.active_handle_id,
      account_epoch = excluded.account_epoch,
      human_floor_epoch = excluded.human_floor_epoch,
      active_run_id = excluded.active_run_id,
      updated_at = excluded.updated_at
  `;

  const upsertCooldownRow = (input: {
    readonly handleId: AccountHandleId;
    readonly providerDriver: ProviderDriverKind;
    readonly resetsAt: string | null;
    readonly attemptCount: number;
    readonly exhaustedUntil: string | null;
  }) => sql`
    INSERT INTO phase2_account_cooldowns (
      handle_id,
      provider_driver,
      resets_at,
      attempt_count,
      exhausted_until
    ) VALUES (
      ${input.handleId},
      ${input.providerDriver},
      ${input.resetsAt},
      ${input.attemptCount},
      ${input.exhaustedUntil}
    )
    ON CONFLICT (handle_id) DO UPDATE SET
      provider_driver = excluded.provider_driver,
      resets_at = excluded.resets_at,
      attempt_count = excluded.attempt_count,
      exhausted_until = excluded.exhausted_until
  `;

  const computeNextAttemptCount = (
    existing: CooldownRow | undefined,
    providerDriver: ProviderDriverKind,
    resetsAt: string | null,
    nowMs: number,
    preserveIfSamePause: boolean,
  ): number => {
    if (existing === undefined || existing.provider_driver !== providerDriver) {
      return 1;
    }
    if (preserveIfSamePause && existing.resets_at === resetsAt) {
      return existing.attempt_count;
    }
    return isCooldownActive(existing.resets_at, nowMs) ? existing.attempt_count + 1 : 1;
  };

  const getStatus = Effect.fn("Phase2Failover.getStatus")(function* (input: FailoverStatusInput) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const row = yield* readEpochRow(sql, input.threadId);
    const cooldownRows = yield* readCooldownsByDriver(sql, input.providerDriver);
    const activeCooldowns = cooldownRows
      .filter((cooldown) => isCooldownActive(cooldown.resets_at, nowMs))
      .map(toCooldownRecord);

    if (row === undefined || row.provider_driver !== input.providerDriver) {
      return {
        threadId: input.threadId,
        providerDriver: input.providerDriver,
        activeHandleId: null,
        accountEpoch: AccountEpoch.make(row?.account_epoch ?? 0),
        humanFloorEpoch: AccountEpoch.make(row?.human_floor_epoch ?? 0),
        activeRunId: null,
        state: "BOUND" as const,
        cooldowns: activeCooldowns,
        updatedAt: row?.updated_at ?? DateTime.formatIso(now),
      };
    }

    const activeHandleId =
      row.active_handle_id === null ? null : AccountHandleId.make(row.active_handle_id);
    const accountEpoch = AccountEpoch.make(row.account_epoch);
    const humanFloorEpoch = AccountEpoch.make(row.human_floor_epoch);
    const activeRunId = row.active_run_id === null ? null : RunId.make(row.active_run_id);
    const state =
      activeHandleId === null && accountEpoch > 0
        ? ("PAUSED_EXHAUSTED" as const)
        : accountEpoch > humanFloorEpoch
          ? ("ROTATED" as const)
          : ("BOUND" as const);

    return {
      threadId: input.threadId,
      providerDriver: input.providerDriver,
      activeHandleId,
      accountEpoch,
      humanFloorEpoch,
      activeRunId,
      state,
      cooldowns: activeCooldowns,
      updatedAt: row.updated_at,
    };
  });

  const staleFenceError = (
    row: EpochRow | undefined,
    threadId: ThreadId,
    runId: RunId,
    tokenEpoch: AccountEpoch,
  ) => {
    const currentEpoch = AccountEpoch.make(row?.account_epoch ?? 0);
    const handleId =
      row?.active_handle_id !== null && row?.active_handle_id !== undefined
        ? AccountHandleId.make(row.active_handle_id)
        : undefined;
    return new StaleAccountFencedError({
      threadId,
      runId,
      tokenEpoch,
      activeEpoch: currentEpoch,
      boundary: "event_sink",
      ...(handleId === undefined ? {} : { handleId }),
    });
  };

  const switchHumanAccount = Effect.fn("Phase2Failover.switchHumanAccount")(function* (
    input: SwitchHumanAccountInput,
  ) {
    return yield* queue.withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const row = yield* readEpochRow(sql, input.threadId);
        const currentEpoch = AccountEpoch.make(row?.account_epoch ?? 0);

        if (row !== undefined && row.provider_driver !== input.providerDriver) {
          return yield* staleFenceError(
            row,
            input.threadId,
            input.activeRunId ?? RunId.make("human-switch"),
            currentEpoch,
          );
        }

        if (row !== undefined && currentEpoch > 0 && row.active_handle_id !== null) {
          yield* revokeAndDrainEpoch({
            threadId: input.threadId,
            runId:
              row.active_run_id !== null
                ? RunId.make(row.active_run_id)
                : (input.activeRunId ?? RunId.make("human-switch")),
            accountEpoch: currentEpoch,
          });
        }

        const nextEpoch = AccountEpoch.make(currentEpoch + 1);
        const updatedAt = DateTime.formatIso(yield* DateTime.now);

        yield* sql
          .withTransaction(
            upsertEpochRow({
              threadId: input.threadId,
              providerDriver: input.providerDriver,
              activeHandleId: input.targetHandleId,
              accountEpoch: nextEpoch,
              humanFloorEpoch: nextEpoch,
              activeRunId: input.activeRunId,
              updatedAt,
            }),
          )
          .pipe(Effect.orDie);

        chainByThread.delete(input.threadId);

        return {
          threadId: input.threadId,
          activeHandleId: input.targetHandleId,
          accountEpoch: nextEpoch,
          humanFloorEpoch: nextEpoch,
        };
      }),
    );
  });

  const validateFailoverEpoch = Effect.fn("Phase2Failover.validateFailoverEpoch")(function* (
    row: EpochRow | undefined,
    input: FailoverBetweenTurnsInput,
  ) {
    const currentEpoch = AccountEpoch.make(row?.account_epoch ?? 0);
    const humanFloorEpoch = AccountEpoch.make(row?.human_floor_epoch ?? 0);

    if (row !== undefined && row.provider_driver !== input.providerDriver) {
      return yield* staleFenceError(row, input.threadId, input.runId, input.expectedEpoch);
    }
    if (input.expectedEpoch < humanFloorEpoch) {
      return yield* new HumanFloorBlockedError({
        threadId: input.threadId,
        requestedEpoch: input.expectedEpoch,
        humanFloorEpoch,
      });
    }
    if (input.expectedEpoch !== currentEpoch) {
      return yield* staleFenceError(row, input.threadId, input.runId, input.expectedEpoch);
    }
    return { currentEpoch, humanFloorEpoch };
  });

  const failoverBetweenTurns = Effect.fn("Phase2Failover.failoverBetweenTurns")(function* (
    input: FailoverBetweenTurnsInput,
  ) {
    yield* queue.withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const row = yield* readEpochRow(sql, input.threadId);
        const { currentEpoch } = yield* validateFailoverEpoch(row, input);
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const pool = yield* resolvePool(input.providerDriver);
        const cooldownRows = yield* readCooldownsByDriver(sql, input.providerDriver);
        const isPausedExhausted =
          row !== undefined && row.active_handle_id === null && currentEpoch > 0;
        const attempted = effectiveChainAttempted(
          chainByThread.get(input.threadId),
          isPausedExhausted,
          nowMs,
        );
        return selectCandidate({
          pool,
          failedHandleId: input.failedHandleId,
          cooldownRows,
          attempted,
          nowMs,
        });
      }),
    );

    // Run outside the per-thread queue so concurrent human switches can advance humanFloorEpoch.
    if (hooks?.beforeFailoverCommit !== undefined) {
      yield* hooks.beforeFailoverCommit;
    }

    return yield* queue.withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const row = yield* readEpochRow(sql, input.threadId);
        const { currentEpoch, humanFloorEpoch } = yield* validateFailoverEpoch(row, input);

        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const updatedAt = DateTime.formatIso(now);
        const pool = yield* resolvePool(input.providerDriver);
        const cooldownRows = yield* readCooldownsByDriver(sql, input.providerDriver);
        const isPausedExhausted =
          row !== undefined && row.active_handle_id === null && currentEpoch > 0;
        const attempted = effectiveChainAttempted(
          chainByThread.get(input.threadId),
          isPausedExhausted,
          nowMs,
        );
        const nextHandle = selectCandidate({
          pool,
          failedHandleId: input.failedHandleId,
          cooldownRows,
          attempted,
          nowMs,
        });

        if (row !== undefined && currentEpoch > 0 && row.active_handle_id !== null) {
          yield* revokeAndDrainEpoch({
            threadId: input.threadId,
            runId: row.active_run_id !== null ? RunId.make(row.active_run_id) : input.runId,
            accountEpoch: currentEpoch,
          });
        }

        const alreadyPaused = isPausedExhausted && nextHandle === null;
        const nextEpoch = alreadyPaused ? currentEpoch : AccountEpoch.make(currentEpoch + 1);

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const existingFailedCooldown = yield* readCooldownByHandle(sql, input.failedHandleId);
              const attemptCount = computeNextAttemptCount(
                existingFailedCooldown,
                input.providerDriver,
                input.resetsAt,
                nowMs,
                alreadyPaused,
              );
              yield* upsertCooldownRow({
                handleId: input.failedHandleId,
                providerDriver: input.providerDriver,
                resetsAt: input.resetsAt,
                attemptCount,
                exhaustedUntil: input.resetsAt,
              });
              if (nextHandle !== null) {
                yield* sql`
                  DELETE FROM phase2_account_cooldowns
                  WHERE handle_id = ${nextHandle}
                `;
              }
              yield* upsertEpochRow({
                threadId: input.threadId,
                providerDriver: input.providerDriver,
                activeHandleId: nextHandle,
                accountEpoch: nextEpoch,
                humanFloorEpoch,
                activeRunId: input.runId,
                updatedAt,
              });
            }),
          )
          .pipe(Effect.orDie);

        const nextAttempted = new Set(attempted);
        nextAttempted.add(input.failedHandleId);

        if (nextHandle !== null) {
          chainByThread.set(input.threadId, {
            attempted: nextAttempted,
            exhaustedNextResetAtMs: null,
          });
          return {
            threadId: input.threadId,
            state: "ROTATED" as const,
            activeHandleId: nextHandle,
            accountEpoch: nextEpoch,
            fenceToken: {
              threadId: input.threadId,
              runId: input.runId,
              accountEpoch: nextEpoch,
            },
            nextResetAt: null,
          };
        }

        const nextResetAt = earliestNextResetAt(
          pool,
          cooldownRows,
          input.failedHandleId,
          input.resetsAt,
          nowMs,
        );
        chainByThread.set(input.threadId, {
          attempted: nextAttempted,
          exhaustedNextResetAtMs: nextResetAt === null ? null : parseEpochMillis(nextResetAt),
        });

        return {
          threadId: input.threadId,
          state: "PAUSED_EXHAUSTED" as const,
          activeHandleId: null,
          accountEpoch: nextEpoch,
          fenceToken: null,
          nextResetAt,
        };
      }),
    );
  });

  const recordCooldown = Effect.fn("Phase2Failover.recordCooldown")(function* (
    input: RecordAccountCooldownInput,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const attemptCount = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* readCooldownByHandle(sql, input.handleId);
          const nextAttemptCount = computeNextAttemptCount(
            existing,
            input.providerDriver,
            input.resetsAt,
            nowMs,
            false,
          );
          yield* upsertCooldownRow({
            handleId: input.handleId,
            providerDriver: input.providerDriver,
            resetsAt: input.resetsAt,
            attemptCount: nextAttemptCount,
            exhaustedUntil: input.resetsAt,
          });
          return nextAttemptCount;
        }),
      )
      .pipe(Effect.orDie);

    return {
      handleId: input.handleId,
      providerDriver: input.providerDriver,
      resetsAt: input.resetsAt,
      attemptCount: NonNegativeInt.make(attemptCount),
      exhaustedUntil: input.resetsAt,
    };
  });

  return AccountFailoverService.of({
    getStatus,
    failoverBetweenTurns,
    switchHumanAccount,
    recordCooldown,
  });
});

export const layerAdapterFenceGuard = Layer.effect(AdapterFenceGuard, makeAdapterFenceGuard);

const layerAccountFailover = Layer.effect(AccountFailoverService, makeAccountFailover);

export const layer = Layer.mergeAll(layerAdapterFenceGuard, layerAccountFailover);
