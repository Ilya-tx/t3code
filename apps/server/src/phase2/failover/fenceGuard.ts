import {
  AccountEpoch,
  AccountHandleId,
  type AdapterFenceBoundary,
  StaleAccountFencedError,
} from "@t3tools/contracts/phase2/failover";
import { RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const isStaleAccountFencedError = Schema.is(StaleAccountFencedError);

/** Whether a failure is a fenced write, however an outer error wrapped it. */
export const isFencedCause = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.some((reason) => {
    if (!Cause.isFailReason(reason)) return false;
    const error = reason.error;
    return (
      isStaleAccountFencedError(error) ||
      (typeof error === "object" &&
        error !== null &&
        "cause" in error &&
        isStaleAccountFencedError(error.cause))
    );
  });

/**
 * Set around writes that record what the server itself decided, such as settling a run an earlier
 * account started. Only what a provider session reports can come from a replaced account.
 */
export class ServerDecidedWrites extends Context.Reference<boolean>(
  "t3/phase2/failover/fenceGuard/ServerDecidedWrites",
  { defaultValue: () => false },
) {}

export const asServerDecided = Effect.provideService(ServerDecidedWrites, true);

export interface LiveBoundaryCheckInput {
  readonly threadId: ThreadId;
  readonly boundary: AdapterFenceBoundary;
  readonly runtimeBoundary?: string;
  readonly runId?: RunId;
  readonly handleId?: AccountHandleId;
  readonly expectedEpoch?: AccountEpoch;
}

export class AdapterFenceGuard extends Context.Service<
  AdapterFenceGuard,
  {
    /** Succeeds with the current epoch, or undefined for a thread no account was ever bound to. */
    readonly verifyLiveBoundary: (
      input: LiveBoundaryCheckInput,
    ) => Effect.Effect<AccountEpoch | undefined, StaleAccountFencedError>;
  }
>()("t3/phase2/failover/fenceGuard/AdapterFenceGuard") {}

const makeAdapterFenceGuard = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Untraced: it runs for every event a provider writes.
  const verifyLiveBoundary = Effect.fnUntraced(function* (input: LiveBoundaryCheckInput) {
    const [row] = yield* sql<{
      readonly active_handle_id: string | null;
      readonly account_epoch: number;
      readonly active_run_id: string | null;
    }>`
      SELECT active_handle_id, account_epoch, active_run_id
      FROM phase2_account_epochs
      WHERE thread_id = ${input.threadId}
    `.pipe(Effect.orDie);
    if (row === undefined) return undefined;

    const activeEpoch = AccountEpoch.make(row.account_epoch);
    // A null handle is an account being drained: nothing may write until its successor is bound.
    if (
      row.active_handle_id !== null &&
      (input.expectedEpoch === undefined || row.account_epoch === input.expectedEpoch) &&
      (input.handleId === undefined || row.active_handle_id === input.handleId)
    ) {
      return activeEpoch;
    }

    const error = new StaleAccountFencedError({
      threadId: input.threadId,
      runId: input.runId ?? RunId.make(row.active_run_id ?? "live-runtime"),
      tokenEpoch: input.expectedEpoch ?? activeEpoch,
      activeEpoch,
      boundary: input.boundary,
      ...(row.active_handle_id === null
        ? {}
        : { handleId: AccountHandleId.make(row.active_handle_id) }),
    });
    yield* Effect.logWarning("stale_account_fenced", {
      threadId: error.threadId,
      runId: error.runId,
      tokenEpoch: error.tokenEpoch,
      activeEpoch,
      boundary: input.boundary,
      ...(input.runtimeBoundary === undefined ? {} : { runtimeBoundary: input.runtimeBoundary }),
      ...(input.handleId === undefined ? {} : { callerHandleId: input.handleId }),
      ...(error.handleId === undefined ? {} : { handleId: error.handleId }),
    });
    return yield* error;
  });

  return AdapterFenceGuard.of({ verifyLiveBoundary });
});

export const layerAdapterFenceGuard = Layer.effect(AdapterFenceGuard, makeAdapterFenceGuard);
