import {
  AccountEpoch,
  AccountHandleId,
  type AccountCooldown,
  type AccountFailoverError,
  type FailoverBetweenTurnsInput,
  type FailoverBetweenTurnsResult,
  type FailoverStatus,
  type FailoverStatusInput,
  HumanFloorBlockedError,
  type ModelSelection,
  NonNegativeInt,
  type ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RecordAccountCooldownInput,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  RunId,
  type ServerSettings,
  StaleAccountFencedError,
  type SwitchHumanAccountInput,
  type SwitchHumanAccountResult,
  type ThreadId,
} from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { AdapterFenceGuard, layerAdapterFenceGuard } from "./fenceGuard.ts";
import { makeHostAccountMutationQueue } from "./HostAccountMutationQueue.ts";
import * as FailoverTestHooks from "./testHooks.ts";

export { AdapterFenceGuard, layerAdapterFenceGuard };

type SessionStopper = (threadId: ThreadId) => Effect.Effect<void>;

export interface ThreadAccountBinding {
  readonly threadId: ThreadId;
  readonly providerDriver: ProviderDriverKind;
  readonly activeHandleId: AccountHandleId | null;
  readonly accountEpoch: AccountEpoch;
  readonly humanFloorEpoch: AccountEpoch;
  readonly activeRunId: RunId | null;
  readonly nextReadyHandleId: AccountHandleId | null;
  readonly hasSecondaryReady: boolean;
  readonly poolHandleIds: ReadonlyArray<AccountHandleId>;
}

export interface LiveHumanAccountReleaseRuntime {
  readonly withThreadLock: <A, E, R>(
    threadId: ThreadId,
    run: (locked: {
      readonly getThreadState: Effect.Effect<
        | {
            readonly projectId: ProjectId;
            readonly modelSelection: ModelSelection;
            readonly providerInstanceId: ProviderInstanceId;
            readonly isEligible: boolean;
            readonly isIdle: boolean;
          }
        | undefined
      >;
      readonly getProviderInstanceInfo: (instanceId: ProviderInstanceId) => Effect.Effect<
        | {
            readonly driver: ProviderDriverKind;
            readonly enabled: boolean;
          }
        | undefined
      >;
      readonly setModelSelection: (input: {
        readonly commandName: string;
        readonly modelSelection: ModelSelection;
      }) => Effect.Effect<boolean>;
    }) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly getServerSettings: Effect.Effect<
    Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> | undefined
  >;
  readonly getLiveProviderInstance?: (instanceId: ProviderInstanceId) => Effect.Effect<
    | {
        readonly driverKind: ProviderDriverKind;
        readonly enabled: boolean;
        readonly snapshot:
          | {
              readonly driver: ProviderDriverKind;
              readonly enabled: boolean;
              readonly installed: boolean;
              readonly authStatus: string;
              readonly availability?: "available" | "unavailable" | undefined;
              readonly models: ReadonlyArray<{ readonly slug: string }>;
              readonly modelsIncomplete?: boolean | undefined;
            }
          | undefined;
      }
    | undefined
  >;
  readonly hasLiveProviderInstances?: Effect.Effect<boolean>;
}

export class AccountFailoverService extends Context.Service<
  AccountFailoverService,
  {
    readonly getStatus: (
      input: FailoverStatusInput,
    ) => Effect.Effect<FailoverStatus, AccountFailoverError>;
    readonly getThreadBinding: (
      threadId: ThreadId,
      options?: {
        readonly allowedHandleIds?: ReadonlyArray<AccountHandleId>;
      },
    ) => Effect.Effect<ThreadAccountBinding | undefined>;
    readonly failoverBetweenTurns: (
      input: FailoverBetweenTurnsInput & {
        readonly allowedHandleIds?: ReadonlyArray<AccountHandleId>;
      },
    ) => Effect.Effect<FailoverBetweenTurnsResult, AccountFailoverError>;
    readonly switchHumanAccount: (
      input: SwitchHumanAccountInput,
    ) => Effect.Effect<SwitchHumanAccountResult, AccountFailoverError>;
    readonly releaseHumanAccount: (
      input: SwitchHumanAccountInput,
      runtime: LiveHumanAccountReleaseRuntime | undefined,
    ) => Effect.Effect<SwitchHumanAccountResult, AccountFailoverError>;
    readonly reconcileExplicitProviderSwitch: (input: {
      readonly threadId: ThreadId;
      readonly providerDriver: ProviderDriverKind;
      readonly targetHandleId: AccountHandleId;
    }) => Effect.Effect<{
      readonly rollback: Effect.Effect<void>;
    }>;
    readonly recordCooldown: (
      input: RecordAccountCooldownInput,
    ) => Effect.Effect<AccountCooldown, AccountFailoverError>;
    readonly registerSessionStopper: (
      stopper: SessionStopper,
    ) => Effect.Effect<void, never, Scope.Scope>;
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

const filterAllowedHandles = (
  pool: ReadonlyArray<AccountHandleId>,
  allowedHandleIds: ReadonlyArray<AccountHandleId> | undefined,
): ReadonlyArray<AccountHandleId> => {
  if (allowedHandleIds === undefined) return pool;
  const allowed = new Set(allowedHandleIds);
  return pool.filter((handleId) => allowed.has(handleId));
};

const earliestNextResetAt = (
  pool: ReadonlyArray<AccountHandleId>,
  cooldownRows: ReadonlyArray<CooldownRow>,
  failedHandleId: AccountHandleId,
  failedResetsAt: string | null,
  nowMs: number,
  enforcePoolMembership = false,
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
    if ((!enforcePoolMembership && poolSet.size === 0) || poolSet.has(handleId)) {
      consider(row.resets_at);
    }
  }
  if ((!enforcePoolMembership && poolSet.size === 0) || poolSet.has(failedHandleId)) {
    consider(failedResetsAt);
  }

  return earliest?.iso ?? null;
};

const explicitAgentScope = Effect.map(Effect.context<never>(), (ctx) =>
  Context.getOrUndefined(ctx, AgentScope),
);

const makeAccountFailover = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const hooks = Option.getOrUndefined(
    yield* Effect.serviceOption(FailoverTestHooks.AccountFailoverTestHooks),
  );
  const providerInstances = yield* Effect.serviceOption(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
  );
  const layerMcpSessionRegistry = yield* Effect.serviceOption(
    McpSessionRegistry.McpSessionRegistry,
  );
  const layerProviderSessions = yield* Effect.serviceOption(
    ProviderSessionManager.ProviderSessionManagerV2,
  );
  const layerAgentScope = yield* explicitAgentScope;
  const sessionStoppers = yield* Ref.make<ReadonlySet<SessionStopper>>(new Set());
  const queue = makeHostAccountMutationQueue();
  const chainByThread = new Map<ThreadId, ChainState>();

  const registerSessionStopper = Effect.fn("Phase2Failover.registerSessionStopper")(function* (
    stopper: SessionStopper,
  ) {
    yield* Effect.acquireRelease(
      Ref.update(sessionStoppers, (current) => {
        const next = new Set(current);
        next.add(stopper);
        return next;
      }),
      () =>
        Ref.update(sessionStoppers, (current) => {
          const next = new Set(current);
          next.delete(stopper);
          return next;
        }),
    );
  });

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

  const failureKind = (cause: Cause.Cause<unknown>) =>
    Cause.hasInterrupts(cause) ? "interrupt" : Cause.hasDies(cause) ? "defect" : "failure";

  const runDrainStep = (
    warningEvent: string,
    token: { readonly threadId: ThreadId; readonly accountEpoch: AccountEpoch },
    step: Effect.Effect<unknown>,
  ): Effect.Effect<void> =>
    step.pipe(
      Effect.asVoid,
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          Effect.logWarning(warningEvent, {
            threadId: token.threadId,
            accountEpoch: token.accountEpoch,
            failureKind: failureKind(cause),
          }),
      ),
    );

  const revokeAndDrainEpoch = Effect.fn("Phase2Failover.revokeAndDrainEpoch")(function* (token: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly accountEpoch: AccountEpoch;
  }) {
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

    const mcpRegistry = Option.orElse(
      yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry),
      () => layerMcpSessionRegistry,
    );
    if (Option.isSome(mcpRegistry)) {
      yield* runDrainStep(
        "phase2.failover.revoke-mcp-session-failed",
        token,
        Effect.suspend(() => mcpRegistry.value.revokeThread(token.threadId)),
      );
    }

    const registeredStoppers = yield* Ref.get(sessionStoppers);
    if (registeredStoppers.size > 0) {
      for (const stopper of registeredStoppers) {
        yield* runDrainStep(
          "phase2.failover.stop-provider-session-failed",
          token,
          Effect.suspend(() => stopper(token.threadId)),
        );
      }
    } else {
      const providerSessions = Option.orElse(
        yield* Effect.serviceOption(ProviderSessionManager.ProviderSessionManagerV2),
        () => layerProviderSessions,
      );
      if (Option.isSome(providerSessions) && providerSessions.value.stopSession !== undefined) {
        const stopSession = providerSessions.value.stopSession;
        yield* runDrainStep(
          "phase2.failover.stop-provider-session-failed",
          token,
          Effect.suspend(() => stopSession(token.threadId).pipe(Effect.orDie)),
        );
      }
    }

    const agentScope = (yield* explicitAgentScope) ?? layerAgentScope;
    if (agentScope !== undefined) {
      yield* runDrainStep(
        "phase2.failover.agent-scope-kill-failed",
        token,
        Effect.suspend(() => agentScope.kill(token.threadId)),
      );
    }

    if (hooks?.onEpochDrain !== undefined) {
      yield* hooks.onEpochDrain(token);
    }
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
      provider_driver = excluded.provider_driver,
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
        accountEpoch: AccountEpoch.make(0),
        humanFloorEpoch: AccountEpoch.make(0),
        activeRunId: null,
        state: "BOUND" as const,
        cooldowns: activeCooldowns,
        updatedAt: DateTime.formatIso(now),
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

  const decodeProviderInstanceId = Schema.decodeEffect(ProviderInstanceId);

  const releaseHumanAccount = Effect.fn("Phase2Failover.releaseHumanAccount")(function* (
    input: SwitchHumanAccountInput,
    runtime: LiveHumanAccountReleaseRuntime | undefined,
  ) {
    if (
      runtime === undefined ||
      input.expectedEpoch === undefined ||
      input.expectedHandleId === undefined
    ) {
      return yield* staleFenceError(
        undefined,
        input.threadId,
        RunId.make("human-switch"),
        input.expectedEpoch ?? AccountEpoch.make(0),
      );
    }

    const expectedEpoch = input.expectedEpoch;
    const expectedHandleId = input.expectedHandleId;
    const targetInstanceIdOption = yield* decodeProviderInstanceId(input.targetHandleId).pipe(
      Effect.option,
    );
    const expectedInstanceIdOption = yield* decodeProviderInstanceId(expectedHandleId).pipe(
      Effect.option,
    );
    if (Option.isNone(targetInstanceIdOption) || Option.isNone(expectedInstanceIdOption)) {
      return yield* staleFenceError(
        undefined,
        input.threadId,
        RunId.make("human-switch"),
        expectedEpoch,
      );
    }
    const targetInstanceId = targetInstanceIdOption.value;

    return yield* runtime.withThreadLock(input.threadId, (locked) =>
      queue.withThreadLock(
        input.threadId,
        Effect.gen(function* () {
          const row = yield* readEpochRow(sql, input.threadId);
          const currentEpoch = AccountEpoch.make(row?.account_epoch ?? 0);
          const currentHumanFloorEpoch = AccountEpoch.make(row?.human_floor_epoch ?? 0);
          const fail = () =>
            staleFenceError(row, input.threadId, RunId.make("human-switch"), expectedEpoch);

          const threadState = yield* locked.getThreadState;
          if (
            threadState === undefined ||
            !threadState.isEligible ||
            !threadState.isIdle ||
            threadState.providerInstanceId !== threadState.modelSelection.instanceId
          ) {
            return yield* fail();
          }

          const currentInstanceId = threadState.modelSelection.instanceId;
          const currentHandleId = AccountHandleId.make(currentInstanceId);
          if (currentHandleId !== expectedHandleId) {
            return yield* fail();
          }

          const settings = yield* runtime.getServerSettings;
          if (settings === undefined) {
            return yield* fail();
          }

          const currentInfo = yield* locked.getProviderInstanceInfo(currentInstanceId);
          if (currentInfo === undefined || currentInfo.driver !== input.providerDriver) {
            return yield* fail();
          }
          const currentConfig = Object.hasOwn(settings.providerInstances, currentInstanceId)
            ? settings.providerInstances[currentInstanceId]
            : undefined;
          if (currentConfig !== undefined && currentConfig.driver !== input.providerDriver) {
            return yield* fail();
          }

          const targetInfo = yield* locked.getProviderInstanceInfo(targetInstanceId);
          if (
            targetInfo === undefined ||
            !targetInfo.enabled ||
            targetInfo.driver !== input.providerDriver
          ) {
            return yield* fail();
          }
          const targetConfig = Object.hasOwn(settings.providerInstances, targetInstanceId)
            ? settings.providerInstances[targetInstanceId]
            : undefined;
          if (
            targetConfig !== undefined &&
            (targetConfig.driver !== input.providerDriver ||
              !resolveProviderInstanceEnabled(targetConfig))
          ) {
            return yield* fail();
          }
          if (
            !resolveProjectProviderInstanceEnabled(
              settings,
              threadState.projectId,
              targetInstanceId,
            )
          ) {
            return yield* fail();
          }

          if (hooks?.accountPool !== undefined) {
            const configuredPool = hooks.accountPool.get(input.providerDriver) ?? [];
            if (!configuredPool.includes(input.targetHandleId)) {
              return yield* fail();
            }
          }

          if (runtime.getLiveProviderInstance !== undefined) {
            const hasLiveRegistry =
              runtime.hasLiveProviderInstances === undefined
                ? false
                : yield* runtime.hasLiveProviderInstances;
            const liveCurrent = yield* runtime.getLiveProviderInstance(currentInstanceId);
            if (liveCurrent !== undefined && liveCurrent.driverKind !== input.providerDriver) {
              return yield* fail();
            }
            const liveTarget = yield* runtime.getLiveProviderInstance(targetInstanceId);
            if (hasLiveRegistry && liveTarget === undefined) {
              return yield* fail();
            }
            if (liveTarget !== undefined) {
              if (!liveTarget.enabled || liveTarget.driverKind !== input.providerDriver) {
                return yield* fail();
              }
              const snapshot = liveTarget.snapshot;
              if (snapshot !== undefined) {
                if (
                  !snapshot.enabled ||
                  !snapshot.installed ||
                  snapshot.availability === "unavailable" ||
                  snapshot.authStatus === "unauthenticated" ||
                  snapshot.driver !== input.providerDriver
                ) {
                  return yield* fail();
                }
                if (
                  snapshot.models.length > 0 &&
                  snapshot.modelsIncomplete !== true &&
                  !snapshot.models.some((model) => model.slug === threadState.modelSelection.model)
                ) {
                  return yield* fail();
                }
              }
            }
          }

          const now = yield* DateTime.now;
          const nowMs = DateTime.toEpochMillis(now);
          const targetCooldown = yield* readCooldownByHandle(sql, input.targetHandleId);
          if (targetCooldown !== undefined && isCooldownActive(targetCooldown.resets_at, nowMs)) {
            return yield* fail();
          }

          if (expectedEpoch === 0) {
            if (row !== undefined || input.targetHandleId !== currentHandleId) {
              return yield* fail();
            }
            const nextEpoch = AccountEpoch.make(1);
            const updatedAt = DateTime.formatIso(yield* DateTime.now);
            yield* sql
              .withTransaction(
                upsertEpochRow({
                  threadId: input.threadId,
                  providerDriver: input.providerDriver,
                  activeHandleId: currentHandleId,
                  accountEpoch: nextEpoch,
                  humanFloorEpoch: nextEpoch,
                  activeRunId: null,
                  updatedAt,
                }),
              )
              .pipe(Effect.mapError(() => fail()));
            chainByThread.delete(input.threadId);
            return {
              threadId: input.threadId,
              activeHandleId: currentHandleId,
              accountEpoch: nextEpoch,
              humanFloorEpoch: nextEpoch,
            };
          }

          if (
            row === undefined ||
            row.provider_driver !== input.providerDriver ||
            row.active_handle_id === null ||
            row.active_handle_id !== expectedHandleId ||
            currentEpoch !== expectedEpoch ||
            currentHumanFloorEpoch <= 0 ||
            currentHumanFloorEpoch !== currentEpoch ||
            input.targetHandleId === currentHandleId
          ) {
            return yield* fail();
          }

          const previousActiveHandleId = AccountHandleId.make(row.active_handle_id);
          const previousActiveRunId =
            row.active_run_id === null ? null : RunId.make(row.active_run_id);
          const previousModelSelection = threadState.modelSelection;
          const nextModelSelection: ModelSelection = {
            ...previousModelSelection,
            instanceId: targetInstanceId,
          };

          const nextEpoch = AccountEpoch.make(currentEpoch + 1);
          const rollbackModelAndEpoch = Effect.gen(function* () {
            const modelRollbackExit = yield* Effect.exit(
              locked.setModelSelection({
                commandName: "release-rollback",
                modelSelection: previousModelSelection,
              }),
            );
            let restoredPreviousModel =
              Exit.isSuccess(modelRollbackExit) && modelRollbackExit.value;
            if (!restoredPreviousModel) {
              const verifiedStateExit = yield* Effect.exit(locked.getThreadState);
              restoredPreviousModel =
                Exit.isSuccess(verifiedStateExit) &&
                verifiedStateExit.value !== undefined &&
                verifiedStateExit.value.modelSelection.instanceId ===
                  previousModelSelection.instanceId &&
                verifiedStateExit.value.providerInstanceId === previousModelSelection.instanceId;
              yield* Effect.logWarning("phase2.failover.live-release-model-rollback-failed", {
                threadId: input.threadId,
                accountEpoch: currentEpoch,
                failureKind: Exit.isFailure(modelRollbackExit)
                  ? failureKind(modelRollbackExit.cause)
                  : "rejected",
                failClosed: !restoredPreviousModel,
              });
            }

            const rollbackUpdatedAt = restoredPreviousModel
              ? row.updated_at
              : DateTime.formatIso(yield* DateTime.now);
            yield* sql
              .withTransaction(
                upsertEpochRow({
                  threadId: input.threadId,
                  providerDriver: input.providerDriver,
                  activeHandleId: restoredPreviousModel ? previousActiveHandleId : null,
                  accountEpoch: currentEpoch,
                  humanFloorEpoch: currentHumanFloorEpoch,
                  activeRunId: restoredPreviousModel ? previousActiveRunId : null,
                  updatedAt: rollbackUpdatedAt,
                }),
              )
              .pipe(
                Effect.catchCause((rollbackCause) =>
                  Effect.logWarning("phase2.failover.live-release-epoch-rollback-failed", {
                    threadId: input.threadId,
                    accountEpoch: currentEpoch,
                    failureKind: failureKind(rollbackCause),
                  }),
                ),
              );
          });

          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const modelSetExit = yield* Effect.exit(
                locked.setModelSelection({
                  commandName: "release",
                  modelSelection: nextModelSelection,
                }),
              );
              if (Exit.isFailure(modelSetExit)) {
                yield* Effect.logWarning("phase2.failover.live-release-commit-failed", {
                  threadId: input.threadId,
                  accountEpoch: currentEpoch,
                  stage: "model_selection",
                  failureKind: failureKind(modelSetExit.cause),
                });
                return yield* fail();
              }
              if (!modelSetExit.value) {
                return yield* fail();
              }

              const drainExit = yield* Effect.exit(
                restore(
                  revokeAndDrainEpoch({
                    threadId: input.threadId,
                    runId: RunId.make("human-switch"),
                    accountEpoch: currentEpoch,
                  }),
                ),
              );
              if (Exit.isFailure(drainExit)) {
                yield* rollbackModelAndEpoch;
                if (Cause.hasInterrupts(drainExit.cause)) {
                  return yield* Effect.interrupt;
                }
                yield* Effect.logWarning("phase2.failover.live-release-commit-failed", {
                  threadId: input.threadId,
                  accountEpoch: currentEpoch,
                  stage: "drain",
                  failureKind: failureKind(drainExit.cause),
                });
                return yield* fail();
              }

              const commitExit = yield* Effect.exit(
                Effect.gen(function* () {
                  const commitUpdatedAt = DateTime.formatIso(yield* DateTime.now);
                  yield* sql.withTransaction(
                    Effect.gen(function* () {
                      yield* sql`
                        DELETE FROM phase2_account_cooldowns
                        WHERE handle_id = ${input.targetHandleId}
                      `;
                      yield* upsertEpochRow({
                        threadId: input.threadId,
                        providerDriver: input.providerDriver,
                        activeHandleId: input.targetHandleId,
                        accountEpoch: nextEpoch,
                        humanFloorEpoch: currentHumanFloorEpoch,
                        activeRunId: null,
                        updatedAt: commitUpdatedAt,
                      });
                    }),
                  );
                }),
              );
              if (Exit.isFailure(commitExit)) {
                yield* rollbackModelAndEpoch;
                yield* Effect.logWarning("phase2.failover.live-release-commit-failed", {
                  threadId: input.threadId,
                  accountEpoch: currentEpoch,
                  stage: "epoch_commit",
                  failureKind: failureKind(commitExit.cause),
                });
                return yield* fail();
              }

              chainByThread.delete(input.threadId);
              return {
                threadId: input.threadId,
                activeHandleId: input.targetHandleId,
                accountEpoch: nextEpoch,
                humanFloorEpoch: currentHumanFloorEpoch,
              };
            }),
          );
        }),
      ),
    );
  });

  const reconcileExplicitProviderSwitch = Effect.fn(
    "Phase2Failover.reconcileExplicitProviderSwitch",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly providerDriver: ProviderDriverKind;
    readonly targetHandleId: AccountHandleId;
  }) {
    return yield* queue.withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const row = yield* readEpochRow(sql, input.threadId);
        if (
          row === undefined ||
          (row.provider_driver === input.providerDriver &&
            row.active_handle_id === input.targetHandleId)
        ) {
          return { rollback: Effect.void };
        }

        const currentEpoch = AccountEpoch.make(row.account_epoch);
        const currentHumanFloorEpoch = AccountEpoch.make(row.human_floor_epoch);
        const previousDriver = ProviderDriverKind.make(row.provider_driver);
        const previousActiveHandleId =
          row.active_handle_id === null ? null : AccountHandleId.make(row.active_handle_id);
        const previousActiveRunId =
          row.active_run_id === null ? null : RunId.make(row.active_run_id);
        const previousChain = chainByThread.get(input.threadId);

        const restorePreviousRow: Effect.Effect<void> = sql
          .withTransaction(
            upsertEpochRow({
              threadId: input.threadId,
              providerDriver: previousDriver,
              activeHandleId: previousActiveHandleId,
              accountEpoch: currentEpoch,
              humanFloorEpoch: currentHumanFloorEpoch,
              activeRunId: previousActiveRunId,
              updatedAt: row.updated_at,
            }),
          )
          .pipe(
            Effect.asVoid,
            Effect.tap(() =>
              Effect.sync(() => {
                if (previousChain === undefined) {
                  chainByThread.delete(input.threadId);
                } else {
                  chainByThread.set(input.threadId, previousChain);
                }
              }),
            ),
            Effect.catchCause((rollbackCause) =>
              Effect.logWarning("phase2.failover.explicit-switch-epoch-rollback-failed", {
                threadId: input.threadId,
                accountEpoch: currentEpoch,
                failureKind: failureKind(rollbackCause),
              }),
            ),
          );

        const nextEpoch = AccountEpoch.make(currentEpoch + 1);

        yield* Effect.uninterruptibleMask((restore) =>
          restore(
            Effect.gen(function* () {
              if (currentEpoch > 0 && previousActiveHandleId !== null) {
                yield* revokeAndDrainEpoch({
                  threadId: input.threadId,
                  runId: previousActiveRunId ?? RunId.make("explicit-provider-switch"),
                  accountEpoch: currentEpoch,
                });
              }

              const updatedAt = DateTime.formatIso(yield* DateTime.now);
              yield* sql
                .withTransaction(
                  upsertEpochRow({
                    threadId: input.threadId,
                    providerDriver: input.providerDriver,
                    activeHandleId: input.targetHandleId,
                    accountEpoch: nextEpoch,
                    humanFloorEpoch: currentHumanFloorEpoch,
                    activeRunId: null,
                    updatedAt,
                  }),
                )
                .pipe(Effect.orDie);
              chainByThread.delete(input.threadId);
            }),
          ).pipe(Effect.onError(() => restorePreviousRow)),
        );

        const rollback: Effect.Effect<void> = queue.withThreadLock(
          input.threadId,
          Effect.gen(function* () {
            const current = yield* readEpochRow(sql, input.threadId);
            if (
              current !== undefined &&
              current.account_epoch === nextEpoch &&
              current.provider_driver === input.providerDriver &&
              current.active_handle_id === input.targetHandleId
            ) {
              yield* restorePreviousRow;
            }
          }),
        );

        return { rollback };
      }),
    );
  });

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
    input: FailoverBetweenTurnsInput & {
      readonly allowedHandleIds?: ReadonlyArray<AccountHandleId>;
    },
  ) {
    yield* queue.withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const row = yield* readEpochRow(sql, input.threadId);
        const { currentEpoch } = yield* validateFailoverEpoch(row, input);
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const pool = filterAllowedHandles(
          yield* resolvePool(input.providerDriver),
          input.allowedHandleIds,
        );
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

        const rawPool = yield* resolvePool(input.providerDriver);
        const pool = filterAllowedHandles(rawPool, input.allowedHandleIds);
        const isPausedExhausted =
          row !== undefined && row.active_handle_id === null && currentEpoch > 0;

        if (row !== undefined && currentEpoch > 0 && row.active_handle_id !== null) {
          yield* revokeAndDrainEpoch({
            threadId: input.threadId,
            runId: row.active_run_id !== null ? RunId.make(row.active_run_id) : input.runId,
            accountEpoch: currentEpoch,
          });
        }

        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const updatedAt = DateTime.formatIso(now);
        const attempted = effectiveChainAttempted(
          chainByThread.get(input.threadId),
          isPausedExhausted,
          nowMs,
        );

        const { cooldownRows, nextHandle, nextEpoch } = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const txCooldownRows = yield* readCooldownsByDriver(sql, input.providerDriver);
              const candidate = selectCandidate({
                pool,
                failedHandleId: input.failedHandleId,
                cooldownRows: txCooldownRows,
                attempted,
                nowMs,
              });
              const alreadyPaused = isPausedExhausted && candidate === null;
              const committedEpoch = alreadyPaused
                ? currentEpoch
                : AccountEpoch.make(currentEpoch + 1);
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
              if (candidate !== null) {
                yield* sql`
                  DELETE FROM phase2_account_cooldowns
                  WHERE handle_id = ${candidate}
                `;
              }
              yield* upsertEpochRow({
                threadId: input.threadId,
                providerDriver: input.providerDriver,
                activeHandleId: candidate,
                accountEpoch: committedEpoch,
                humanFloorEpoch,
                activeRunId: input.runId,
                updatedAt,
              });
              return {
                cooldownRows: txCooldownRows,
                nextHandle: candidate,
                nextEpoch: committedEpoch,
              };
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
          input.allowedHandleIds !== undefined,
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

  const getThreadBinding = Effect.fn("Phase2Failover.getThreadBinding")(function* (
    threadId: ThreadId,
    options?: {
      readonly allowedHandleIds?: ReadonlyArray<AccountHandleId>;
    },
  ) {
    const row = yield* readEpochRow(sql, threadId);
    if (row === undefined) {
      return undefined;
    }

    const providerDriver = ProviderDriverKind.make(row.provider_driver);
    const activeHandleId =
      row.active_handle_id === null ? null : AccountHandleId.make(row.active_handle_id);
    const accountEpoch = AccountEpoch.make(row.account_epoch);
    const humanFloorEpoch = AccountEpoch.make(row.human_floor_epoch);
    const activeRunId = row.active_run_id === null ? null : RunId.make(row.active_run_id);
    const rawPool = yield* resolvePool(providerDriver);

    if (activeHandleId === null) {
      return {
        threadId,
        providerDriver,
        activeHandleId,
        accountEpoch,
        humanFloorEpoch,
        activeRunId,
        nextReadyHandleId: null,
        hasSecondaryReady: false,
        poolHandleIds: rawPool,
      };
    }

    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const pool = filterAllowedHandles(rawPool, options?.allowedHandleIds);
    const cooldownRows = yield* readCooldownsByDriver(sql, providerDriver);
    const attempted = effectiveChainAttempted(chainByThread.get(threadId), false, nowMs);
    const nextCandidate = selectCandidate({
      pool,
      failedHandleId: activeHandleId,
      cooldownRows,
      attempted,
      nowMs,
    });

    return {
      threadId,
      providerDriver,
      activeHandleId,
      accountEpoch,
      humanFloorEpoch,
      activeRunId,
      nextReadyHandleId: nextCandidate,
      hasSecondaryReady: nextCandidate !== null,
      poolHandleIds: rawPool,
    };
  });

  return AccountFailoverService.of({
    getStatus,
    getThreadBinding,
    failoverBetweenTurns,
    switchHumanAccount,
    releaseHumanAccount,
    reconcileExplicitProviderSwitch,
    recordCooldown,
    registerSessionStopper,
  });
});

const layerAccountFailover = Layer.effect(AccountFailoverService, makeAccountFailover);

export const layer = Layer.mergeAll(layerAdapterFenceGuard, layerAccountFailover);
