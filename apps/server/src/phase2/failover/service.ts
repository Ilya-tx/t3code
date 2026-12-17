import {
  AccountEpoch,
  type AccountCooldown,
  type AccountFailoverError,
  type AdapterFenceBoundary,
  type AdapterFenceToken,
  type FailoverBetweenTurnsInput,
  type FailoverBetweenTurnsResult,
  FailoverExhaustedError,
  type FailoverStatus,
  type FailoverStatusInput,
  HumanFloorBlockedError,
  type RecordAccountCooldownInput,
  type StaleAccountFencedError,
  type SwitchHumanAccountInput,
  type SwitchHumanAccountResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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

const assertActive = Effect.fn("Phase2Failover.assertFence")(function* (
  _token: AdapterFenceToken,
  _boundary: AdapterFenceBoundary,
) {
  yield* Effect.void;
});

const activeEpoch = Effect.fn("Phase2Failover.activeEpoch")(function* (_threadId: ThreadId) {
  yield* Effect.void;
  return AccountEpoch.make(0);
});

const getStatus = Effect.fn("Phase2Failover.getStatus")(function* (input: FailoverStatusInput) {
  return {
    threadId: input.threadId,
    providerDriver: input.providerDriver,
    activeHandleId: null,
    accountEpoch: AccountEpoch.make(0),
    humanFloorEpoch: AccountEpoch.make(0),
    activeRunId: null,
    state: "BOUND" as const,
    cooldowns: [],
    updatedAt: DateTime.formatIso(yield* DateTime.now),
  };
});

const failoverBetweenTurns = Effect.fn("Phase2Failover.failoverBetweenTurns")(function* (
  input: FailoverBetweenTurnsInput,
) {
  return yield* new FailoverExhaustedError({
    threadId: input.threadId,
    providerDriver: input.providerDriver,
    attemptedHandles: [input.failedHandleId],
    nextResetAt: input.resetsAt,
  });
});

const switchHumanAccount = Effect.fn("Phase2Failover.switchHumanAccount")(function* (
  input: SwitchHumanAccountInput,
) {
  return yield* new HumanFloorBlockedError({
    threadId: input.threadId,
    requestedEpoch: AccountEpoch.make(0),
    humanFloorEpoch: AccountEpoch.make(0),
  });
});

const recordCooldown = Effect.fn("Phase2Failover.recordCooldown")(function* (
  input: RecordAccountCooldownInput,
) {
  yield* Effect.void;
  return {
    handleId: input.handleId,
    providerDriver: input.providerDriver,
    resetsAt: input.resetsAt,
    attemptCount: 1,
    exhaustedUntil: input.resetsAt,
  };
});

export const layerAdapterFenceGuard = Layer.succeed(
  AdapterFenceGuard,
  AdapterFenceGuard.of({ assertActive, activeEpoch }),
);

const layerAccountFailover = Layer.succeed(
  AccountFailoverService,
  AccountFailoverService.of({
    getStatus,
    failoverBetweenTurns,
    switchHumanAccount,
    recordCooldown,
  }),
);

export const layer = Layer.mergeAll(layerAdapterFenceGuard, layerAccountFailover);
