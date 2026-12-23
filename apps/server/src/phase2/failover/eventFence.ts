import { AccountHandleId } from "@t3tools/contracts/phase2/failover";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { AdapterFenceGuard, ServerDecidedWrites } from "./fenceGuard.ts";

type FenceExemption<E> = (event: OrchestrationV2DomainEvent) => Effect.Effect<boolean, E>;

const isTeardownStatus = (status: string): boolean =>
  status === "cancelled" || status === "interrupted" || status === "failed";

const isTeardownRequestStatus = (status: string): boolean =>
  status === "cancelled" || status === "expired";

const isActiveTurnItemStatus = (status: string): status is "pending" | "running" | "waiting" =>
  status === "pending" || status === "running" || status === "waiting";

const isProviderThreadRosterCleanup = (
  expected: OrchestrationV2ProviderThread,
  event: OrchestrationV2DomainEvent,
): boolean => {
  if (event.type !== "provider-thread.updated") return false;
  const beforeTasks = expected.pendingBackgroundTasks ?? [];
  const afterTasks = event.payload.pendingBackgroundTasks ?? [];
  if (afterTasks.length >= beforeTasks.length) return false;
  const beforeIds = new Set(beforeTasks.map((task) => task.taskId));
  return (
    afterTasks.every((task) => beforeIds.has(task.taskId)) &&
    event.payload.id === expected.id &&
    event.payload.driver === expected.driver &&
    event.payload.providerInstanceId === expected.providerInstanceId &&
    event.payload.providerSessionId === expected.providerSessionId &&
    event.payload.appThreadId === expected.appThreadId &&
    event.payload.ownerNodeId === expected.ownerNodeId &&
    event.payload.status === expected.status
  );
};

// Runtime turn writes are fenced when a thread's account epoch is revoked/rotated; narrow teardown cleanup passes through.
const isRuntimeTurnEvent = (event: OrchestrationV2DomainEvent): boolean => {
  switch (event.type) {
    case "message.updated":
    case "plan.updated":
    case "run.output-submitted":
    case "run-attempt.created":
    case "provider-session.attached":
    case "subagent.updated":
    case "provider-turn.updated":
    case "run.updated":
    case "run-attempt.updated":
      return true;
    case "turn-item.updated":
      return !(
        (event.payload.type === "approval_request" ||
          event.payload.type === "user_input_request") &&
        (event.payload.status === "cancelled" || event.payload.status === "failed")
      );
    case "node.updated":
      return !isTeardownStatus(event.payload.status);
    case "runtime-request.updated":
      return !isTeardownRequestStatus(event.payload.status);
    case "provider-thread.updated": {
      const isTeardownThreadStatus =
        event.payload.status === "closed" ||
        event.payload.status === "archived" ||
        event.payload.status === "not_loaded" ||
        event.payload.status === "error";
      if (isTeardownThreadStatus) return false;
      return !(event.payload.providerSessionId === null && event.payload.status === "idle");
    }
    case "provider-session.updated":
      return event.payload.status !== "stopped" && event.payload.status !== "error";
    default:
      return false;
  }
};

const isTerminalRunSettlementEvent = (
  threadId: ThreadId,
  runId: RunId,
  runProviderInstanceId: string | null,
  event: OrchestrationV2DomainEvent,
): boolean => {
  if (
    event.threadId === threadId &&
    event.providerInstanceId !== undefined &&
    runProviderInstanceId !== null &&
    event.providerInstanceId !== runProviderInstanceId
  ) {
    return false;
  }
  switch (event.type) {
    case "run.updated":
      return event.payload.id === runId && isTeardownStatus(event.payload.status);
    case "run-attempt.updated":
      return event.payload.runId === runId && isTeardownStatus(event.payload.status);
    case "node.updated":
    case "provider-turn.updated":
    case "subagent.updated":
      return isTeardownStatus(event.payload.status);
    case "turn-item.updated":
      if (!isTeardownStatus(event.payload.status)) return false;
      if (event.threadId !== threadId) return true;
      return (
        event.payload.type === "error" ||
        event.payload.type === "run_interrupt_result" ||
        event.payload.type === "command_execution" ||
        event.payload.type === "dynamic_tool" ||
        event.payload.type === "subagent" ||
        event.payload.type === "approval_request" ||
        event.payload.type === "user_input_request"
      );
    case "provider-thread.updated":
      return event.payload.status !== "active";
    case "runtime-request.updated":
      return isTeardownRequestStatus(event.payload.status);
    default:
      return !isRuntimeTurnEvent(event);
  }
};

const settlesRun = (
  input: { readonly threadId: ThreadId; readonly runId: RunId },
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
): boolean =>
  events.some(
    (event) =>
      event.type === "run.updated" &&
      event.threadId === input.threadId &&
      event.payload.id === input.runId &&
      isTeardownStatus(event.payload.status),
  );

/**
 * Refuses event-sink writes a replaced account's session still sends. Threads never bound to an
 * account pass, and so do the server's own decisions and the cleanup that ends old work.
 */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const guard = Option.getOrUndefined(yield* Effect.serviceOption(AdapterFenceGuard));

  /** Succeeds with whether any of the events' threads is bound to an account. */
  // Runs on every sink write; the enclosing write span already covers it.
  const verify = Effect.fnUntraced(function* <E = never>(
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
    isExempt?: FenceExemption<E>,
  ) {
    if (guard === undefined || (yield* ServerDecidedWrites)) return false;
    let bound = false;
    const checked = new Set<string>();
    for (const event of events) {
      if (!isRuntimeTurnEvent(event)) continue;
      if (isExempt !== undefined && (yield* isExempt(event))) continue;
      const key = `${event.threadId}\u0000${event.providerInstanceId ?? ""}`;
      if (checked.has(key)) continue;
      checked.add(key);
      const epoch = yield* guard.verifyLiveBoundary({
        threadId: event.threadId,
        boundary: "event_sink",
        runtimeBoundary: "event_sink",
        ...(event.providerInstanceId === undefined
          ? {}
          : { handleId: AccountHandleId.make(event.providerInstanceId) }),
        ...(event.runId === undefined ? {} : { runId: event.runId }),
      });
      if (epoch !== undefined) bound = true;
    }
    return bound;
  });

  /** A run's own writes: the batch that settles it passes, so a drained run still ends. */
  const verifyRunWrite = Effect.fnUntraced(function* (
    input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly expectedStatus: OrchestrationV2Run["status"];
    },
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
  ) {
    if (guard === undefined) return;
    if (input.expectedStatus === "running" && settlesRun(input, events)) {
      const [run] = yield* sql<{ readonly provider_instance_id: string | null }>`
        SELECT json_extract(payload_json, '$.providerInstanceId') AS provider_instance_id
        FROM orchestration_v2_projection_runs
        WHERE run_id = ${input.runId} AND thread_id = ${input.threadId}
      `;
      const instanceId = run?.provider_instance_id ?? null;
      if (
        events.every((event) =>
          isTerminalRunSettlementEvent(input.threadId, input.runId, instanceId, event),
        )
      ) {
        return;
      }
    }
    yield* verify(events);
  });

  const isTurnItemPayloadTeardownOnly = (
    expected: OrchestrationV2TurnItem,
    expectedJson: string,
    event: OrchestrationV2DomainEvent,
  ): Effect.Effect<boolean, Schema.SchemaError> => {
    if (
      !isOrchestrationV2WorkActive(expected.status) ||
      (expected.type !== "command_execution" &&
        expected.type !== "dynamic_tool" &&
        expected.type !== "subagent") ||
      event.type !== "turn-item.updated" ||
      event.threadId !== expected.threadId ||
      event.payload.id !== expected.id ||
      event.payload.type !== expected.type ||
      !isTeardownStatus(event.payload.status)
    ) {
      return Effect.succeed(false);
    }
    const restored: OrchestrationV2TurnItem = {
      ...event.payload,
      status: expected.status,
      completedAt: expected.completedAt,
      updatedAt: expected.updatedAt,
    };
    return ProjectionStore.encodeTurnItemPayload(restored).pipe(
      Effect.map((encoded) => encoded === expectedJson),
    );
  };

  // Runs inside an active EventSink CAS transaction span.
  const isStoredActiveTurnItemTeardownOnly = Effect.fnUntraced(function* (
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }>,
  ) {
    if (!isTeardownStatus(event.payload.status)) return false;
    const rows = yield* sql<{
      readonly payload_json: string;
      readonly status: string | null;
      readonly completed_at: string | null;
      readonly updated_at: string | null;
    }>`
        SELECT
          payload_json,
          json_extract(payload_json, '$.status') AS status,
          json_extract(payload_json, '$.completedAt') AS completed_at,
          json_extract(payload_json, '$.updatedAt') AS updated_at
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${event.payload.id}
          AND thread_id = ${event.threadId}
        LIMIT 1
      `;
    const row = rows[0];
    if (
      row === undefined ||
      row.status === null ||
      row.updated_at === null ||
      !isActiveTurnItemStatus(row.status)
    ) {
      return false;
    }
    const restored: OrchestrationV2TurnItem = {
      ...event.payload,
      status: row.status,
      completedAt: row.completed_at === null ? null : DateTime.makeUnsafe(row.completed_at),
      updatedAt: DateTime.makeUnsafe(row.updated_at),
    };
    const encoded = yield* ProjectionStore.encodeTurnItemPayload(restored);
    return encoded === row.payload_json;
  });

  const isSubagentTeardownCleanup = (
    expected: OrchestrationV2Subagent,
    expectedJson: string,
    event: OrchestrationV2DomainEvent,
  ): Effect.Effect<boolean, Schema.SchemaError | SqlError.SqlError> => {
    if (expected.parked === true && expected.status === "idle") {
      if (
        event.type !== "subagent.updated" ||
        event.threadId !== expected.threadId ||
        event.payload.id !== expected.id ||
        event.payload.status !== "idle" ||
        event.payload.parked !== undefined
      ) {
        return Effect.succeed(false);
      }
      const restored: OrchestrationV2Subagent = {
        ...event.payload,
        parked: true,
        updatedAt: expected.updatedAt,
      };
      return ProjectionStore.encodeSubagentPayload(restored).pipe(
        Effect.map((encoded) => encoded === expectedJson),
      );
    }
    if (!isOrchestrationV2WorkActive(expected.status)) {
      return Effect.succeed(false);
    }
    if (event.type === "subagent.updated") {
      if (
        event.threadId !== expected.threadId ||
        event.payload.id !== expected.id ||
        !isTeardownStatus(event.payload.status)
      ) {
        return Effect.succeed(false);
      }
      const restored: OrchestrationV2Subagent = {
        ...event.payload,
        status: expected.status,
        completedAt: expected.completedAt,
        updatedAt: expected.updatedAt,
      };
      return ProjectionStore.encodeSubagentPayload(restored).pipe(
        Effect.map((encoded) => encoded === expectedJson),
      );
    }
    if (event.type === "provider-turn.updated") {
      return Effect.succeed(
        expected.childThreadId !== null &&
          event.threadId === expected.childThreadId &&
          isTeardownStatus(event.payload.status),
      );
    }
    if (event.type === "turn-item.updated") {
      const ownsSubagentItem =
        event.threadId === expected.threadId &&
        event.payload.type === "subagent" &&
        event.payload.subagentId === expected.id;
      const ownsChildRunlessItem =
        expected.childThreadId !== null &&
        event.threadId === expected.childThreadId &&
        event.payload.runId === null;
      if (!ownsSubagentItem && !ownsChildRunlessItem) {
        return Effect.succeed(false);
      }
      return isStoredActiveTurnItemTeardownOnly(event);
    }
    return Effect.succeed(false);
  };

  return {
    verify,
    verifyRunWrite,
    allowsRosterCleanup:
      (expected: OrchestrationV2ProviderThread): FenceExemption<never> =>
      (event) =>
        Effect.succeed(isProviderThreadRosterCleanup(expected, event)),
    allowsTurnItemTeardown:
      (
        expected: OrchestrationV2TurnItem,
        expectedJson: string,
      ): FenceExemption<Schema.SchemaError> =>
      (event) =>
        isTurnItemPayloadTeardownOnly(expected, expectedJson, event),
    allowsSubagentTeardown:
      (
        expected: OrchestrationV2Subagent,
        expectedJson: string,
      ): FenceExemption<Schema.SchemaError | SqlError.SqlError> =>
      (event) =>
        isSubagentTeardownCleanup(expected, expectedJson, event),
  };
});
