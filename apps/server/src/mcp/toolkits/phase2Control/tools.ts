import {
  ApprovalDecisionAction,
  ApprovalResponseResult,
  EffectClass,
  LeaseGeneration,
  OperationId,
  ParentEdgeId,
  ReconcileEdgeResult,
  TaskControlError,
} from "@t3tools/contracts/phase2/control";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { RuntimeRequestId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ControlService from "../../../phase2/control/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const describedString = <A, RD, RE>(schema: Schema.Codec<A, string, RD, RE>, description: string) =>
  Schema.String.annotate({ description }).pipe(Schema.decodeTo(schema));

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ControlService.TaskControlService,
];

const Phase2ControlToolFailure = Schema.Union([TaskControlError, OrchestratorMcpFailure]);

const ApprovalRespondTool = Tool.make("t3_approval_respond", {
  description:
    "Approve, narrow, decline, or escalate a child thread's pending permission approval within effective authority. For user questions, use t3_pending_request. full-access never grants approval; owner-only actions (deploy, push/PR, external send, host/DB, secrets) must escalate_to_owner or decline.",
  parameters: Schema.Struct({
    parentThreadId: Schema.optionalKey(describedString(ThreadId, "Omit for this thread.")),
    childThreadId: describedString(ThreadId, "Child thread waiting on approval."),
    requestId: describedString(RuntimeRequestId, "Pending approval request id."),
    decision: ApprovalDecisionAction.annotate({
      description: "Use escalate_to_owner or decline for owner-only actions.",
    }),
    narrowedScope: Schema.optionalKey(
      describedString(TrimmedNonEmptyString, "Required with narrow: tighter command/path scope."),
    ),
    reason: Schema.optionalKey(describedString(TrimmedNonEmptyString, "Short audit reason.")),
  }),
  success: ApprovalResponseResult,
  failure: Phase2ControlToolFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Respond to child approval")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EdgeReconcileTool = Tool.make("t3_edge_reconcile", {
  description:
    "Reconcile a parent-child edge after disconnect, timeout, or restart; UNKNOWN is never safe to blind-replay. Probes durable operation receipts first: adopts confirmed outcomes, bumps leaseGeneration for safe retries, or parks missing EXTERNAL_SIDE_EFFECT / ambiguous workspace in NEEDS_HUMAN_RECONCILE.",
  parameters: Schema.Struct({
    edgeId: describedString(ParentEdgeId, "Parent-child edge id."),
    expectedLeaseGeneration: LeaseGeneration.annotate({
      description: "Expected monotonic leaseGeneration for fencing.",
    }),
    effectClass: EffectClass.annotate({
      description: "EXTERNAL_SIDE_EFFECT never auto-replays without a receipt.",
    }),
    operationId: Schema.optionalKey(describedString(OperationId, "Receipt key to probe first.")),
    workspaceAmbiguous: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "True if git/workspace state is unverified." }),
    ),
  }),
  success: ReconcileEdgeResult,
  failure: Phase2ControlToolFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Reconcile a parent-child edge")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const Phase2ControlToolkit = Toolkit.make(ApprovalRespondTool, EdgeReconcileTool);
