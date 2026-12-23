import type { AutomationTriggerError } from "@t3tools/contracts/phase2/automation";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { type ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as AutomationService from "../../../phase2/automation/service.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "../../delegatedTaskModes.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller, unavailable } from "../../threadAccess.ts";
import { Phase2AutomationToolkit } from "./tools.ts";

const toFailure = (error: AutomationTriggerError) =>
  new OrchestratorMcpFailure({
    code: error._tag === "AutomationDisabledError" ? "capability_denied" : "invalid_request",
    message: error.message,
  });

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeInteractionMode = Schema.decodeUnknownOption(ProviderInteractionMode);

const assertCallerWithinTaskLimits = Effect.fn(
  "Phase2AutomationHandlers.assertCallerWithinTaskLimits",
)(function* (
  taskId: ScheduledTaskId,
  options: {
    readonly allowMissingTask?: boolean;
    readonly localMemory?: boolean;
    readonly forbidSelfIngest?: boolean;
  } = {},
) {
  const caller = yield* loadCaller();
  // The ordinary write gate admits full-access links. Job notes stay on their own host.
  if (
    options.localMemory &&
    (callerLinkOrigin(caller) !== undefined || caller.scope.client?.senderThread !== undefined)
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Linked callers cannot read or change this environment's automation memory.",
    });
  }
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly runtime_mode: string;
    readonly interaction_mode: string;
    readonly thread_id: string | null;
  }>`
    SELECT runtime_mode, interaction_mode, thread_id
    FROM scheduled_tasks
    WHERE task_id = ${taskId}
    LIMIT 1
  `.pipe(Effect.mapError(unavailable));

  const task = rows[0];
  if (task === undefined) {
    if (options.allowMissingTask) return;
    return yield* new OrchestratorMcpFailure({
      code: "task_not_found",
      message: `Scheduled task ${taskId} was not found.`,
    });
  }

  if (
    options.forbidSelfIngest &&
    task.thread_id !== null &&
    caller.scope.thread?.threadId === task.thread_id
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "A thread cannot ingest events into a task bound to itself.",
    });
  }

  const taskRuntimeMode = Option.getOrElse(
    decodeRuntimeMode(task.runtime_mode),
    () => "full-access" as const,
  );
  const taskInteractionMode = Option.getOrElse(
    decodeInteractionMode(task.interaction_mode),
    () => "default" as const,
  );

  yield* resolveRuntimeMode(caller.limits.runtimeMode, taskRuntimeMode);
  yield* resolveInteractionMode(caller.limits.interactionMode, taskInteractionMode);

  if (task.thread_id !== null) {
    const bound = yield* caller.threads
      .getThreadShell(ThreadId.make(task.thread_id))
      .pipe(Effect.mapError(unavailable));
    if (bound !== null && bound.deletedAt === null) {
      yield* resolveRuntimeMode(caller.limits.runtimeMode, bound.runtimeMode);
      yield* resolveInteractionMode(caller.limits.interactionMode, bound.interactionMode);
    }
  }
});

const handlers = {
  t3_automation_trigger: McpToolAccess.either(
    (input) => input.action === "evaluate_missed",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.scheduledSlots === undefined || input.policy === undefined) {
          return yield* invalidRequest(
            "Action `evaluate_missed` requires `scheduledSlots` and `policy`.",
          );
        }
        const automation = yield* AutomationService.AutomationTriggerService;
        const now = input.now ?? DateTime.formatIso(yield* DateTime.now);
        return yield* automation
          .evaluateMissedRuns({
            taskId: input.taskId,
            now,
            scheduledSlots: input.scheduledSlots,
            policy: input.policy,
          })
          .pipe(Effect.mapError(toFailure));
      }),
    ),
    McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        yield* assertCallerWithinTaskLimits(input.taskId, {
          allowMissingTask: input.action !== "disable",
          forbidSelfIngest: input.action === "ingest",
        });
        const automation = yield* AutomationService.AutomationTriggerService;
        if (input.action === "disable") {
          return yield* automation
            .disableAutomation({
              taskId: input.taskId,
              ...(input.reason === undefined ? {} : { reason: input.reason }),
            })
            .pipe(Effect.mapError(toFailure));
        }
        if (input.eventId === undefined || input.source === undefined) {
          return yield* invalidRequest("Action `ingest` requires `eventId` and `source`.");
        }
        const occurredAt = input.occurredAt ?? DateTime.formatIso(yield* DateTime.now);
        return yield* automation
          .ingestEvent({
            taskId: input.taskId,
            eventId: input.eventId,
            source: input.source,
            occurredAt,
            ...(input.coalesceKey === undefined ? {} : { coalesceKey: input.coalesceKey }),
            ...(input.payloadSummary === undefined ? {} : { payloadSummary: input.payloadSummary }),
          })
          .pipe(Effect.mapError(toFailure));
      }),
    ),
  ),
  // Full job memory notes and trigger payloads require the same task authority as writing them.
  t3_automation_memory: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        yield* assertCallerWithinTaskLimits(input.taskId, { localMemory: true });
        const automation = yield* AutomationService.AutomationTriggerService;
        const isRead =
          input.action === "read" || (input.action === undefined && input.contentMd === undefined);
        if (isRead) {
          const memory = yield* automation
            .readJobMemory({ taskId: input.taskId })
            .pipe(Effect.mapError(toFailure));
          const latestTriggerContext = yield* automation.getLatestTriggerContext({
            taskId: input.taskId,
          });
          return latestTriggerContext === null
            ? memory
            : {
                ...memory,
                latestTriggerContext: {
                  eventId: latestTriggerContext.eventId,
                  source: latestTriggerContext.source,
                  occurredAt: latestTriggerContext.occurredAt,
                  ...(latestTriggerContext.coalesceKey === undefined
                    ? {}
                    : { coalesceKey: latestTriggerContext.coalesceKey }),
                  ...(latestTriggerContext.payloadSummary === undefined
                    ? {}
                    : { payloadSummary: latestTriggerContext.payloadSummary }),
                  recordedAt: latestTriggerContext.recordedAt,
                },
              };
        }
        if (input.contentMd === undefined) {
          return yield* invalidRequest("Writing job memory requires `contentMd`.");
        }
        return yield* automation
          .writeJobMemory({
            taskId: input.taskId,
            contentMd: input.contentMd,
            ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
          })
          .pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers: { refused: "read or change this environment's automation memory" } },
  ),
} satisfies McpToolAccess.Handlers<typeof Phase2AutomationToolkit.tools>;

export const layer = McpToolAccess.toLayer(Phase2AutomationToolkit, handlers);
