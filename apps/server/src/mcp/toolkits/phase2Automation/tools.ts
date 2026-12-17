import {
  AutomationEventId,
  DisableAutomationResult,
  EvaluateMissedRunsResult,
  IngestAutomationEventResult,
  IsoDateTime,
  JobMemorySpec,
  MissedRunPolicy,
  OrchestratorMcpFailure,
  PHASE2_JOB_MEMORY_MAX_BYTES,
  ScheduledTaskId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as AutomationService from "../../../phase2/automation/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  AutomationService.AutomationTriggerService,
  SqlClient.SqlClient,
];

const AutomationTriggerAction = Schema.Literals(["ingest", "evaluate_missed", "disable"]);

const AutomationTriggerTool = Tool.make("t3_automation_trigger", {
  description:
    "Ingest a deduplicated automation event, evaluate missed scheduled slots under grace/spread/coalescing policy, or one-click disable an automation and cancel pending runs.",
  parameters: Schema.Struct({
    action: AutomationTriggerAction,
    taskId: ScheduledTaskId,
    eventId: Schema.optionalKey(AutomationEventId),
    source: Schema.optionalKey(TrimmedNonEmptyString),
    coalesceKey: Schema.optionalKey(TrimmedNonEmptyString),
    occurredAt: Schema.optionalKey(IsoDateTime),
    payloadSummary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
    now: Schema.optionalKey(IsoDateTime),
    scheduledSlots: Schema.optionalKey(Schema.Array(IsoDateTime)),
    policy: Schema.optionalKey(MissedRunPolicy),
    reason: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  success: Schema.Union([
    IngestAutomationEventResult,
    EvaluateMissedRunsResult,
    DisableAutomationResult,
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Trigger or disable an automation")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const AutomationMemoryAction = Schema.Literals(["read", "write"]);

const AutomationMemoryTool = Tool.make("t3_automation_memory", {
  description:
    "Read or atomically overwrite bounded plain-Markdown per-job memory (<=32KB) for a scheduled automation task.",
  parameters: Schema.Struct({
    taskId: ScheduledTaskId,
    action: Schema.optionalKey(AutomationMemoryAction),
    contentMd: Schema.optionalKey(Schema.String),
    maxBytes: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PHASE2_JOB_MEMORY_MAX_BYTES })),
    ),
  }),
  success: JobMemorySpec,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read or write automation job memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const Phase2AutomationToolkit = Toolkit.make(AutomationTriggerTool, AutomationMemoryTool);
