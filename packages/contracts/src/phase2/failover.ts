import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ProviderDriverKind } from "../providerInstance.ts";

export const AccountEpoch = NonNegativeInt.pipe(Schema.brand("AccountEpoch"));
export type AccountEpoch = typeof AccountEpoch.Type;

export const AccountHandleId = TrimmedNonEmptyString.pipe(Schema.brand("AccountHandleId"));
export type AccountHandleId = typeof AccountHandleId.Type;

export const AdapterFenceToken = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  accountEpoch: AccountEpoch,
});
export type AdapterFenceToken = typeof AdapterFenceToken.Type;

export const AdapterFenceBoundary = Schema.Literals([
  "event_sink",
  "projection_writer",
  "mcp_mutation",
  "tool_write_bridge",
  "descendant_ingress",
]);
export type AdapterFenceBoundary = typeof AdapterFenceBoundary.Type;

export const FailoverState = Schema.Literals([
  "BOUND",
  "RATE_LIMITED",
  "QUEUE_DRAIN",
  "ROTATED",
  "PAUSED_EXHAUSTED",
]);
export type FailoverState = typeof FailoverState.Type;

export const AccountCooldown = Schema.Struct({
  handleId: AccountHandleId,
  providerDriver: ProviderDriverKind,
  resetsAt: Schema.NullOr(IsoDateTime),
  attemptCount: NonNegativeInt,
  exhaustedUntil: Schema.NullOr(IsoDateTime),
});
export type AccountCooldown = typeof AccountCooldown.Type;

export const FailoverStatus = Schema.Struct({
  threadId: ThreadId,
  providerDriver: ProviderDriverKind,
  activeHandleId: Schema.NullOr(AccountHandleId),
  accountEpoch: AccountEpoch,
  humanFloorEpoch: AccountEpoch,
  activeRunId: Schema.NullOr(RunId),
  /** The turn that hit the limit, independent of the currently running continuation. */
  rotatedFromRunId: Schema.optionalKey(Schema.NullOr(RunId)),
  canSwitchAccount: Schema.optionalKey(Schema.Boolean),
  state: FailoverState,
  cooldowns: Schema.Array(AccountCooldown),
  updatedAt: IsoDateTime,
});
export type FailoverStatus = typeof FailoverStatus.Type;

export const FailoverStatusInput = Schema.Struct({
  threadId: ThreadId,
  providerDriver: ProviderDriverKind,
});
export type FailoverStatusInput = typeof FailoverStatusInput.Type;

export const FailoverBetweenTurnsInput = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  providerDriver: ProviderDriverKind,
  failedHandleId: AccountHandleId,
  expectedEpoch: AccountEpoch,
  resetsAt: Schema.NullOr(IsoDateTime),
});
export type FailoverBetweenTurnsInput = typeof FailoverBetweenTurnsInput.Type;

export const FailoverBetweenTurnsResult = Schema.Struct({
  threadId: ThreadId,
  state: Schema.Literals(["ROTATED", "PAUSED_EXHAUSTED"]),
  activeHandleId: Schema.NullOr(AccountHandleId),
  accountEpoch: AccountEpoch,
  fenceToken: Schema.NullOr(AdapterFenceToken),
  nextResetAt: Schema.NullOr(IsoDateTime),
});
export type FailoverBetweenTurnsResult = typeof FailoverBetweenTurnsResult.Type;

export const SwitchHumanAccountInput = Schema.Struct({
  threadId: ThreadId,
  providerDriver: ProviderDriverKind,
  targetHandleId: AccountHandleId,
  activeRunId: Schema.NullOr(RunId),
  expectedEpoch: Schema.optional(AccountEpoch),
  expectedHandleId: Schema.optional(AccountHandleId),
});
export type SwitchHumanAccountInput = typeof SwitchHumanAccountInput.Type;

export const SwitchHumanAccountResult = Schema.Struct({
  threadId: ThreadId,
  activeHandleId: AccountHandleId,
  accountEpoch: AccountEpoch,
  humanFloorEpoch: AccountEpoch,
});
export type SwitchHumanAccountResult = typeof SwitchHumanAccountResult.Type;

export const RecordAccountCooldownInput = Schema.Struct({
  handleId: AccountHandleId,
  providerDriver: ProviderDriverKind,
  resetsAt: Schema.NullOr(IsoDateTime),
});
export type RecordAccountCooldownInput = typeof RecordAccountCooldownInput.Type;

export class StaleAccountFencedError extends Schema.TaggedError<StaleAccountFencedError>()(
  "StaleAccountFencedError",
  {
    threadId: ThreadId,
    runId: RunId,
    tokenEpoch: AccountEpoch,
    activeEpoch: AccountEpoch,
    boundary: AdapterFenceBoundary,
    handleId: Schema.optionalKey(AccountHandleId),
  },
) {
  override get message(): string {
    return `Stale account write fenced at ${this.boundary} for thread ${this.threadId} (epoch ${this.tokenEpoch} != ${this.activeEpoch}).`;
  }
}

export class FailoverExhaustedError extends Schema.TaggedError<FailoverExhaustedError>()(
  "FailoverExhaustedError",
  {
    threadId: ThreadId,
    providerDriver: ProviderDriverKind,
    attemptedHandles: Schema.Array(AccountHandleId),
    nextResetAt: Schema.NullOr(IsoDateTime),
  },
) {
  override get message(): string {
    return `Account failover exhausted for thread ${this.threadId} on ${this.providerDriver} after ${this.attemptedHandles.length} handle(s).`;
  }
}

export class HumanFloorBlockedError extends Schema.TaggedError<HumanFloorBlockedError>()(
  "HumanFloorBlockedError",
  {
    threadId: ThreadId,
    requestedEpoch: AccountEpoch,
    humanFloorEpoch: AccountEpoch,
  },
) {
  override get message(): string {
    return `Automatic failover blocked for thread ${this.threadId}: epoch ${this.requestedEpoch} is below human override floor ${this.humanFloorEpoch}.`;
  }
}

export const AccountFailoverError = Schema.Union([
  StaleAccountFencedError,
  FailoverExhaustedError,
  HumanFloorBlockedError,
]);
export type AccountFailoverError = typeof AccountFailoverError.Type;
