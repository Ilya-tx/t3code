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

export const AdapterFenceBoundary = Schema.Literals([
  "event_sink",
  "projection_writer",
  "mcp_mutation",
  "tool_write_bridge",
  "descendant_ingress",
]);
export type AdapterFenceBoundary = typeof AdapterFenceBoundary.Type;

export const FailoverState = Schema.Literals(["BOUND", "ROTATED", "PAUSED_EXHAUSTED"]);
export type FailoverState = typeof FailoverState.Type;

export const AccountCooldown = Schema.Struct({
  handleId: AccountHandleId,
  providerDriver: ProviderDriverKind,
  resetsAt: Schema.NullOr(IsoDateTime),
  attemptCount: NonNegativeInt,
});
export type AccountCooldown = typeof AccountCooldown.Type;

export const FailoverStatus = Schema.Struct({
  threadId: ThreadId,
  providerDriver: ProviderDriverKind,
  /** Null until the thread is first pinned or moved. */
  activeHandleId: Schema.NullOr(AccountHandleId),
  accountEpoch: AccountEpoch,
  /** A pinned thread waits for its own account's reset. */
  pinned: Schema.Boolean,
  /** The turn whose usage limit moved the thread to this account. */
  rotatedFromRunId: Schema.NullOr(RunId),
  state: FailoverState,
  /** The earliest reset while every account of the provider is limited. */
  nextResetAt: Schema.NullOr(IsoDateTime),
  /** Accounts still limited, earliest reset first. */
  cooldowns: Schema.Array(AccountCooldown),
  updatedAt: IsoDateTime,
});
export type FailoverStatus = typeof FailoverStatus.Type;

export const FailoverStatusInput = Schema.Struct({
  threadId: ThreadId,
  providerDriver: ProviderDriverKind,
});
export type FailoverStatusInput = typeof FailoverStatusInput.Type;

export const SetAccountPinInput = Schema.Struct({
  threadId: ThreadId,
  providerDriver: ProviderDriverKind,
  pinned: Schema.Boolean,
  /** The account the person saw; a thread that has moved since refuses the change. */
  expectedHandleId: AccountHandleId,
});
export type SetAccountPinInput = typeof SetAccountPinInput.Type;

export class AccountPinRefusedError extends Schema.TaggedError<AccountPinRefusedError>()(
  "AccountPinRefusedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} is no longer on that account.`;
  }
}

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
