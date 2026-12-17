import {
  type AdvanceLeaseInput,
  type AdvanceLeaseResult,
  type ApprovalResponseInput,
  type ApprovalResponseResult,
  AuthorityDeniedError,
  type ExecSecretMcpInput,
  type ExecSecretMcpResult,
  NeedsHumanReconcileError,
  type ReconcileEdgeInput,
  type ReconcileEdgeResult,
  type RecordOperationReceiptInput,
  type RecordOperationReceiptResult,
  type TaskControlError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class TaskControlService extends Context.Service<
  TaskControlService,
  {
    readonly recordReceipt: (
      input: RecordOperationReceiptInput,
    ) => Effect.Effect<RecordOperationReceiptResult, TaskControlError>;
    readonly reconcileEdge: (
      input: ReconcileEdgeInput,
    ) => Effect.Effect<ReconcileEdgeResult, TaskControlError>;
    readonly advanceLease: (
      input: AdvanceLeaseInput,
    ) => Effect.Effect<AdvanceLeaseResult, TaskControlError>;
    readonly respondApproval: (
      input: ApprovalResponseInput,
    ) => Effect.Effect<ApprovalResponseResult, TaskControlError>;
    readonly execSecretMcp: (
      input: ExecSecretMcpInput,
    ) => Effect.Effect<ExecSecretMcpResult, TaskControlError>;
  }
>()("t3/phase2/control/service/TaskControlService") {}

const recordReceipt = Effect.fn("Phase2Control.recordReceipt")(function* (
  input: RecordOperationReceiptInput,
) {
  return yield* new AuthorityDeniedError({
    action: "recordReceipt",
    reason: "TaskControlService stub is active until Wave 1 Pod A wires persistence.",
    threadId: input.receipt.threadId,
  });
});

const reconcileEdge = Effect.fn("Phase2Control.reconcileEdge")(function* (
  input: ReconcileEdgeInput,
) {
  return yield* new NeedsHumanReconcileError({
    edgeId: input.edgeId,
    ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
    effectClass: input.effectClass,
    reason: "TaskControlService stub defaults to human reconciliation.",
  });
});

const advanceLease = Effect.fn("Phase2Control.advanceLease")(function* (input: AdvanceLeaseInput) {
  return yield* new NeedsHumanReconcileError({
    edgeId: input.edgeId,
    effectClass: input.effectClass,
    reason: "TaskControlService stub does not advance leases.",
  });
});

const respondApproval = Effect.fn("Phase2Control.respondApproval")(function* (
  input: ApprovalResponseInput,
) {
  return yield* new AuthorityDeniedError({
    action: "respondApproval",
    reason: "Scoped approval handling is closed by default until Wave 1 Pod A activates.",
    threadId: input.parentThreadId,
  });
});

const execSecretMcp = Effect.fn("Phase2Control.execSecretMcp")(function* (
  input: ExecSecretMcpInput,
) {
  return yield* new AuthorityDeniedError({
    action: "execSecretMcp",
    reason: "Host-secret MCP stdio execution is closed by default until Wave 1 Pod A activates.",
    threadId: input.threadId,
  });
});

export const layer = Layer.succeed(
  TaskControlService,
  TaskControlService.of({
    recordReceipt,
    reconcileEdge,
    advanceLease,
    respondApproval,
    execSecretMcp,
  }),
);
