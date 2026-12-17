import {
  ApprovalDecisionAction,
  ApprovalResponseResult,
  EffectClass,
  ExecSecretMcpResult,
  LeaseGeneration,
  OperationId,
  OrchestratorMcpFailure,
  ParentEdgeId,
  ReconcileEdgeResult,
  RuntimeRequestId,
  SecretRef,
  TaskControlError,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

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

const McpExecTool = Tool.make("t3_mcp_exec", {
  description:
    "Execute an upstream stdio MCP tool with host-resolved secretRefs from request_secret so raw credentials never enter agent context or env. Requires deterministic operationId and effectClass; records an idempotent operation receipt.",
  parameters: Schema.Struct({
    threadId: Schema.optionalKey(describedString(ThreadId, "Omit for this thread.")),
    serverName: describedString(TrimmedNonEmptyString, "Configured stdio MCP server."),
    toolName: describedString(TrimmedNonEmptyString, "Upstream tool name."),
    secretRefs: Schema.Array(SecretRef).annotate({
      description: "One-use refs from request_secret; resolved host-side only.",
    }),
    operationId: describedString(OperationId, "Deterministic idempotency key."),
    effectClass: EffectClass.annotate({
      description: "Side-effect class for receipt and reconcile fencing.",
    }),
  }),
  success: ExecSecretMcpResult,
  failure: Phase2ControlToolFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Run secret-scoped MCP tool")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const Phase2ControlToolkit = Toolkit.make(
  ApprovalRespondTool,
  EdgeReconcileTool,
  McpExecTool,
);
