// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous sha256 digest inside SQLite transaction avoids async Effect.promise.
import * as NodeCrypto from "node:crypto";

import {
  type AdvanceLeaseInput,
  type AdvanceLeaseResult,
  type ApprovalDecisionState,
  type ApprovalResponseInput,
  type ApprovalResponseResult,
  AuthorityDeniedError,
  EffectiveAuthority,
  EffectClass,
  type ExecSecretMcpInput,
  type ExecSecretMcpResult,
  LeaseGeneration,
  NeedsHumanReconcileError,
  OperationId,
  type OperationReceipt,
  ParentEdgeId,
  ParentEdgeState,
  type ReconcileEdgeInput,
  type ReconcileEdgeResult,
  type RecordOperationReceiptInput,
  type RecordOperationReceiptResult,
  StaleLeaseError,
  TaskControlError,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  areSecretRefsValid,
  assertCanExerciseAuthority,
  computeEffectiveAuthority,
  findOwnerOnlyAction,
  hasPathTraversalSegment,
  isScopeWithin,
  normalizeScopePath,
} from "./authority.ts";

export class TaskControlService extends Context.Service<
  TaskControlService,
  {
    readonly recordReceipt: (
      input: RecordOperationReceiptInput,
    ) => Effect.Effect<RecordOperationReceiptResult, TaskControlError>;
    readonly reconcileEdge: (
      input: ReconcileEdgeInput,
      options?: { readonly expectedParentThreadId?: ThreadId },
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

interface ParentEdgeRow {
  readonly edge_id: string;
  readonly parent_thread_id: string;
  readonly child_thread_id: string;
  readonly lease_generation: number;
  readonly state: string;
  readonly authority_json: string;
  readonly updated_at: string;
}

interface OperationReceiptRow {
  readonly operation_id: string;
  readonly thread_id: string;
  readonly lease_generation: number;
  readonly effect_class: string;
  readonly outcome_hash: string;
  readonly provenance_json: string;
  readonly committed_at: string;
}

const decodeAuthorityJson = Schema.decodeUnknownOption(Schema.fromJsonString(EffectiveAuthority));
const encodeAuthorityJson = Schema.encodeSync(Schema.fromJsonString(EffectiveAuthority));
const decodeEdgeState = Schema.decodeUnknownOption(ParentEdgeState);
const decodeEffectClass = Schema.decodeUnknownOption(EffectClass);
const decodeProvenanceJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(TrimmedNonEmptyString),
);
const encodeProvenanceJson = Schema.encodeSync(Schema.fromJsonString(TrimmedNonEmptyString));
const encodeOutcomeDigestInput = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      operationId: Schema.String,
      threadId: Schema.String,
      leaseGeneration: Schema.Number,
      effectClass: EffectClass,
      serverName: Schema.String,
      toolName: Schema.String,
      secretRefCount: Schema.Number,
      secretRefsDigest: Schema.String,
    }),
  ),
);

const decodeReceiptRow = (row: OperationReceiptRow): Option.Option<OperationReceipt> => {
  const effectClass = decodeEffectClass(row.effect_class);
  if (Option.isNone(effectClass)) return Option.none();
  const provenance = decodeProvenanceJson(row.provenance_json);
  const receiptProvenance = Option.isSome(provenance)
    ? provenance.value
    : TrimmedNonEmptyString.make(row.provenance_json);
  return Option.some({
    operationId: OperationId.make(row.operation_id),
    threadId: ThreadId.make(row.thread_id),
    leaseGeneration: LeaseGeneration.make(row.lease_generation),
    effectClass: effectClass.value,
    outcomeHash: TrimmedNonEmptyString.make(row.outcome_hash),
    receiptProvenance,
    committedAt: row.committed_at,
  });
};

const sha256HexSync = (payload: string): string =>
  NodeCrypto.createHash("sha256").update(payload, "utf8").digest("hex");

const TERMINAL_RECONCILE_STATES = new Set<string>(["COMPLETED", "CANCELLED"]);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const withControlTransaction = <A, R>(
    effect: Effect.Effect<A, TaskControlError | SqlError.SqlError, R>,
  ) => sql.withTransaction(effect).pipe(Effect.catchTags({ SqlError: Effect.die }));

  const findReceiptByOperationId = Effect.fnUntraced(function* (operationId: OperationId) {
    const rows = yield* sql<OperationReceiptRow>`
      SELECT operation_id, thread_id, lease_generation, effect_class, outcome_hash, provenance_json, committed_at
      FROM phase2_operation_receipts
      WHERE operation_id = ${operationId}
    `;
    return rows[0];
  });

  const findEdgeById = Effect.fnUntraced(function* (edgeId: ParentEdgeId) {
    const rows = yield* sql<ParentEdgeRow>`
      SELECT edge_id, parent_thread_id, child_thread_id, lease_generation, state, authority_json, updated_at
      FROM phase2_parent_edges
      WHERE edge_id = ${edgeId}
    `;
    return rows[0];
  });

  const failWithStaleLease = Effect.fnUntraced(function* (
    edgeId: ParentEdgeId,
    expectedGeneration: LeaseGeneration,
  ) {
    const refreshed = yield* findEdgeById(edgeId);
    return yield* new StaleLeaseError({
      edgeId,
      expectedGeneration,
      actualGeneration: LeaseGeneration.make(refreshed?.lease_generation ?? expectedGeneration),
    });
  });

  const updateEdgeCas = Effect.fnUntraced(function* (params: {
    readonly edgeId: ParentEdgeId;
    readonly expectedLeaseGeneration: LeaseGeneration;
    readonly nextState: "ADOPTED" | "NEEDS_HUMAN_RECONCILE" | "RETRY_FENCED";
    readonly bumpGeneration: boolean;
    readonly updatedAt: string;
  }) {
    const rows = params.bumpGeneration
      ? yield* sql<{ readonly lease_generation: number }>`
          UPDATE phase2_parent_edges
          SET state = ${params.nextState},
              lease_generation = lease_generation + 1,
              updated_at = ${params.updatedAt}
          WHERE edge_id = ${params.edgeId}
            AND lease_generation = ${params.expectedLeaseGeneration}
            AND state NOT IN ('NEEDS_HUMAN_RECONCILE', 'COMPLETED', 'CANCELLED')
          RETURNING lease_generation
        `
      : yield* sql<{ readonly lease_generation: number }>`
          UPDATE phase2_parent_edges
          SET state = ${params.nextState},
              updated_at = ${params.updatedAt}
          WHERE edge_id = ${params.edgeId}
            AND lease_generation = ${params.expectedLeaseGeneration}
            AND state NOT IN ('NEEDS_HUMAN_RECONCILE', 'COMPLETED', 'CANCELLED')
          RETURNING lease_generation
        `;
    const leaseGeneration = rows[0]?.lease_generation;
    if (leaseGeneration === undefined) {
      return yield* failWithStaleLease(params.edgeId, params.expectedLeaseGeneration);
    }
    return LeaseGeneration.make(leaseGeneration);
  });

  const insertOrLoadReceipt = Effect.fnUntraced(function* (receipt: OperationReceipt) {
    const inserted = yield* sql<{ readonly operation_id: string }>`
      INSERT INTO phase2_operation_receipts (
        operation_id,
        thread_id,
        lease_generation,
        effect_class,
        outcome_hash,
        provenance_json,
        committed_at
      ) VALUES (
        ${receipt.operationId},
        ${receipt.threadId},
        ${receipt.leaseGeneration},
        ${receipt.effectClass},
        ${receipt.outcomeHash},
        ${encodeProvenanceJson(receipt.receiptProvenance)},
        ${receipt.committedAt}
      )
      ON CONFLICT(operation_id) DO NOTHING
      RETURNING operation_id
    `;
    if (inserted.length > 0) {
      return { recorded: true, receipt };
    }
    const existingRow = yield* findReceiptByOperationId(receipt.operationId);
    if (existingRow !== undefined && existingRow.thread_id !== receipt.threadId) {
      return yield* new AuthorityDeniedError({
        action: "recordReceipt",
        reason: "Operation receipt id is already bound to a different thread.",
        threadId: receipt.threadId,
      });
    }
    const decoded = existingRow === undefined ? Option.none() : decodeReceiptRow(existingRow);
    if (Option.isNone(decoded)) {
      return yield* new AuthorityDeniedError({
        action: "recordReceipt",
        reason: "Existing operation receipt could not be decoded.",
        threadId: receipt.threadId,
      });
    }
    return { recorded: false, receipt: decoded.value };
  });

  const recordReceipt = Effect.fn("Phase2Control.recordReceipt")(function* (
    input: RecordOperationReceiptInput,
  ) {
    return yield* withControlTransaction(insertOrLoadReceipt(input.receipt));
  });

  const advanceLease = Effect.fn("Phase2Control.advanceLease")(function* (
    input: AdvanceLeaseInput,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    return yield* withControlTransaction(
      Effect.gen(function* () {
        const row = yield* findEdgeById(input.edgeId);
        if (row === undefined) {
          return yield* new NeedsHumanReconcileError({
            edgeId: input.edgeId,
            effectClass: input.effectClass,
            reason: "Parent edge was not found.",
          });
        }
        if (row.lease_generation !== input.expectedLeaseGeneration) {
          return yield* new StaleLeaseError({
            edgeId: input.edgeId,
            expectedGeneration: input.expectedLeaseGeneration,
            actualGeneration: LeaseGeneration.make(row.lease_generation),
          });
        }
        if (row.state === "NEEDS_HUMAN_RECONCILE") {
          return yield* new NeedsHumanReconcileError({
            edgeId: input.edgeId,
            effectClass: input.effectClass,
            reason: "Edge requires human reconciliation before advancing lease.",
          });
        }
        if (input.effectClass === "EXTERNAL_SIDE_EFFECT") {
          return yield* new NeedsHumanReconcileError({
            edgeId: input.edgeId,
            effectClass: input.effectClass,
            reason: "EXTERNAL_SIDE_EFFECT cannot auto-advance lease without human reconcile.",
          });
        }
        const updated = yield* sql<{ readonly lease_generation: number }>`
          UPDATE phase2_parent_edges
          SET lease_generation = lease_generation + 1,
              updated_at = ${nowIso}
          WHERE edge_id = ${input.edgeId}
            AND lease_generation = ${input.expectedLeaseGeneration}
            AND state != 'NEEDS_HUMAN_RECONCILE'
          RETURNING lease_generation
        `;
        const nextGeneration = updated[0]?.lease_generation;
        if (nextGeneration === undefined) {
          return yield* failWithStaleLease(input.edgeId, input.expectedLeaseGeneration);
        }
        return {
          edgeId: input.edgeId,
          leaseGeneration: LeaseGeneration.make(nextGeneration),
        };
      }),
    );
  });

  const reconcileEdge = Effect.fn("Phase2Control.reconcileEdge")(function* (
    input: ReconcileEdgeInput,
    options?: { readonly expectedParentThreadId?: ThreadId },
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    return yield* withControlTransaction(
      Effect.gen(function* () {
        const row = yield* findEdgeById(input.edgeId);
        if (row === undefined) {
          return yield* new NeedsHumanReconcileError({
            edgeId: input.edgeId,
            ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
            effectClass: input.effectClass,
            reason: "Parent edge was not found.",
          });
        }
        if (
          options?.expectedParentThreadId !== undefined &&
          row.parent_thread_id !== options.expectedParentThreadId
        ) {
          return yield* new AuthorityDeniedError({
            action: "reconcileEdge",
            reason: "Caller thread does not own the target parent-child edge.",
            threadId: options.expectedParentThreadId,
          });
        }
        if (row.lease_generation !== input.expectedLeaseGeneration) {
          return yield* new StaleLeaseError({
            edgeId: input.edgeId,
            expectedGeneration: input.expectedLeaseGeneration,
            actualGeneration: LeaseGeneration.make(row.lease_generation),
          });
        }
        if (row.state === "NEEDS_HUMAN_RECONCILE") {
          return yield* new NeedsHumanReconcileError({
            edgeId: input.edgeId,
            ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
            effectClass: input.effectClass,
            reason: "Edge requires human reconciliation before auto-reconcile.",
          });
        }
        if (TERMINAL_RECONCILE_STATES.has(row.state)) {
          return yield* new AuthorityDeniedError({
            action: "reconcileEdge",
            reason: `Edge in terminal state ${row.state} cannot be auto-reconciled.`,
            threadId: ThreadId.make(row.parent_thread_id),
          });
        }

        if (input.operationId !== undefined) {
          const receiptRow = yield* findReceiptByOperationId(input.operationId);
          if (receiptRow !== undefined) {
            const decodedReceipt = decodeReceiptRow(receiptRow);
            if (Option.isNone(decodedReceipt)) {
              return yield* new NeedsHumanReconcileError({
                edgeId: input.edgeId,
                operationId: input.operationId,
                effectClass: input.effectClass,
                reason: "Persisted operation receipt is malformed.",
              });
            }
            if (
              decodedReceipt.value.threadId !== row.child_thread_id &&
              decodedReceipt.value.threadId !== row.parent_thread_id
            ) {
              return yield* new AuthorityDeniedError({
                action: "reconcileEdge",
                reason: "Operation receipt does not belong to this parent-child edge.",
                threadId: ThreadId.make(row.parent_thread_id),
              });
            }
            if (decodedReceipt.value.leaseGeneration !== row.lease_generation) {
              return yield* new StaleLeaseError({
                edgeId: input.edgeId,
                expectedGeneration: LeaseGeneration.make(row.lease_generation),
                actualGeneration: decodedReceipt.value.leaseGeneration,
              });
            }
            const leaseGeneration = yield* updateEdgeCas({
              edgeId: input.edgeId,
              expectedLeaseGeneration: input.expectedLeaseGeneration,
              nextState: "ADOPTED",
              bumpGeneration: false,
              updatedAt: nowIso,
            });
            return {
              edgeId: input.edgeId,
              state: "ADOPTED" as const,
              leaseGeneration,
              adoptedReceipt: decodedReceipt.value,
            };
          }
        }

        if (input.effectClass === "EXTERNAL_SIDE_EFFECT" || input.workspaceAmbiguous === true) {
          const leaseGeneration = yield* updateEdgeCas({
            edgeId: input.edgeId,
            expectedLeaseGeneration: input.expectedLeaseGeneration,
            nextState: "NEEDS_HUMAN_RECONCILE",
            bumpGeneration: false,
            updatedAt: nowIso,
          });
          return {
            edgeId: input.edgeId,
            state: "NEEDS_HUMAN_RECONCILE" as const,
            leaseGeneration,
            adoptedReceipt: null,
          };
        }

        const nextGeneration = yield* updateEdgeCas({
          edgeId: input.edgeId,
          expectedLeaseGeneration: input.expectedLeaseGeneration,
          nextState: "RETRY_FENCED",
          bumpGeneration: true,
          updatedAt: nowIso,
        });
        return {
          edgeId: input.edgeId,
          state: "RETRY_FENCED" as const,
          leaseGeneration: nextGeneration,
          adoptedReceipt: null,
        };
      }),
    );
  });

  const respondApproval = Effect.fn("Phase2Control.respondApproval")(function* (
    input: ApprovalResponseInput,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const ownerOnlyMatch = findOwnerOnlyAction([
      input.narrowedScope,
      input.reason,
      input.requestId,
    ]);
    if (
      ownerOnlyMatch !== undefined &&
      (input.decision === "approve_scoped" || input.decision === "narrow")
    ) {
      return yield* new AuthorityDeniedError({
        action: ownerOnlyMatch,
        reason: `Owner-only action ${ownerOnlyMatch} cannot be approved or narrowed by an agent.`,
        threadId: input.parentThreadId,
      });
    }

    return yield* withControlTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<ParentEdgeRow>`
          SELECT edge_id, parent_thread_id, child_thread_id, lease_generation, state, authority_json, updated_at
          FROM phase2_parent_edges
          WHERE child_thread_id = ${input.childThreadId}
            AND parent_thread_id = ${input.parentThreadId}
          LIMIT 1
        `;
        const row = rows[0];
        if (row === undefined) {
          return yield* new AuthorityDeniedError({
            action: input.decision,
            reason: "No parent-child edge links parentThreadId and childThreadId.",
            threadId: input.parentThreadId,
          });
        }
        const edgeState = decodeEdgeState(row.state);
        const storedAuthority = decodeAuthorityJson(row.authority_json);
        if (Option.isNone(edgeState) || Option.isNone(storedAuthority)) {
          return yield* new AuthorityDeniedError({
            action: input.decision,
            reason: "Stored parent edge state or authority is malformed.",
            threadId: input.parentThreadId,
          });
        }

        let effectiveAuthority = computeEffectiveAuthority(
          storedAuthority.value,
          row.lease_generation,
        );

        const runtimeRequestRows = yield* sql<{
          readonly thread_id: string;
          readonly kind: string;
          readonly payload_json: string;
        }>`
          SELECT thread_id, kind, payload_json
          FROM orchestration_v2_projection_runtime_requests
          WHERE runtime_request_id = ${input.requestId}
          LIMIT 1
        `;
        const pendingRequest = runtimeRequestRows[0];
        if (pendingRequest !== undefined) {
          if (pendingRequest.thread_id !== input.childThreadId) {
            return yield* new AuthorityDeniedError({
              action: input.decision,
              reason: `Pending runtime request ${input.requestId} does not belong to childThreadId.`,
              threadId: input.parentThreadId,
            });
          }
          if (input.decision === "approve_scoped" || input.decision === "narrow") {
            const payloadOwnerOnlyMatch = findOwnerOnlyAction([
              pendingRequest.kind,
              pendingRequest.payload_json,
            ]);
            if (payloadOwnerOnlyMatch !== undefined) {
              return yield* new AuthorityDeniedError({
                action: payloadOwnerOnlyMatch,
                reason: `Owner-only action ${payloadOwnerOnlyMatch} in pending request ${input.requestId} cannot be approved or narrowed by an agent.`,
                threadId: input.parentThreadId,
              });
            }
          }
        }

        if (input.decision === "decline" || input.decision === "escalate_to_owner") {
          const state: ApprovalDecisionState =
            input.decision === "decline" ? "DECLINED" : "ESCALATED_TO_OWNER";
          yield* sql`
            UPDATE phase2_parent_edges
            SET updated_at = ${nowIso}
            WHERE edge_id = ${ParentEdgeId.make(row.edge_id)}
          `;
          return {
            requestId: input.requestId,
            state,
            effectiveAuthority,
          };
        }

        const authorityError = assertCanExerciseAuthority({
          action: input.decision,
          threadId: input.parentThreadId,
          edgeState: edgeState.value,
          authority: effectiveAuthority,
        });
        if (authorityError !== undefined) {
          return yield* authorityError;
        }

        let decisionState: ApprovalDecisionState = "APPROVED_SCOPED";
        if (input.decision === "narrow") {
          if (input.narrowedScope === undefined || hasPathTraversalSegment(input.narrowedScope)) {
            return yield* new AuthorityDeniedError({
              action: "narrow",
              reason: "narrow requires an explicit non-traversing narrowedScope within grants.",
              threadId: input.parentThreadId,
            });
          }
          const normalizedNarrowScope = normalizeScopePath(input.narrowedScope);
          const lease = effectiveAuthority.worktreeLease;
          const withinGrants = effectiveAuthority.explicitWorkspaceGrants.some((grant) =>
            isScopeWithin(normalizedNarrowScope, grant),
          );
          const withinLease = lease !== null && isScopeWithin(normalizedNarrowScope, lease);
          if (!withinGrants || !withinLease) {
            return yield* new AuthorityDeniedError({
              action: "narrow",
              reason: "narrowedScope must stay within effective workspace grants and lease.",
              threadId: input.parentThreadId,
            });
          }
          effectiveAuthority = {
            ...effectiveAuthority,
            explicitWorkspaceGrants: [TrimmedNonEmptyString.make(normalizedNarrowScope)],
          };
          decisionState = "NARROWED";
        }

        yield* sql`
          UPDATE phase2_parent_edges
          SET authority_json = ${encodeAuthorityJson(effectiveAuthority)},
              updated_at = ${nowIso}
          WHERE edge_id = ${ParentEdgeId.make(row.edge_id)}
        `;

        return {
          requestId: input.requestId,
          state: decisionState,
          effectiveAuthority,
        };
      }),
    );
  });

  const execSecretMcp = Effect.fn("Phase2Control.execSecretMcp")(function* (
    input: ExecSecretMcpInput,
  ) {
    if (!areSecretRefsValid(input.secretRefs)) {
      return yield* new AuthorityDeniedError({
        action: "execSecretMcp",
        reason: "Invalid or empty secretRefs; only opaque 32-hex secret-ref handles are allowed.",
        threadId: input.threadId,
      });
    }

    const ownerOnlyAction = findOwnerOnlyAction([input.toolName, input.serverName]);
    if (ownerOnlyAction !== undefined) {
      return yield* new AuthorityDeniedError({
        action: ownerOnlyAction,
        reason: `Owner-only action ${ownerOnlyAction} cannot execute via secret MCP exec.`,
        threadId: input.threadId,
      });
    }

    const secretRefsDigest = sha256HexSync(input.secretRefs.join(","));
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    return yield* withControlTransaction(
      Effect.gen(function* () {
        const edgeRows = yield* sql<ParentEdgeRow>`
          SELECT edge_id, parent_thread_id, child_thread_id, lease_generation, state, authority_json, updated_at
          FROM phase2_parent_edges
          WHERE child_thread_id = ${input.threadId}
          ORDER BY lease_generation DESC
          LIMIT 1
        `;
        const edgeRow = edgeRows[0];
        if (edgeRow === undefined) {
          return yield* new AuthorityDeniedError({
            action: "execSecretMcp",
            reason: "No parent edge authorizes this thread for secret MCP execution.",
            threadId: input.threadId,
          });
        }
        const edgeState = decodeEdgeState(edgeRow.state);
        const storedAuthority = decodeAuthorityJson(edgeRow.authority_json);
        if (Option.isNone(edgeState) || Option.isNone(storedAuthority)) {
          return yield* new AuthorityDeniedError({
            action: "execSecretMcp",
            reason: "Parent edge authority could not be verified.",
            threadId: input.threadId,
          });
        }

        const effectiveAuthority = computeEffectiveAuthority(
          storedAuthority.value,
          edgeRow.lease_generation,
        );
        const authorityError = assertCanExerciseAuthority({
          action: "execSecretMcp",
          threadId: input.threadId,
          edgeState: edgeState.value,
          authority: effectiveAuthority,
        });
        if (authorityError !== undefined) {
          return yield* authorityError;
        }

        const outcomeDigest = sha256HexSync(
          encodeOutcomeDigestInput({
            operationId: input.operationId,
            threadId: input.threadId,
            leaseGeneration: edgeRow.lease_generation,
            effectClass: input.effectClass,
            serverName: input.serverName,
            toolName: input.toolName,
            secretRefCount: input.secretRefs.length,
            secretRefsDigest,
          }),
        );

        const candidateReceipt: OperationReceipt = {
          operationId: input.operationId,
          threadId: input.threadId,
          leaseGeneration: LeaseGeneration.make(edgeRow.lease_generation),
          effectClass: input.effectClass,
          outcomeHash: TrimmedNonEmptyString.make(`sha256:${outcomeDigest}`),
          receiptProvenance: TrimmedNonEmptyString.make(
            `mcp-exec:${input.serverName}:${input.toolName}:refs=${input.secretRefs.length}`,
          ),
          committedAt: nowIso,
        };

        const recorded = yield* insertOrLoadReceipt(candidateReceipt);
        return {
          operationId: input.operationId,
          receipt: recorded.receipt,
        };
      }),
    );
  });

  return TaskControlService.of({
    recordReceipt,
    reconcileEdge,
    advanceLease,
    respondApproval,
    execSecretMcp,
  });
});

export const layer = Layer.effect(TaskControlService, make);
