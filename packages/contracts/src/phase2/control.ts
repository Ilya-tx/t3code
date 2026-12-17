import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  RuntimeRequestId,
  SecretRef,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

export const OperationId = TrimmedNonEmptyString.pipe(Schema.brand("OperationId"));
export type OperationId = typeof OperationId.Type;

export const ParentEdgeId = TrimmedNonEmptyString.pipe(Schema.brand("ParentEdgeId"));
export type ParentEdgeId = typeof ParentEdgeId.Type;

export const LeaseGeneration = NonNegativeInt.pipe(Schema.brand("LeaseGeneration"));
export type LeaseGeneration = typeof LeaseGeneration.Type;

export const EffectClass = Schema.Literals([
  "READ_ONLY",
  "LOCAL_REVERSIBLE",
  "EXTERNAL_SIDE_EFFECT",
]);
export type EffectClass = typeof EffectClass.Type;

export const ParentEdgeState = Schema.Literals([
  "ACTIVE",
  "UNKNOWN",
  "RECONCILE",
  "ADOPTED",
  "RETRY_FENCED",
  "NEEDS_HUMAN_RECONCILE",
  "COMPLETED",
  "CANCELLED",
]);
export type ParentEdgeState = typeof ParentEdgeState.Type;

export const ApprovalDecisionState = Schema.Literals([
  "PENDING",
  "APPROVED_SCOPED",
  "NARROWED",
  "DECLINED",
  "ESCALATED_TO_OWNER",
]);
export type ApprovalDecisionState = typeof ApprovalDecisionState.Type;

export const ApprovalDecisionAction = Schema.Literals([
  "approve_scoped",
  "narrow",
  "decline",
  "escalate_to_owner",
]);
export type ApprovalDecisionAction = typeof ApprovalDecisionAction.Type;

export const OwnerOnlyAction = Schema.Literals([
  "live_deploy_restart",
  "git_push_pr",
  "external_send",
  "destructive_host_db",
  "secrets_access",
  "disallowed_model_spawn",
]);
export type OwnerOnlyAction = typeof OwnerOnlyAction.Type;

export const OperationReceipt = Schema.Struct({
  operationId: OperationId,
  threadId: ThreadId,
  leaseGeneration: LeaseGeneration,
  effectClass: EffectClass,
  outcomeHash: TrimmedNonEmptyString,
  receiptProvenance: TrimmedNonEmptyString,
  committedAt: IsoDateTime,
});
export type OperationReceipt = typeof OperationReceipt.Type;

export const EffectiveAuthority = Schema.Struct({
  explicitWorkspaceGrants: Schema.Array(TrimmedNonEmptyString),
  activeGuardPolicy: Schema.Literals(["allow", "ask", "deny"]),
  childCeiling: TrimmedNonEmptyString,
  worktreeLease: Schema.NullOr(TrimmedNonEmptyString),
  leaseGeneration: LeaseGeneration,
  fullAccessNeverGrantsApproval: Schema.Literal(true),
  deniedOwnerOnlyActions: Schema.Array(OwnerOnlyAction),
});
export type EffectiveAuthority = typeof EffectiveAuthority.Type;

export const ParentEdge = Schema.Struct({
  edgeId: ParentEdgeId,
  parentThreadId: ThreadId,
  childThreadId: ThreadId,
  leaseGeneration: LeaseGeneration,
  state: ParentEdgeState,
  authority: EffectiveAuthority,
  updatedAt: IsoDateTime,
});
export type ParentEdge = typeof ParentEdge.Type;

export const RecordOperationReceiptInput = Schema.Struct({
  receipt: OperationReceipt,
});
export type RecordOperationReceiptInput = typeof RecordOperationReceiptInput.Type;

export const RecordOperationReceiptResult = Schema.Struct({
  recorded: Schema.Boolean,
  receipt: OperationReceipt,
});
export type RecordOperationReceiptResult = typeof RecordOperationReceiptResult.Type;

export const ReconcileEdgeInput = Schema.Struct({
  edgeId: ParentEdgeId,
  operationId: Schema.optionalKey(OperationId),
  expectedLeaseGeneration: LeaseGeneration,
  effectClass: EffectClass,
  workspaceAmbiguous: Schema.optionalKey(Schema.Boolean),
});
export type ReconcileEdgeInput = typeof ReconcileEdgeInput.Type;

export const ReconcileEdgeResult = Schema.Struct({
  edgeId: ParentEdgeId,
  state: Schema.Literals(["ADOPTED", "RETRY_FENCED", "NEEDS_HUMAN_RECONCILE"]),
  leaseGeneration: LeaseGeneration,
  adoptedReceipt: Schema.NullOr(OperationReceipt),
});
export type ReconcileEdgeResult = typeof ReconcileEdgeResult.Type;

export const ReviewEdgeState = Schema.Literals(["UNKNOWN", "RECONCILE", "NEEDS_HUMAN_RECONCILE"]);
export type ReviewEdgeState = typeof ReviewEdgeState.Type;

export const ReviewEdgeSummary = Schema.Struct({
  edgeId: ParentEdgeId,
  childThreadId: ThreadId,
  expectedLeaseGeneration: LeaseGeneration,
  state: ReviewEdgeState,
});
export type ReviewEdgeSummary = typeof ReviewEdgeSummary.Type;

export const ListReviewEdgesInput = Schema.Struct({
  threadId: ThreadId,
});
export type ListReviewEdgesInput = typeof ListReviewEdgesInput.Type;

export const ListReviewEdgesResult = Schema.Struct({
  edges: Schema.Array(ReviewEdgeSummary),
});
export type ListReviewEdgesResult = typeof ListReviewEdgesResult.Type;

export const AdvanceLeaseInput = Schema.Struct({
  edgeId: ParentEdgeId,
  expectedLeaseGeneration: LeaseGeneration,
  effectClass: EffectClass,
});
export type AdvanceLeaseInput = typeof AdvanceLeaseInput.Type;

export const AdvanceLeaseResult = Schema.Struct({
  edgeId: ParentEdgeId,
  leaseGeneration: LeaseGeneration,
});
export type AdvanceLeaseResult = typeof AdvanceLeaseResult.Type;

export const ApprovalResponseInput = Schema.Struct({
  parentThreadId: ThreadId,
  childThreadId: ThreadId,
  requestId: RuntimeRequestId,
  decision: ApprovalDecisionAction,
  narrowedScope: Schema.optionalKey(TrimmedNonEmptyString),
  reason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ApprovalResponseInput = typeof ApprovalResponseInput.Type;

export const ApprovalResponseResult = Schema.Struct({
  requestId: RuntimeRequestId,
  state: ApprovalDecisionState,
  effectiveAuthority: EffectiveAuthority,
});
export type ApprovalResponseResult = typeof ApprovalResponseResult.Type;

export const ExecSecretMcpInput = Schema.Struct({
  threadId: ThreadId,
  serverName: TrimmedNonEmptyString,
  toolName: TrimmedNonEmptyString,
  secretRefs: Schema.Array(SecretRef),
  operationId: OperationId,
  effectClass: EffectClass,
});
export type ExecSecretMcpInput = typeof ExecSecretMcpInput.Type;

export const ExecSecretMcpResult = Schema.Struct({
  operationId: OperationId,
  receipt: OperationReceipt,
});
export type ExecSecretMcpResult = typeof ExecSecretMcpResult.Type;

export class AuthorityDeniedError extends Schema.TaggedError<AuthorityDeniedError>()(
  "AuthorityDeniedError",
  {
    action: TrimmedNonEmptyString,
    reason: TrimmedNonEmptyString,
    threadId: Schema.optionalKey(ThreadId),
  },
) {
  override get message(): string {
    return `Authority denied for ${this.action}: ${this.reason}`;
  }
}

export class StaleLeaseError extends Schema.TaggedError<StaleLeaseError>()("StaleLeaseError", {
  edgeId: ParentEdgeId,
  expectedGeneration: LeaseGeneration,
  actualGeneration: LeaseGeneration,
}) {
  override get message(): string {
    return `Stale lease generation on edge ${this.edgeId}: expected ${this.expectedGeneration}, found ${this.actualGeneration}.`;
  }
}

export class NeedsHumanReconcileError extends Schema.TaggedError<NeedsHumanReconcileError>()(
  "NeedsHumanReconcileError",
  {
    edgeId: ParentEdgeId,
    operationId: Schema.optionalKey(OperationId),
    effectClass: EffectClass,
    reason: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return `Edge ${this.edgeId} requires human reconciliation (${this.effectClass}): ${this.reason}`;
  }
}

export const TaskControlError = Schema.Union([
  AuthorityDeniedError,
  StaleLeaseError,
  NeedsHumanReconcileError,
]);
export type TaskControlError = typeof TaskControlError.Type;
