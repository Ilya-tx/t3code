// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous sha256 digest of real tool execution output avoids async overhead.
import * as NodeCrypto from "node:crypto";

import {
  type AdvanceLeaseInput,
  type AdvanceLeaseResult,
  type ApprovalDecisionState,
  type ApprovalResponseInput,
  type ApprovalResponseResult,
  AuthorityDeniedError,
  CommandId,
  EffectiveAuthority,
  EffectClass,
  type ExecSecretMcpInput,
  type ExecSecretMcpResult,
  LeaseGeneration,
  type ListReviewEdgesInput,
  type ListReviewEdgesResult,
  NeedsHumanReconcileError,
  OperationId,
  type OperationReceipt,
  type ParentEdge,
  ParentEdgeId,
  ParentEdgeState,
  ProjectId,
  type ProviderApprovalDecision,
  type ReconcileEdgeInput,
  type ReconcileEdgeResult,
  type RecordOperationReceiptInput,
  type RecordOperationReceiptResult,
  ReviewEdgeSummary,
  type RuntimeRequestId,
  type SecretRef,
  StaleLeaseError,
  TaskControlError,
  ThreadId,
  ThreadToolOverrides,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Guard from "../../guard/Guard.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import {
  areSecretRefsValid,
  assertCanExerciseAuthority,
  computeEffectiveAuthority,
  findOwnerOnlyAction,
  hasPathTraversalSegment,
  intersectAuthorityWithParent,
  intersectScopeLists,
  isScopeWithin,
  normalizeScopePath,
} from "./authority.ts";

export class SecretMcpExecutor extends Context.Service<
  SecretMcpExecutor,
  {
    readonly validateTarget?: (input: {
      readonly threadId: ThreadId;
      readonly projectId?: ProjectId | undefined;
      readonly toolOverrides?: ThreadToolOverrides | undefined;
      readonly serverName: string;
      readonly toolName: string;
      readonly secretRefs: ReadonlyArray<SecretRef>;
    }) => Effect.Effect<void, AuthorityDeniedError>;
    readonly execute: (input: {
      readonly threadId: ThreadId;
      readonly projectId?: ProjectId | undefined;
      readonly toolOverrides?: ThreadToolOverrides | undefined;
      readonly serverName: string;
      readonly toolName: string;
      readonly operationId: OperationId;
      readonly effectClass: EffectClass;
      readonly secretRefs: ReadonlyArray<SecretRef>;
      readonly resolvedSecrets: ReadonlyMap<SecretRef, string>;
    }) => Effect.Effect<
      {
        readonly output: string;
        readonly provenance?: string;
      },
      AuthorityDeniedError
    >;
  }
>()("t3/phase2/control/service/SecretMcpExecutor") {}

export class TaskControlService extends Context.Service<
  TaskControlService,
  {
    readonly registerParentEdge: (input: {
      readonly edgeId?: ParentEdgeId;
      readonly parentThreadId: ThreadId;
      readonly childThreadId: ThreadId;
      readonly explicitWorkspaceGrants: ReadonlyArray<string>;
      readonly worktreeLease: string | null;
      readonly childCeiling: string;
      readonly activeGuardPolicy?: "allow" | "ask" | "deny";
    }) => Effect.Effect<ParentEdge, TaskControlError>;
    readonly recordReceipt: (
      input: RecordOperationReceiptInput,
    ) => Effect.Effect<RecordOperationReceiptResult, TaskControlError>;
    readonly reconcileEdge: (
      input: ReconcileEdgeInput,
      options?: { readonly expectedParentThreadId?: ThreadId },
    ) => Effect.Effect<ReconcileEdgeResult, TaskControlError>;
    readonly listReviewEdges: (
      input: ListReviewEdgesInput,
    ) => Effect.Effect<ListReviewEdgesResult, TaskControlError>;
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
const decodeReviewEdgeSummary = Schema.decodeUnknownOption(ReviewEdgeSummary);
const decodeEffectClass = Schema.decodeUnknownOption(EffectClass);
const encodeProvenanceJson = Schema.encodeSync(Schema.fromJsonString(TrimmedNonEmptyString));
const EXEC_SECRET_MCP_REQUEST_DOMAIN = "t3.phase2.execSecretMcp.request.v1";
const EXEC_SECRET_MCP_PROVENANCE_VERSION = 1;
const EXEC_SECRET_MCP_REQUEST_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const PERSISTED_EXEC_SECRET_MCP_PROVENANCE_KEYS = new Set<string>([
  "version",
  "kind",
  "provenance",
  "requestDigest",
]);
const PersistedExecSecretMcpProvenance = Schema.Struct({
  version: Schema.Literal(EXEC_SECRET_MCP_PROVENANCE_VERSION),
  kind: Schema.Literal("exec_secret_mcp"),
  provenance: TrimmedNonEmptyString,
  requestDigest: Schema.String.check(Schema.isPattern(EXEC_SECRET_MCP_REQUEST_DIGEST_PATTERN)),
});
const decodeExecSecretMcpProvenance = Schema.decodeUnknownOption(PersistedExecSecretMcpProvenance);
const encodeExecSecretMcpProvenanceJson = Schema.encodeSync(
  Schema.fromJsonString(PersistedExecSecretMcpProvenance),
);
const decodeRuntimeRequestCapability = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      responseCapability: Schema.optionalKey(
        Schema.Struct({
          type: Schema.String,
          supportsFeedback: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    }),
  ),
);
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeThreadToolOverrides = Schema.decodeUnknownOption(ThreadToolOverrides);

const ALLOWED_SECRET_EXEC_RUNTIME_MODES = new Set<string>([
  "auto-accept-edits",
  "auto",
  "full-access",
]);
const ALLOWED_TOOL_OVERRIDE_KEYS = new Set<string>(["mcpServers", "skills"]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const collectJsonStrings = (root: unknown): ReadonlyArray<string> => {
  const strings: Array<string> = [];
  const stack: Array<unknown> = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      strings.push(current);
      continue;
    }
    if (Array.isArray(current)) {
      for (const item of current) {
        stack.push(item);
      }
      continue;
    }
    if (isPlainRecord(current)) {
      for (const value of Object.values(current)) {
        stack.push(value);
      }
    }
  }
  return strings;
};

const inspectApprovalPayload = (
  payloadJson: string,
  options: {
    readonly requestId: RuntimeRequestId;
    readonly decision: ApprovalResponseInput["decision"];
    readonly parentThreadId: ThreadId;
    readonly requireValidJson: boolean;
  },
): AuthorityDeniedError | undefined => {
  const decoded = decodeUnknownJson(payloadJson);
  if (Option.isNone(decoded)) {
    const rawMatch = findOwnerOnlyAction([payloadJson]);
    if (rawMatch !== undefined) {
      return new AuthorityDeniedError({
        action: rawMatch,
        reason: `Owner-only action ${rawMatch} in pending request ${options.requestId} cannot be approved or narrowed by an agent.`,
        threadId: options.parentThreadId,
      });
    }
    if (options.requireValidJson) {
      return new AuthorityDeniedError({
        action: options.decision,
        reason: `Approval request ${options.requestId} payload is malformed and cannot be verified.`,
        threadId: options.parentThreadId,
      });
    }
    return undefined;
  }

  if (isPlainRecord(decoded.value)) {
    if (decoded.value["pushHooks"]) {
      return new AuthorityDeniedError({
        action: "git_push_pr",
        reason: `Approval request ${options.requestId} carries pushHooks and requires human owner approval.`,
        threadId: options.parentThreadId,
      });
    }
    if (decoded.value["fullAccessOverride"]) {
      return new AuthorityDeniedError({
        action: options.decision,
        reason: `Approval request ${options.requestId} carries fullAccessOverride and requires human owner approval.`,
        threadId: options.parentThreadId,
      });
    }
  }

  const ownerOnlyMatch = findOwnerOnlyAction([...collectJsonStrings(decoded.value), payloadJson]);
  if (ownerOnlyMatch !== undefined) {
    return new AuthorityDeniedError({
      action: ownerOnlyMatch,
      reason: `Owner-only action ${ownerOnlyMatch} in pending request ${options.requestId} cannot be approved or narrowed by an agent.`,
      threadId: options.parentThreadId,
    });
  }
  return undefined;
};

const supportsLiveDeclineFeedback = (payloadJson: string, kind: string): boolean => {
  if (kind === "user_input") return false;
  const decoded = decodeRuntimeRequestCapability(payloadJson);
  if (Option.isNone(decoded)) return false;
  const capability = decoded.value.responseCapability;
  return capability?.type === "live" && capability.supportsFeedback === true;
};

const SECRET_REF_PREFIX = "secret-ref:";

const containsSensitiveMaterial = (
  text: string,
  secretRefs: ReadonlyArray<SecretRef>,
  resolvedSecrets: ReadonlyMap<SecretRef, string>,
): boolean => {
  for (const ref of secretRefs) {
    const token = ref.slice(SECRET_REF_PREFIX.length);
    if (text.includes(ref) || (token.length > 0 && text.includes(token))) {
      return true;
    }
  }
  for (const value of resolvedSecrets.values()) {
    if (value.length > 0 && text.includes(value)) {
      return true;
    }
  }
  return false;
};

interface DecodedPersistedProvenance {
  readonly receiptProvenance: OperationReceipt["receiptProvenance"];
  readonly execSecretMcpRequestDigest: string | undefined;
}

interface DecodedPersistedReceipt {
  readonly receipt: OperationReceipt;
  readonly execSecretMcpRequestDigest: string | undefined;
}

const decodePersistedProvenance = (raw: string): Option.Option<DecodedPersistedProvenance> => {
  const decodedJson = decodeUnknownJson(raw);
  if (Option.isNone(decodedJson)) {
    const trimmed = raw.trim();
    return trimmed.length > 0
      ? Option.some({
          receiptProvenance: TrimmedNonEmptyString.make(trimmed),
          execSecretMcpRequestDigest: undefined,
        })
      : Option.none();
  }
  if (typeof decodedJson.value === "string") {
    const trimmed = decodedJson.value.trim();
    return trimmed.length > 0
      ? Option.some({
          receiptProvenance: TrimmedNonEmptyString.make(trimmed),
          execSecretMcpRequestDigest: undefined,
        })
      : Option.none();
  }
  if (
    !isPlainRecord(decodedJson.value) ||
    Object.keys(decodedJson.value).some(
      (key) => !PERSISTED_EXEC_SECRET_MCP_PROVENANCE_KEYS.has(key),
    )
  ) {
    return Option.none();
  }
  const decodedEnvelope = decodeExecSecretMcpProvenance(decodedJson.value);
  if (Option.isNone(decodedEnvelope)) {
    return Option.none();
  }
  return Option.some({
    receiptProvenance: decodedEnvelope.value.provenance,
    execSecretMcpRequestDigest: decodedEnvelope.value.requestDigest,
  });
};

const decodePersistedReceiptRow = (
  row: OperationReceiptRow,
): Option.Option<DecodedPersistedReceipt> => {
  const effectClass = decodeEffectClass(row.effect_class);
  if (Option.isNone(effectClass)) return Option.none();
  const provenance = decodePersistedProvenance(row.provenance_json);
  if (Option.isNone(provenance)) return Option.none();
  return Option.some({
    receipt: {
      operationId: OperationId.make(row.operation_id),
      threadId: ThreadId.make(row.thread_id),
      leaseGeneration: LeaseGeneration.make(row.lease_generation),
      effectClass: effectClass.value,
      outcomeHash: TrimmedNonEmptyString.make(row.outcome_hash),
      receiptProvenance: provenance.value.receiptProvenance,
      committedAt: row.committed_at,
    },
    execSecretMcpRequestDigest: provenance.value.execSecretMcpRequestDigest,
  });
};

const decodeReceiptRow = (row: OperationReceiptRow): Option.Option<OperationReceipt> =>
  Option.map(decodePersistedReceiptRow(row), (decoded) => decoded.receipt);

const sha256HexSync = (payload: string): string =>
  NodeCrypto.createHash("sha256").update(payload, "utf8").digest("hex");

const computeExecSecretMcpRequestDigest = (input: {
  readonly operationId: OperationId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly serverName: string;
  readonly toolName: string;
  readonly effectClass: EffectClass;
  readonly secretRefs: ReadonlyArray<SecretRef>;
}): string => {
  const canonicalPayload = JSON.stringify([
    EXEC_SECRET_MCP_REQUEST_DOMAIN,
    input.operationId,
    input.threadId,
    input.projectId,
    input.serverName,
    input.toolName,
    input.effectClass,
    [...input.secretRefs],
  ]);
  return `sha256:${sha256HexSync(canonicalPayload)}`;
};

const verifyExecSecretMcpReceiptRow = (
  existingRow: OperationReceiptRow | undefined,
  expected: {
    readonly operationId: OperationId;
    readonly threadId: ThreadId;
    readonly effectClass: EffectClass;
    readonly expectedRequestDigest: string;
  },
):
  | { readonly ok: true; readonly receipt: OperationReceipt }
  | { readonly ok: false; readonly error: AuthorityDeniedError } => {
  if (existingRow === undefined) {
    return {
      ok: false,
      error: new AuthorityDeniedError({
        action: "execSecretMcp",
        reason: "Existing operation receipt could not be loaded.",
        threadId: expected.threadId,
      }),
    };
  }
  if (existingRow.operation_id !== expected.operationId) {
    return {
      ok: false,
      error: new AuthorityDeniedError({
        action: "execSecretMcp",
        reason: "Operation receipt id does not match this secret MCP request.",
        threadId: expected.threadId,
      }),
    };
  }
  if (existingRow.thread_id !== expected.threadId) {
    return {
      ok: false,
      error: new AuthorityDeniedError({
        action: "execSecretMcp",
        reason: "Operation receipt id is already bound to a different thread.",
        threadId: expected.threadId,
      }),
    };
  }
  const decoded = decodePersistedReceiptRow(existingRow);
  if (Option.isNone(decoded)) {
    return {
      ok: false,
      error: new AuthorityDeniedError({
        action: "execSecretMcp",
        reason: "Existing operation receipt could not be decoded.",
        threadId: expected.threadId,
      }),
    };
  }
  if (decoded.value.execSecretMcpRequestDigest === undefined) {
    return {
      ok: false,
      error: new AuthorityDeniedError({
        action: "execSecretMcp",
        reason: "Operation receipt id was not produced for this secret MCP request.",
        threadId: expected.threadId,
      }),
    };
  }
  if (
    decoded.value.receipt.effectClass !== expected.effectClass ||
    decoded.value.execSecretMcpRequestDigest !== expected.expectedRequestDigest
  ) {
    return {
      ok: false,
      error: new AuthorityDeniedError({
        action: "execSecretMcp",
        reason: "Operation receipt id is already bound to a different secret MCP request.",
        threadId: expected.threadId,
      }),
    };
  }
  return {
    ok: true,
    receipt: decoded.value.receipt,
  };
};

const TERMINAL_RECONCILE_STATES = new Set<string>(["COMPLETED", "CANCELLED"]);
const MAX_REVIEW_EDGES = 20;

const isLiveThreadProjectionConsistent = (input: {
  readonly threadId: ThreadId;
  readonly projectId: string;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
  readonly payloadJson: string;
  readonly expectedParentThreadId?: ThreadId;
}): boolean => {
  if (input.archivedAt !== null || input.deletedAt !== null) {
    return false;
  }
  const trimmedProjectId = input.projectId.trim();
  if (trimmedProjectId.length === 0 || trimmedProjectId !== input.projectId) {
    return false;
  }
  const decodedPayload = decodeUnknownJson(input.payloadJson);
  if (Option.isNone(decodedPayload) || !isPlainRecord(decodedPayload.value)) {
    return false;
  }
  const payload = decodedPayload.value;
  if (payload["id"] !== undefined && payload["id"] !== input.threadId) {
    return false;
  }
  if (payload["projectId"] !== undefined && payload["projectId"] !== input.projectId) {
    return false;
  }
  if (payload["archivedAt"] !== undefined && payload["archivedAt"] !== null) {
    return false;
  }
  if (payload["deletedAt"] !== undefined && payload["deletedAt"] !== null) {
    return false;
  }
  if (
    input.expectedParentThreadId !== undefined &&
    "lineage" in payload &&
    payload["lineage"] !== undefined &&
    payload["lineage"] !== null
  ) {
    if (!isPlainRecord(payload["lineage"])) {
      return false;
    }
    const lineageParent = payload["lineage"]["parentThreadId"];
    if (
      lineageParent !== undefined &&
      lineageParent !== null &&
      lineageParent !== input.expectedParentThreadId
    ) {
      return false;
    }
  }
  return true;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const makeOrchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const makeSecretMcpExecutor = yield* Effect.serviceOption(SecretMcpExecutor);
  const makeSecretRequests = yield* Effect.serviceOption(SecretRequests.SecretRequests);
  const makeGuard = yield* Effect.serviceOption(Guard.Guard);
  const operationLocks = new Map<
    string,
    { readonly semaphore: Semaphore.Semaphore; waiters: number }
  >();

  const withOperationLock = <A, E, R>(
    operationId: OperationId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        let entry = operationLocks.get(operationId);
        if (entry === undefined) {
          entry = { semaphore: Semaphore.makeUnsafe(1), waiters: 0 };
          operationLocks.set(operationId, entry);
        }
        entry.waiters += 1;
        return entry;
      }),
      (entry) => entry.semaphore.withPermits(1)(effect),
      (entry) =>
        Effect.sync(() => {
          entry.waiters -= 1;
          if (entry.waiters === 0 && operationLocks.get(operationId) === entry) {
            operationLocks.delete(operationId);
          }
        }),
    );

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

  const findParentEdgeForChild = Effect.fnUntraced(function* (childThreadId: ThreadId) {
    const rows = yield* sql<ParentEdgeRow>`
      SELECT edge_id, parent_thread_id, child_thread_id, lease_generation, state, authority_json, updated_at
      FROM phase2_parent_edges
      WHERE child_thread_id = ${childThreadId}
      ORDER BY lease_generation DESC, updated_at DESC
      LIMIT 1
    `;
    return rows[0];
  });

  const readLiveThreadWorktreePath = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<{ readonly worktree_path: string | null }>`
      SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END AS worktree_path
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `;
    const raw = rows[0]?.worktree_path;
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      hasPathTraversalSegment(trimmed) ||
      findOwnerOnlyAction([trimmed]) !== undefined
    ) {
      return null;
    }
    const normalized = normalizeScopePath(trimmed);
    return normalized.length > 0 ? TrimmedNonEmptyString.make(normalized) : null;
  });

  const resolveEffectiveEdgeAuthority = Effect.fnUntraced(function* (
    row: ParentEdgeRow,
    visited: ReadonlySet<string> = new Set(),
  ): Effect.fn.Return<Option.Option<EffectiveAuthority>, SqlError.SqlError> {
    if (visited.has(row.child_thread_id)) {
      return Option.none();
    }
    const stored = decodeAuthorityJson(row.authority_json);
    if (Option.isNone(stored)) {
      return Option.none();
    }
    let effective = computeEffectiveAuthority(stored.value, row.lease_generation);
    if (effective.worktreeLease === null) {
      const liveWorktreePath = yield* readLiveThreadWorktreePath(
        ThreadId.make(row.child_thread_id),
      );
      if (liveWorktreePath !== null) {
        const grants =
          stored.value.explicitWorkspaceGrants.length === 0
            ? [liveWorktreePath]
            : stored.value.explicitWorkspaceGrants;
        effective = computeEffectiveAuthority(
          {
            ...stored.value,
            explicitWorkspaceGrants: grants,
            worktreeLease: liveWorktreePath,
          },
          row.lease_generation,
        );
        const nextVisited = new Set(visited);
        nextVisited.add(row.child_thread_id);
        const grandparentRow = yield* findParentEdgeForChild(ThreadId.make(row.parent_thread_id));
        if (grandparentRow !== undefined) {
          const grandparentAuthority = yield* resolveEffectiveEdgeAuthority(
            grandparentRow,
            nextVisited,
          );
          if (Option.isNone(grandparentAuthority)) {
            return Option.none();
          }
          effective = intersectAuthorityWithParent(effective, grandparentAuthority.value);
        }
      }
    }
    return Option.some(effective);
  });

  const failApprovalCas = Effect.fnUntraced(function* (params: {
    readonly edgeId: ParentEdgeId;
    readonly expectedLeaseGeneration: LeaseGeneration;
    readonly action: ApprovalResponseInput["decision"];
    readonly parentThreadId: ThreadId;
  }) {
    const refreshed = yield* findEdgeById(params.edgeId);
    if (refreshed !== undefined && refreshed.lease_generation !== params.expectedLeaseGeneration) {
      return yield* new StaleLeaseError({
        edgeId: params.edgeId,
        expectedGeneration: params.expectedLeaseGeneration,
        actualGeneration: LeaseGeneration.make(refreshed.lease_generation),
      });
    }
    return yield* new AuthorityDeniedError({
      action: params.action,
      reason: "Parent edge is no longer active for scoped approval.",
      threadId: params.parentThreadId,
    });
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

  const insertOrLoadReceipt = Effect.fnUntraced(function* (
    receipt: OperationReceipt,
    options?: {
      readonly execSecretMcpRequestDigest?: string | undefined;
    },
  ) {
    const provenanceJson =
      options?.execSecretMcpRequestDigest !== undefined
        ? encodeExecSecretMcpProvenanceJson({
            version: EXEC_SECRET_MCP_PROVENANCE_VERSION,
            kind: "exec_secret_mcp",
            provenance: receipt.receiptProvenance,
            requestDigest: options.execSecretMcpRequestDigest,
          })
        : encodeProvenanceJson(receipt.receiptProvenance);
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
        ${provenanceJson},
        ${receipt.committedAt}
      )
      ON CONFLICT(operation_id) DO NOTHING
      RETURNING operation_id
    `;
    if (inserted.length > 0) {
      return { recorded: true, receipt };
    }
    const existingRow = yield* findReceiptByOperationId(receipt.operationId);
    if (options?.execSecretMcpRequestDigest !== undefined) {
      const verified = verifyExecSecretMcpReceiptRow(existingRow, {
        operationId: receipt.operationId,
        threadId: receipt.threadId,
        effectClass: receipt.effectClass,
        expectedRequestDigest: options.execSecretMcpRequestDigest,
      });
      if (!verified.ok) {
        return yield* verified.error;
      }
      return { recorded: false, receipt: verified.receipt };
    }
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

  const registerParentEdge = Effect.fn("Phase2Control.registerParentEdge")(function* (input: {
    readonly edgeId?: ParentEdgeId;
    readonly parentThreadId: ThreadId;
    readonly childThreadId: ThreadId;
    readonly explicitWorkspaceGrants: ReadonlyArray<string>;
    readonly worktreeLease: string | null;
    readonly childCeiling: string;
    readonly activeGuardPolicy?: "allow" | "ask" | "deny";
  }) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const edgeId =
      input.edgeId ?? ParentEdgeId.make(`edge:${input.parentThreadId}:${input.childThreadId}`);
    const initialGeneration = LeaseGeneration.make(1);
    const activeGuardPolicy =
      input.activeGuardPolicy ?? (input.childCeiling === "approval-required" ? "ask" : "allow");
    const rawGrants = input.explicitWorkspaceGrants
      .map((grant) => grant.trim())
      .filter((grant) => grant.length > 0 && !hasPathTraversalSegment(grant))
      .map((grant) => TrimmedNonEmptyString.make(grant));
    const rawLease =
      input.worktreeLease !== null &&
      input.worktreeLease.trim().length > 0 &&
      !hasPathTraversalSegment(input.worktreeLease)
        ? TrimmedNonEmptyString.make(input.worktreeLease.trim())
        : null;
    const derivedAuthority = computeEffectiveAuthority(
      {
        explicitWorkspaceGrants: rawGrants,
        activeGuardPolicy,
        childCeiling: TrimmedNonEmptyString.make(input.childCeiling.trim() || "approval-required"),
        worktreeLease: rawLease,
        leaseGeneration: initialGeneration,
        fullAccessNeverGrantsApproval: true,
        deniedOwnerOnlyActions: [],
      },
      initialGeneration,
    );

    const decodeEdgeRow = (row: ParentEdgeRow) => {
      const state = decodeEdgeState(row.state);
      const storedAuthority = decodeAuthorityJson(row.authority_json);
      if (Option.isNone(state) || Option.isNone(storedAuthority)) {
        return Option.none<ParentEdge>();
      }
      return Option.some<ParentEdge>({
        edgeId: ParentEdgeId.make(row.edge_id),
        parentThreadId: ThreadId.make(row.parent_thread_id),
        childThreadId: ThreadId.make(row.child_thread_id),
        leaseGeneration: LeaseGeneration.make(row.lease_generation),
        state: state.value,
        authority: computeEffectiveAuthority(storedAuthority.value, row.lease_generation),
        updatedAt: row.updated_at,
      });
    };

    return yield* withControlTransaction(
      Effect.gen(function* () {
        const existingPair = yield* sql<ParentEdgeRow>`
          SELECT edge_id, parent_thread_id, child_thread_id, lease_generation, state, authority_json, updated_at
          FROM phase2_parent_edges
          WHERE parent_thread_id = ${input.parentThreadId}
            AND child_thread_id = ${input.childThreadId}
          LIMIT 1
        `;
        const pairRow = existingPair[0];
        if (pairRow !== undefined) {
          const decoded = decodeEdgeRow(pairRow);
          if (Option.isNone(decoded)) {
            return yield* new AuthorityDeniedError({
              action: "registerParentEdge",
              reason: "Existing parent edge state or authority is malformed.",
              threadId: input.parentThreadId,
            });
          }
          return decoded.value;
        }

        const callerParentEdge = yield* findParentEdgeForChild(input.parentThreadId);
        let authorityToPersist = derivedAuthority;
        if (callerParentEdge !== undefined) {
          const callerParentAuthority = yield* resolveEffectiveEdgeAuthority(callerParentEdge);
          if (Option.isNone(callerParentAuthority)) {
            return yield* new AuthorityDeniedError({
              action: "registerParentEdge",
              reason: "Caller parent edge authority is malformed.",
              threadId: input.parentThreadId,
            });
          }
          authorityToPersist = intersectAuthorityWithParent(
            derivedAuthority,
            callerParentAuthority.value,
          );
        }

        yield* sql`
          INSERT INTO phase2_parent_edges (
            edge_id,
            parent_thread_id,
            child_thread_id,
            lease_generation,
            state,
            authority_json,
            updated_at
          ) VALUES (
            ${edgeId},
            ${input.parentThreadId},
            ${input.childThreadId},
            ${initialGeneration},
            'ACTIVE',
            ${encodeAuthorityJson(authorityToPersist)},
            ${nowIso}
          )
          ON CONFLICT(edge_id) DO NOTHING
        `;

        const row = yield* findEdgeById(edgeId);
        if (row === undefined) {
          return yield* new AuthorityDeniedError({
            action: "registerParentEdge",
            reason: "Parent edge could not be loaded after registration.",
            threadId: input.parentThreadId,
          });
        }
        if (
          row.parent_thread_id !== input.parentThreadId ||
          row.child_thread_id !== input.childThreadId
        ) {
          return yield* new AuthorityDeniedError({
            action: "registerParentEdge",
            reason: "Parent edge id is already bound to a different thread pair.",
            threadId: input.parentThreadId,
          });
        }
        const decoded = decodeEdgeRow(row);
        if (Option.isNone(decoded)) {
          return yield* new AuthorityDeniedError({
            action: "registerParentEdge",
            reason: "Stored parent edge state or authority is malformed.",
            threadId: input.parentThreadId,
          });
        }
        return decoded.value;
      }),
    );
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

  const listReviewEdges = Effect.fn("Phase2Control.listReviewEdges")(function* (
    input: ListReviewEdgesInput,
  ) {
    return yield* withControlTransaction(
      Effect.gen(function* () {
        const parentRows = yield* sql<{
          readonly project_id: string;
          readonly archived_at: string | null;
          readonly deleted_at: string | null;
          readonly payload_json: string;
        }>`
          SELECT project_id, archived_at, deleted_at, payload_json
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${input.threadId}
          LIMIT 1
        `;
        const parentRow = parentRows[0];
        if (
          parentRow === undefined ||
          !isLiveThreadProjectionConsistent({
            threadId: input.threadId,
            projectId: parentRow.project_id,
            archivedAt: parentRow.archived_at,
            deletedAt: parentRow.deleted_at,
            payloadJson: parentRow.payload_json,
          })
        ) {
          return yield* new AuthorityDeniedError({
            action: "listReviewEdges",
            reason: "Thread is not available for review edge lookup.",
            threadId: input.threadId,
          });
        }

        const parentProjectId = parentRow.project_id;
        // CROSS JOIN drives from phase2_parent_edges_parent_idx then probes child threads by PK.
        const rows = yield* sql<{
          readonly edge_id: string;
          readonly child_thread_id: string;
          readonly lease_generation: number;
          readonly state: string;
          readonly child_project_id: string;
          readonly child_archived_at: string | null;
          readonly child_deleted_at: string | null;
          readonly child_payload_json: string;
        }>`
          SELECT
            e.edge_id,
            e.child_thread_id,
            e.lease_generation,
            e.state,
            child.project_id AS child_project_id,
            child.archived_at AS child_archived_at,
            child.deleted_at AS child_deleted_at,
            child.payload_json AS child_payload_json
          FROM phase2_parent_edges AS e
          CROSS JOIN orchestration_v2_projection_threads AS child
            ON child.thread_id = e.child_thread_id
          WHERE e.parent_thread_id = ${input.threadId}
            AND e.child_thread_id != ${input.threadId}
            AND e.state IN ('UNKNOWN', 'RECONCILE', 'NEEDS_HUMAN_RECONCILE')
            AND e.lease_generation >= 0
            AND child.project_id = ${parentProjectId}
            AND child.archived_at IS NULL
            AND child.deleted_at IS NULL
            AND (CASE WHEN json_valid(child.payload_json) THEN json_type(child.payload_json) END) = 'object'
            AND (
              CASE WHEN json_valid(child.payload_json) THEN json_type(child.payload_json, '$.id') END IS NULL
              OR CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.id') END = child.thread_id
            )
            AND (
              CASE WHEN json_valid(child.payload_json) THEN json_type(child.payload_json, '$.projectId') END IS NULL
              OR CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.projectId') END = ${parentProjectId}
            )
            AND CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.archivedAt') END IS NULL
            AND CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.deletedAt') END IS NULL
            AND (
              CASE WHEN json_valid(child.payload_json) THEN json_type(child.payload_json, '$.lineage') END IS NULL
              OR CASE WHEN json_valid(child.payload_json) THEN json_type(child.payload_json, '$.lineage') END = 'null'
              OR (
                CASE WHEN json_valid(child.payload_json) THEN json_type(child.payload_json, '$.lineage') END = 'object'
                AND (
                  CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.lineage.parentThreadId') END IS NULL
                  OR CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.lineage.parentThreadId') END = ${input.threadId}
                )
              )
            )
          ORDER BY e.updated_at DESC, e.edge_id ASC
          LIMIT ${MAX_REVIEW_EDGES}
        `;

        const edges: Array<ReviewEdgeSummary> = [];
        for (const row of rows) {
          const decoded = decodeReviewEdgeSummary({
            edgeId: row.edge_id,
            childThreadId: row.child_thread_id,
            expectedLeaseGeneration: row.lease_generation,
            state: row.state,
          });
          if (Option.isNone(decoded)) continue;
          if (
            !isLiveThreadProjectionConsistent({
              threadId: decoded.value.childThreadId,
              projectId: row.child_project_id,
              archivedAt: row.child_archived_at,
              deletedAt: row.child_deleted_at,
              payloadJson: row.child_payload_json,
              expectedParentThreadId: input.threadId,
            })
          ) {
            continue;
          }
          edges.push(decoded.value);
        }
        return { edges };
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

    const orchestrator = Option.orElse(
      yield* Effect.serviceOption(Orchestrator.OrchestratorV2),
      () => makeOrchestrator,
    );

    const prepared = yield* withControlTransaction(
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
        const resolvedAuthority = yield* resolveEffectiveEdgeAuthority(row);
        if (Option.isNone(edgeState) || Option.isNone(resolvedAuthority)) {
          return yield* new AuthorityDeniedError({
            action: input.decision,
            reason: "Stored parent edge state or authority is malformed.",
            threadId: input.parentThreadId,
          });
        }

        let effectiveAuthority = resolvedAuthority.value;
        const expectedLeaseGeneration = LeaseGeneration.make(row.lease_generation);

        const runtimeRequestRows = yield* sql<{
          readonly thread_id: string;
          readonly node_id: string;
          readonly kind: string;
          readonly status: string;
          readonly payload_json: string;
        }>`
          SELECT thread_id, node_id, kind, status, payload_json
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
          if (pendingRequest.status !== "pending") {
            return yield* new AuthorityDeniedError({
              action: input.decision,
              reason: `Runtime request ${input.requestId} is already ${pendingRequest.status} and cannot be decided again.`,
              threadId: input.parentThreadId,
            });
          }
          if (pendingRequest.kind === "user_input" && input.decision !== "escalate_to_owner") {
            return yield* new AuthorityDeniedError({
              action: input.decision,
              reason: `Runtime request ${input.requestId} is a user_input question and cannot be approved via approval control.`,
              threadId: input.parentThreadId,
            });
          }
          if (input.decision === "approve_scoped" || input.decision === "narrow") {
            const kindOwnerOnlyMatch = findOwnerOnlyAction([pendingRequest.kind]);
            if (kindOwnerOnlyMatch !== undefined) {
              return yield* new AuthorityDeniedError({
                action: kindOwnerOnlyMatch,
                reason: `Owner-only action ${kindOwnerOnlyMatch} in pending request ${input.requestId} cannot be approved or narrowed by an agent.`,
                threadId: input.parentThreadId,
              });
            }
            const requestPayloadError = inspectApprovalPayload(pendingRequest.payload_json, {
              requestId: input.requestId,
              decision: input.decision,
              parentThreadId: input.parentThreadId,
              requireValidJson: false,
            });
            if (requestPayloadError !== undefined) {
              return yield* requestPayloadError;
            }
          }
        }

        if (input.decision === "approve_scoped" || input.decision === "narrow") {
          const pendingNodeId = pendingRequest?.node_id ?? null;
          const approvalItemRows = yield* sql<{ readonly payload_json: string }>`
            SELECT payload_json
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${input.childThreadId}
              AND type = 'approval_request'
              AND (
                (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.requestId') END = ${input.requestId})
                OR (${pendingNodeId} IS NOT NULL AND node_id = ${pendingNodeId} AND NOT json_valid(payload_json))
              )
            ORDER BY ordinal ASC
          `;
          for (const approvalItem of approvalItemRows) {
            const itemError = inspectApprovalPayload(approvalItem.payload_json, {
              requestId: input.requestId,
              decision: input.decision,
              parentThreadId: input.parentThreadId,
              requireValidJson: true,
            });
            if (itemError !== undefined) {
              return yield* itemError;
            }
          }
        }

        const shouldDispatchLive =
          Option.isSome(orchestrator) &&
          pendingRequest !== undefined &&
          input.decision !== "escalate_to_owner";
        const edgeId = ParentEdgeId.make(row.edge_id);

        if (input.decision === "decline" || input.decision === "escalate_to_owner") {
          const state: ApprovalDecisionState =
            input.decision === "decline" ? "DECLINED" : "ESCALATED_TO_OWNER";
          if (!shouldDispatchLive) {
            yield* sql`
              UPDATE phase2_parent_edges
              SET updated_at = ${nowIso}
              WHERE edge_id = ${edgeId}
            `;
          }
          return {
            edgeId,
            expectedLeaseGeneration,
            state,
            effectiveAuthority,
            normalizedNarrowScope: undefined,
            liveDispatch: shouldDispatchLive
              ? {
                  decision: "decline" as ProviderApprovalDecision,
                  feedback:
                    input.reason !== undefined &&
                    input.reason.trim().length > 0 &&
                    supportsLiveDeclineFeedback(pendingRequest.payload_json, pendingRequest.kind)
                      ? input.reason.trim()
                      : undefined,
                }
              : undefined,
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
        let normalizedNarrowScope: string | undefined;
        if (input.decision === "narrow") {
          if (input.narrowedScope === undefined || hasPathTraversalSegment(input.narrowedScope)) {
            return yield* new AuthorityDeniedError({
              action: "narrow",
              reason: "narrow requires an explicit non-traversing narrowedScope within grants.",
              threadId: input.parentThreadId,
            });
          }
          normalizedNarrowScope = normalizeScopePath(input.narrowedScope);
          const lease = effectiveAuthority.worktreeLease;
          const withinGrants = effectiveAuthority.explicitWorkspaceGrants.some((grant) =>
            isScopeWithin(normalizedNarrowScope!, grant),
          );
          const withinLease = lease !== null && isScopeWithin(normalizedNarrowScope, lease);
          if (!withinGrants || !withinLease) {
            return yield* new AuthorityDeniedError({
              action: "narrow",
              reason: "narrowedScope must stay within effective workspace grants and lease.",
              threadId: input.parentThreadId,
            });
          }
          const intersectedGrants = intersectScopeLists(
            effectiveAuthority.explicitWorkspaceGrants,
            [normalizedNarrowScope],
          );
          if (intersectedGrants.length === 0) {
            return yield* new AuthorityDeniedError({
              action: "narrow",
              reason: "narrowedScope must stay within effective workspace grants and lease.",
              threadId: input.parentThreadId,
            });
          }
          effectiveAuthority = computeEffectiveAuthority(
            {
              ...effectiveAuthority,
              explicitWorkspaceGrants: intersectedGrants,
            },
            row.lease_generation,
          );
          decisionState = "NARROWED";
        }

        if (!shouldDispatchLive) {
          const updated =
            normalizedNarrowScope !== undefined
              ? yield* sql<{ readonly lease_generation: number }>`
                  UPDATE phase2_parent_edges
                  SET authority_json = ${encodeAuthorityJson(effectiveAuthority)},
                      updated_at = ${nowIso}
                  WHERE edge_id = ${edgeId}
                    AND lease_generation = ${expectedLeaseGeneration}
                    AND state IN ('ACTIVE', 'ADOPTED', 'RETRY_FENCED')
                  RETURNING lease_generation
                `
              : yield* sql<{ readonly lease_generation: number }>`
                  UPDATE phase2_parent_edges
                  SET updated_at = ${nowIso}
                  WHERE edge_id = ${edgeId}
                    AND lease_generation = ${expectedLeaseGeneration}
                    AND state IN ('ACTIVE', 'ADOPTED', 'RETRY_FENCED')
                  RETURNING lease_generation
                `;
          if (updated.length === 0) {
            return yield* failApprovalCas({
              edgeId,
              expectedLeaseGeneration,
              action: input.decision,
              parentThreadId: input.parentThreadId,
            });
          }
        }

        return {
          edgeId,
          expectedLeaseGeneration,
          state: decisionState,
          effectiveAuthority,
          normalizedNarrowScope,
          liveDispatch: shouldDispatchLive
            ? {
                decision: "accept" as ProviderApprovalDecision,
                feedback: undefined,
              }
            : undefined,
        };
      }),
    );

    let finalAuthority = prepared.effectiveAuthority;
    if (prepared.liveDispatch !== undefined && Option.isSome(orchestrator)) {
      const liveDispatch = prepared.liveDispatch;
      // Dispatch outside SQLite transaction so OrchestratorV2 acquires its own thread lock cleanly.
      yield* orchestrator.value
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(
            `phase2-approval:${input.childThreadId}:${input.requestId}:${input.decision}`,
          ),
          threadId: input.childThreadId,
          requestId: input.requestId,
          decision: liveDispatch.decision,
          ...(liveDispatch.feedback === undefined ? {} : { feedback: liveDispatch.feedback }),
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Failed to dispatch live runtime request response", {
              threadId: input.childThreadId,
              requestId: input.requestId,
              decision: input.decision,
              errorTag: cause._tag,
            }),
          ),
          Effect.mapError(
            () =>
              new AuthorityDeniedError({
                action: input.decision,
                reason: `Live runtime request ${input.requestId} could not be resolved through orchestration.`,
                threadId: input.parentThreadId,
              }),
          ),
        );

      finalAuthority = yield* withControlTransaction(
        Effect.gen(function* () {
          if (input.decision === "decline") {
            yield* sql`
              UPDATE phase2_parent_edges
              SET updated_at = ${nowIso}
              WHERE edge_id = ${prepared.edgeId}
            `;
            return prepared.effectiveAuthority;
          }

          if (prepared.normalizedNarrowScope === undefined) {
            const updatedRows = yield* sql<ParentEdgeRow>`
              UPDATE phase2_parent_edges
              SET updated_at = ${nowIso}
              WHERE edge_id = ${prepared.edgeId}
                AND lease_generation = ${prepared.expectedLeaseGeneration}
                AND state IN ('ACTIVE', 'ADOPTED', 'RETRY_FENCED')
              RETURNING edge_id, parent_thread_id, child_thread_id, lease_generation, state, authority_json, updated_at
            `;
            const updatedRow = updatedRows[0];
            if (updatedRow === undefined) {
              return yield* failApprovalCas({
                edgeId: prepared.edgeId,
                expectedLeaseGeneration: prepared.expectedLeaseGeneration,
                action: input.decision,
                parentThreadId: input.parentThreadId,
              });
            }
            const refreshedAuthority = yield* resolveEffectiveEdgeAuthority(updatedRow);
            return Option.getOrElse(refreshedAuthority, () => prepared.effectiveAuthority);
          }

          const currentRow = yield* findEdgeById(prepared.edgeId);
          if (currentRow === undefined) {
            return yield* failApprovalCas({
              edgeId: prepared.edgeId,
              expectedLeaseGeneration: prepared.expectedLeaseGeneration,
              action: input.decision,
              parentThreadId: input.parentThreadId,
            });
          }
          if (currentRow.lease_generation !== prepared.expectedLeaseGeneration) {
            return yield* new StaleLeaseError({
              edgeId: prepared.edgeId,
              expectedGeneration: prepared.expectedLeaseGeneration,
              actualGeneration: LeaseGeneration.make(currentRow.lease_generation),
            });
          }
          const currentState = decodeEdgeState(currentRow.state);
          const currentAuthority = yield* resolveEffectiveEdgeAuthority(currentRow);
          if (Option.isNone(currentState) || Option.isNone(currentAuthority)) {
            return yield* new AuthorityDeniedError({
              action: input.decision,
              reason: "Stored parent edge state or authority is malformed.",
              threadId: input.parentThreadId,
            });
          }
          const currentAuthorityError = assertCanExerciseAuthority({
            action: input.decision,
            threadId: input.parentThreadId,
            edgeState: currentState.value,
            authority: currentAuthority.value,
          });
          if (currentAuthorityError !== undefined) {
            return yield* currentAuthorityError;
          }

          const withinCurrentLease =
            currentAuthority.value.worktreeLease !== null &&
            isScopeWithin(prepared.normalizedNarrowScope, currentAuthority.value.worktreeLease);
          const monotonicGrants = intersectScopeLists(
            currentAuthority.value.explicitWorkspaceGrants,
            [prepared.normalizedNarrowScope],
          );
          if (!withinCurrentLease || monotonicGrants.length === 0) {
            return yield* new AuthorityDeniedError({
              action: "narrow",
              reason: "narrowedScope no longer stays within current effective workspace grants.",
              threadId: input.parentThreadId,
            });
          }
          const monotonicAuthority = computeEffectiveAuthority(
            {
              ...currentAuthority.value,
              explicitWorkspaceGrants: monotonicGrants,
            },
            currentRow.lease_generation,
          );
          const updated = yield* sql<{ readonly lease_generation: number }>`
            UPDATE phase2_parent_edges
            SET authority_json = ${encodeAuthorityJson(monotonicAuthority)},
                updated_at = ${nowIso}
            WHERE edge_id = ${prepared.edgeId}
              AND lease_generation = ${prepared.expectedLeaseGeneration}
              AND state IN ('ACTIVE', 'ADOPTED', 'RETRY_FENCED')
            RETURNING lease_generation
          `;
          if (updated.length === 0) {
            return yield* failApprovalCas({
              edgeId: prepared.edgeId,
              expectedLeaseGeneration: prepared.expectedLeaseGeneration,
              action: input.decision,
              parentThreadId: input.parentThreadId,
            });
          }
          return monotonicAuthority;
        }),
      );
    }

    return {
      requestId: input.requestId,
      state: prepared.state,
      effectiveAuthority: finalAuthority,
    };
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

    const invocationOption = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (Option.isSome(invocationOption)) {
      const invocation = invocationOption.value;
      if (invocation.client?.linked === true || invocation.client?.senderThread !== undefined) {
        return yield* new AuthorityDeniedError({
          action: "secrets_access",
          reason: "Linked callers cannot execute host secret MCP tools.",
          threadId: input.threadId,
        });
      }
      if (invocation.runtimeModeCeiling === "approval-required") {
        return yield* new AuthorityDeniedError({
          action: "secrets_access",
          reason: "Runtime mode ceiling approval-required prohibits secret MCP execution.",
          threadId: input.threadId,
        });
      }
    }

    const executorOption = Option.orElse(
      yield* Effect.serviceOption(SecretMcpExecutor),
      () => makeSecretMcpExecutor,
    );
    const guardOption = Option.orElse(yield* Effect.serviceOption(Guard.Guard), () => makeGuard);
    const secretRequestsOption = Option.orElse(
      yield* Effect.serviceOption(SecretRequests.SecretRequests),
      () => makeSecretRequests,
    );

    return yield* withOperationLock(
      input.operationId,
      Effect.gen(function* () {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const precheck = yield* withControlTransaction(
          Effect.gen(function* () {
            const edgeRow = yield* findParentEdgeForChild(input.threadId);
            if (edgeRow === undefined) {
              return yield* new AuthorityDeniedError({
                action: "execSecretMcp",
                reason: "No parent edge authorizes this thread for secret MCP execution.",
                threadId: input.threadId,
              });
            }
            const edgeState = decodeEdgeState(edgeRow.state);
            const resolvedAuthority = yield* resolveEffectiveEdgeAuthority(edgeRow);
            if (Option.isNone(edgeState) || Option.isNone(resolvedAuthority)) {
              return yield* new AuthorityDeniedError({
                action: "execSecretMcp",
                reason: "Parent edge authority could not be verified.",
                threadId: input.threadId,
              });
            }

            const authorityError = assertCanExerciseAuthority({
              action: "execSecretMcp",
              threadId: input.threadId,
              edgeState: edgeState.value,
              authority: resolvedAuthority.value,
            });
            if (authorityError !== undefined) {
              return yield* authorityError;
            }

            if (Option.isNone(executorOption)) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason:
                  "No host stdio secret MCP executor is configured; refusing synthetic secret execution.",
                threadId: input.threadId,
              });
            }
            if (Option.isNone(guardOption)) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason: "Guard service is unavailable; refusing secret MCP execution.",
                threadId: input.threadId,
              });
            }
            if (Option.isNone(secretRequestsOption)) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason:
                  "SecretRequests service is unavailable; refusing project-unbound secret MCP execution.",
                threadId: input.threadId,
              });
            }

            const threadRows = yield* sql<{
              readonly project_id: string;
              readonly runtime_mode: string;
              readonly interaction_mode: string;
              readonly archived_at: string | null;
              readonly deleted_at: string | null;
              readonly payload_json: string;
            }>`
              SELECT
                project_id,
                runtime_mode,
                interaction_mode,
                archived_at,
                deleted_at,
                payload_json
              FROM orchestration_v2_projection_threads
              WHERE thread_id = ${input.threadId}
              LIMIT 1
            `;
            const threadRow = threadRows[0];
            if (threadRow === undefined) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason: "Thread record is absent; refusing secret MCP execution.",
                threadId: input.threadId,
              });
            }
            if (threadRow.deleted_at !== null || threadRow.archived_at !== null) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason: "Deleted or archived thread cannot execute secret MCP tools.",
                threadId: input.threadId,
              });
            }
            if (
              typeof threadRow.project_id !== "string" ||
              threadRow.project_id.trim().length === 0
            ) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason:
                  "Thread record is missing a valid projectId; refusing secret MCP execution.",
                threadId: input.threadId,
              });
            }
            const projectId = ProjectId.make(threadRow.project_id.trim());

            if (!ALLOWED_SECRET_EXEC_RUNTIME_MODES.has(threadRow.runtime_mode)) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason: `Thread runtime mode ${threadRow.runtime_mode} prohibits secret MCP execution.`,
                threadId: input.threadId,
              });
            }
            if (threadRow.interaction_mode !== "default") {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason: `Thread interaction mode ${threadRow.interaction_mode} prohibits secret MCP execution.`,
                threadId: input.threadId,
              });
            }

            const decodedPayload = decodeUnknownJson(threadRow.payload_json);
            if (Option.isNone(decodedPayload) || !isPlainRecord(decodedPayload.value)) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason: "Thread record payload is malformed; refusing secret MCP execution.",
                threadId: input.threadId,
              });
            }
            const payload = decodedPayload.value;
            if (
              payload["projectId"] !== undefined &&
              payload["projectId"] !== threadRow.project_id
            ) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason: "Thread record projectId is inconsistent; refusing secret MCP execution.",
                threadId: input.threadId,
              });
            }
            if (
              payload["runtimeMode"] !== undefined &&
              payload["runtimeMode"] !== threadRow.runtime_mode
            ) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason: "Thread record runtimeMode is inconsistent; refusing secret MCP execution.",
                threadId: input.threadId,
              });
            }
            if (
              payload["interactionMode"] !== undefined &&
              payload["interactionMode"] !== threadRow.interaction_mode
            ) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason:
                  "Thread record interactionMode is inconsistent; refusing secret MCP execution.",
                threadId: input.threadId,
              });
            }
            if (payload["linkOrigin"] !== undefined && payload["linkOrigin"] !== null) {
              return yield* new AuthorityDeniedError({
                action: "secrets_access",
                reason: "Linked threads cannot execute host secret MCP tools.",
                threadId: input.threadId,
              });
            }

            let toolOverrides: ThreadToolOverrides | undefined;
            if ("toolOverrides" in payload && payload["toolOverrides"] !== undefined) {
              const rawOverrides = payload["toolOverrides"];
              if (
                !isPlainRecord(rawOverrides) ||
                Object.keys(rawOverrides).some((key) => !ALLOWED_TOOL_OVERRIDE_KEYS.has(key))
              ) {
                return yield* new AuthorityDeniedError({
                  action: "secrets_access",
                  reason: "Thread toolOverrides are malformed; refusing secret MCP execution.",
                  threadId: input.threadId,
                });
              }
              const decodedOverrides = decodeThreadToolOverrides(rawOverrides);
              if (Option.isNone(decodedOverrides)) {
                return yield* new AuthorityDeniedError({
                  action: "secrets_access",
                  reason: "Thread toolOverrides are malformed; refusing secret MCP execution.",
                  threadId: input.threadId,
                });
              }
              toolOverrides = decodedOverrides.value;
            }

            const requestDigest = computeExecSecretMcpRequestDigest({
              operationId: input.operationId,
              threadId: input.threadId,
              projectId,
              serverName: input.serverName,
              toolName: input.toolName,
              effectClass: input.effectClass,
              secretRefs: input.secretRefs,
            });
            const existingRow = yield* findReceiptByOperationId(input.operationId);

            return {
              leaseGeneration: LeaseGeneration.make(edgeRow.lease_generation),
              existingRow,
              requestDigest,
              executor: executorOption.value,
              guard: guardOption.value,
              secretRequests: secretRequestsOption.value,
              projectId,
              toolOverrides,
            };
          }),
        );

        let verifiedExistingReceipt: OperationReceipt | undefined;
        if (precheck.existingRow !== undefined) {
          const verified = verifyExecSecretMcpReceiptRow(precheck.existingRow, {
            operationId: input.operationId,
            threadId: input.threadId,
            effectClass: input.effectClass,
            expectedRequestDigest: precheck.requestDigest,
          });
          if (!verified.ok) {
            return yield* verified.error;
          }
          verifiedExistingReceipt = verified.receipt;
        }

        if (precheck.executor.validateTarget !== undefined) {
          yield* precheck.executor
            .validateTarget({
              threadId: input.threadId,
              projectId: precheck.projectId,
              ...(precheck.toolOverrides === undefined
                ? {}
                : { toolOverrides: precheck.toolOverrides }),
              serverName: input.serverName,
              toolName: input.toolName,
              secretRefs: input.secretRefs,
            })
            .pipe(
              Effect.mapError((error) =>
                containsSensitiveMaterial(error.reason, input.secretRefs, new Map()) ||
                containsSensitiveMaterial(error.action, input.secretRefs, new Map())
                  ? new AuthorityDeniedError({
                      action: "secrets_access",
                      reason: "Host stdio secret MCP target validation failed.",
                      threadId: input.threadId,
                    })
                  : error,
              ),
            );
        }

        const target = {
          threadId: input.threadId,
          server: input.serverName,
          tool: input.toolName,
          args: {},
        };
        const checkReceipt =
          verifiedExistingReceipt === undefined
            ? precheck.guard.checkMcpForReceipt
            : precheck.guard.checkMcpReceiptReplay;
        const guardCheckEffect =
          checkReceipt === undefined
            ? precheck.guard.checkMcp(target)
            : checkReceipt({ ...target, receiptKey: precheck.requestDigest });

        const guardDecision = yield* guardCheckEffect.pipe(
          Effect.catchDefect(() =>
            Effect.succeed({
              verdict: "deny" as const,
              ruleId: "guard-error",
              reason: "Guard check failed unexpectedly.",
            }),
          ),
        );
        if (guardDecision.verdict !== "allow") {
          const rawReason =
            "reason" in guardDecision &&
            typeof guardDecision.reason === "string" &&
            guardDecision.reason.trim().length > 0
              ? guardDecision.reason.trim()
              : "Guard denied target MCP tool execution.";
          const safeReason = containsSensitiveMaterial(rawReason, input.secretRefs, new Map())
            ? "Guard denied target MCP tool execution."
            : rawReason;
          return yield* new AuthorityDeniedError({
            action: "secrets_access",
            reason: safeReason,
            threadId: input.threadId,
          });
        }

        if (verifiedExistingReceipt !== undefined) {
          return {
            operationId: input.operationId,
            receipt: verifiedExistingReceipt,
          };
        }

        const uniqueSecretRefs = Array.from(new Set(input.secretRefs));
        let resolvedSecrets: Map<SecretRef, string>;
        if (precheck.secretRequests.consumeMany !== undefined) {
          const consumedMap = yield* precheck.secretRequests
            .consumeMany({ refs: uniqueSecretRefs, projectId: precheck.projectId })
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Failed to atomically consume project-bound secretRefs", {
                  threadId: input.threadId,
                  reason: cause.reason,
                }),
              ),
              Effect.mapError(
                () =>
                  new AuthorityDeniedError({
                    action: "secrets_access",
                    reason: "Requested secret reference could not be resolved; refusing execution.",
                    threadId: input.threadId,
                  }),
              ),
            );
          resolvedSecrets = new Map(consumedMap);
        } else if (uniqueSecretRefs.length === 1) {
          const singleRef = uniqueSecretRefs[0]!;
          const consumed = yield* precheck.secretRequests
            .consume({ ref: singleRef, projectId: precheck.projectId })
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Failed to consume project-bound secretRef", {
                  threadId: input.threadId,
                  reason: cause.reason,
                }),
              ),
              Effect.mapError(
                () =>
                  new AuthorityDeniedError({
                    action: "secrets_access",
                    reason: "Requested secret reference could not be resolved; refusing execution.",
                    threadId: input.threadId,
                  }),
              ),
            );
          resolvedSecrets = new Map([[singleRef, consumed]]);
        } else {
          return yield* new AuthorityDeniedError({
            action: "secrets_access",
            reason:
              "Atomic multi-secret consumption is unavailable; only a single project-bound secret reference is allowed.",
            threadId: input.threadId,
          });
        }

        if (
          uniqueSecretRefs.some((ref) => {
            const value = resolvedSecrets.get(ref);
            return typeof value !== "string" || value.length === 0;
          })
        ) {
          return yield* new AuthorityDeniedError({
            action: "secrets_access",
            reason: "Requested secret reference could not be resolved; refusing execution.",
            threadId: input.threadId,
          });
        }

        const execution = yield* precheck.executor
          .execute({
            threadId: input.threadId,
            projectId: precheck.projectId,
            ...(precheck.toolOverrides === undefined
              ? {}
              : { toolOverrides: precheck.toolOverrides }),
            serverName: input.serverName,
            toolName: input.toolName,
            operationId: input.operationId,
            effectClass: input.effectClass,
            secretRefs: input.secretRefs,
            resolvedSecrets,
          })
          .pipe(
            Effect.mapError((error) =>
              containsSensitiveMaterial(error.reason, input.secretRefs, resolvedSecrets) ||
              containsSensitiveMaterial(error.action, input.secretRefs, resolvedSecrets)
                ? new AuthorityDeniedError({
                    action: "secrets_access",
                    reason: "Host stdio secret MCP execution failed.",
                    threadId: input.threadId,
                  })
                : error,
            ),
          );

        const outcomeDigest = sha256HexSync(execution.output);
        const defaultProvenance = `mcp-exec:${input.serverName}:${input.toolName}:refs=${input.secretRefs.length}`;
        const candidateProvenance =
          execution.provenance !== undefined && execution.provenance.trim().length > 0
            ? execution.provenance.trim()
            : defaultProvenance;
        const safeProvenance = containsSensitiveMaterial(
          candidateProvenance,
          input.secretRefs,
          resolvedSecrets,
        )
          ? defaultProvenance
          : candidateProvenance;

        const candidateReceipt: OperationReceipt = {
          operationId: input.operationId,
          threadId: input.threadId,
          leaseGeneration: precheck.leaseGeneration,
          effectClass: input.effectClass,
          outcomeHash: TrimmedNonEmptyString.make(`sha256:${outcomeDigest}`),
          receiptProvenance: TrimmedNonEmptyString.make(safeProvenance),
          committedAt: nowIso,
        };

        const recorded = yield* withControlTransaction(
          insertOrLoadReceipt(candidateReceipt, {
            execSecretMcpRequestDigest: precheck.requestDigest,
          }),
        );
        return {
          operationId: input.operationId,
          receipt: recorded.receipt,
        };
      }),
    );
  });

  return TaskControlService.of({
    registerParentEdge,
    recordReceipt,
    reconcileEdge,
    listReviewEdges,
    advanceLease,
    respondApproval,
    execSecretMcp,
  });
});

export const layer = Layer.effect(TaskControlService, make);
