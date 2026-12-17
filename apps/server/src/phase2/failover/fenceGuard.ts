import {
  AccountEpoch,
  AccountHandleId,
  type AdapterFenceBoundary,
  type AdapterFenceToken,
  RunId,
  StaleAccountFencedError,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export const isStaleAccountFencedError = Schema.is(StaleAccountFencedError);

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
    readonly assertActive: (
      token: AdapterFenceToken,
      boundary: AdapterFenceBoundary,
    ) => Effect.Effect<void, StaleAccountFencedError>;
    readonly activeEpoch: (threadId: ThreadId) => Effect.Effect<AccountEpoch>;
    readonly verifyLiveBoundary: (
      input: LiveBoundaryCheckInput,
    ) => Effect.Effect<AccountEpoch | undefined, StaleAccountFencedError>;
  }
>()("t3/phase2/failover/fenceGuard/AdapterFenceGuard") {}

interface FenceEpochRow {
  readonly active_handle_id: string | null;
  readonly account_epoch: number;
  readonly active_run_id: string | null;
}

const readFenceRow = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<FenceEpochRow>`
    SELECT
      active_handle_id,
      account_epoch,
      active_run_id
    FROM phase2_account_epochs
    WHERE thread_id = ${threadId}
  `.pipe(
    Effect.map((rows) => rows[0]),
    Effect.orDie,
  );

const makeAdapterFenceGuard = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const assertActive = Effect.fn("Phase2Failover.assertFence")(function* (
    token: AdapterFenceToken,
    boundary: AdapterFenceBoundary,
  ) {
    const row = yield* readFenceRow(sql, token.threadId);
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

  const verifyLiveBoundary = Effect.fn("Phase2Failover.verifyLiveBoundary")(function* (
    input: LiveBoundaryCheckInput,
  ) {
    const row = yield* readFenceRow(sql, input.threadId);
    if (row === undefined) {
      return undefined;
    }

    const activeEpochValue = AccountEpoch.make(row.account_epoch);
    const activeHandleId =
      row.active_handle_id !== null ? AccountHandleId.make(row.active_handle_id) : undefined;
    const epochMatches =
      input.expectedEpoch === undefined || row.account_epoch === input.expectedEpoch;
    const handleMatches = input.handleId === undefined || row.active_handle_id === input.handleId;

    if (activeHandleId !== undefined && epochMatches && handleMatches) {
      return activeEpochValue;
    }

    const runId =
      input.runId ??
      (row.active_run_id !== null ? RunId.make(row.active_run_id) : RunId.make("live-runtime"));
    const tokenEpoch = input.expectedEpoch ?? activeEpochValue;

    yield* Effect.logWarning("stale_account_fenced", {
      threadId: input.threadId,
      runId,
      tokenEpoch,
      activeEpoch: activeEpochValue,
      boundary: input.boundary,
      ...(input.runtimeBoundary === undefined ? {} : { runtimeBoundary: input.runtimeBoundary }),
      ...(input.handleId === undefined ? {} : { callerHandleId: input.handleId }),
      ...(activeHandleId === undefined ? {} : { handleId: activeHandleId }),
    });

    return yield* new StaleAccountFencedError({
      threadId: input.threadId,
      runId,
      tokenEpoch,
      activeEpoch: activeEpochValue,
      boundary: input.boundary,
      ...(activeHandleId === undefined ? {} : { handleId: activeHandleId }),
    });
  });

  const activeEpoch = Effect.fn("Phase2Failover.activeEpoch")(function* (threadId: ThreadId) {
    const row = yield* readFenceRow(sql, threadId);
    return AccountEpoch.make(row?.account_epoch ?? 0);
  });

  return AdapterFenceGuard.of({ assertActive, activeEpoch, verifyLiveBoundary });
});

export const layerAdapterFenceGuard = Layer.effect(AdapterFenceGuard, makeAdapterFenceGuard);
