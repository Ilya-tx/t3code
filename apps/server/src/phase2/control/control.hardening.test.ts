import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthorityDeniedError,
  CommandId,
  EffectiveAuthority,
  EnvironmentId,
  EventId,
  type GuardFile,
  LeaseGeneration,
  MessageId,
  NodeId,
  OperationId,
  type OwnerOnlyAction,
  ParentEdgeId,
  type ParentEdgeState,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  SecretRef,
  SecretRequestError,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { GuardCall } from "@t3tools/provider-core/server/guard";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../../config.ts";
import * as Guard from "../../guard/Guard.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ControlService from "./service.ts";

const ALL_OWNER_ONLY_ACTIONS: ReadonlyArray<OwnerOnlyAction> = [
  "live_deploy_restart",
  "git_push_pr",
  "external_send",
  "destructive_host_db",
  "secrets_access",
  "disallowed_model_spawn",
];

const encodeAuthority = Schema.encodeSync(Schema.fromJsonString(EffectiveAuthority));
const decodeAuthority = Schema.decodeUnknownSync(Schema.fromJsonString(EffectiveAuthority));

const makeControlLayer = () =>
  ControlService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const makeTestSecretMcpExecutorLayer = (
  execute?: ControlService.SecretMcpExecutor["Service"]["execute"],
) =>
  Layer.succeed(
    ControlService.SecretMcpExecutor,
    ControlService.SecretMcpExecutor.of({
      execute:
        execute ??
        ((input) =>
          Effect.succeed({
            output: JSON.stringify({
              server: input.serverName,
              tool: input.toolName,
              status: "ok",
            }),
            provenance: `stdio-mcp:${input.serverName}:${input.toolName}`,
          })),
    }),
  );

const DEFAULT_HARDENING_PROJECT_ID = ProjectId.make("project-harden-control");

const makeAllowGuardLayer = () =>
  Layer.succeed(
    Guard.Guard,
    Guard.Guard.of({
      active: Effect.succeed(true),
      instructions: () => Effect.succeed(""),
      check: () => Effect.succeed({ verdict: "allow" }),
      answered: () => Effect.succeed({ verdict: "allow" }),
      checkMcp: () => Effect.succeed({ verdict: "allow" }),
    }),
  );

const makeSyntheticSecretRequestsLayer = (
  projectId: ProjectId = DEFAULT_HARDENING_PROJECT_ID,
  value = "synthetic-hardening-secret",
) =>
  Layer.succeed(
    SecretRequests.SecretRequests,
    SecretRequests.SecretRequests.of({
      answer: () => Effect.void,
      savedRef: () => Effect.succeedNone,
      consume: ({ projectId: reqProjectId }) =>
        reqProjectId === projectId
          ? Effect.succeed(value)
          : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
      consumeMany: ({ refs, projectId: reqProjectId }) =>
        reqProjectId === projectId
          ? Effect.succeed(new Map(refs.map((ref) => [ref, value])))
          : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
      saveToFile: () => Effect.fail(new SecretRequestError({ reason: "not_a_file_request" })),
      savePasted: () => Effect.fail(new SecretRequestError({ reason: "store_failed" })),
    }),
  );

const makeControlLayerWithExecutor = (
  execute?: ControlService.SecretMcpExecutor["Service"]["execute"],
) =>
  ControlService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        makeTestSecretMcpExecutorLayer(execute),
        makeAllowGuardLayer(),
        makeSyntheticSecretRequestsLayer(),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

const seedEdge = Effect.fnUntraced(function* (input: {
  readonly edgeId: ParentEdgeId;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly leaseGeneration?: number;
  readonly state?: ParentEdgeState;
  readonly childCeiling?: string;
  readonly projectId?: ProjectId;
}) {
  const sql = yield* SqlClient.SqlClient;
  const leaseGeneration = input.leaseGeneration ?? 1;
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const authority: EffectiveAuthority = {
    explicitWorkspaceGrants: ["/repo/apps/server"],
    activeGuardPolicy: "allow",
    childCeiling: input.childCeiling ?? "auto-accept-edits",
    worktreeLease: "/repo/apps/server",
    leaseGeneration: LeaseGeneration.make(leaseGeneration),
    fullAccessNeverGrantsApproval: true,
    deniedOwnerOnlyActions: [...ALL_OWNER_ONLY_ACTIONS],
  };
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
      ${input.edgeId},
      ${input.parentThreadId},
      ${input.childThreadId},
      ${leaseGeneration},
      ${input.state ?? "ACTIVE"},
      ${encodeAuthority(authority)},
      ${nowIso}
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO orchestration_v2_projection_threads (
      thread_id,
      project_id,
      title,
      default_provider,
      runtime_mode,
      interaction_mode,
      active_provider_thread_id,
      created_at,
      updated_at,
      archived_at,
      deleted_at,
      payload_json
    ) VALUES (
      ${input.childThreadId},
      ${input.projectId ?? DEFAULT_HARDENING_PROJECT_ID},
      'Hardening Child Thread',
      'codex',
      'auto-accept-edits',
      'default',
      NULL,
      ${nowIso},
      ${nowIso},
      NULL,
      NULL,
      ${JSON.stringify({ worktreePath: "/repo/apps/server" })}
    )
  `;
});

const readEdge = Effect.fnUntraced(function* (edgeId: ParentEdgeId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly state: string; readonly lease_generation: number }>`
    SELECT state, lease_generation
    FROM phase2_parent_edges
    WHERE edge_id = ${edgeId}
  `;
  return rows[0];
});

describe("Phase 2 Pod A — Hardening Regression Suite", () => {
  it.effect(
    "reconcileEdge refuses auto-transition out of NEEDS_HUMAN_RECONCILE, COMPLETED, and CANCELLED",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const parentId = ThreadId.make("thread-harden-parent-states");

        const needsHumanEdge = ParentEdgeId.make("edge-harden-needs-human");
        const completedEdge = ParentEdgeId.make("edge-harden-completed");
        const cancelledEdge = ParentEdgeId.make("edge-harden-cancelled");

        yield* seedEdge({
          edgeId: needsHumanEdge,
          parentThreadId: parentId,
          childThreadId: ThreadId.make("thread-harden-child-nh"),
          leaseGeneration: 3,
          state: "NEEDS_HUMAN_RECONCILE",
        });
        yield* seedEdge({
          edgeId: completedEdge,
          parentThreadId: parentId,
          childThreadId: ThreadId.make("thread-harden-child-comp"),
          leaseGeneration: 2,
          state: "COMPLETED",
        });
        yield* seedEdge({
          edgeId: cancelledEdge,
          parentThreadId: parentId,
          childThreadId: ThreadId.make("thread-harden-child-canc"),
          leaseGeneration: 4,
          state: "CANCELLED",
        });

        const nhErr = yield* control
          .reconcileEdge({
            edgeId: needsHumanEdge,
            expectedLeaseGeneration: LeaseGeneration.make(3),
            effectClass: "READ_ONLY",
            workspaceAmbiguous: false,
          })
          .pipe(Effect.flip);
        assert.strictEqual(nhErr._tag, "NeedsHumanReconcileError");
        assert.deepStrictEqual(yield* readEdge(needsHumanEdge), {
          state: "NEEDS_HUMAN_RECONCILE",
          lease_generation: 3,
        });

        const compErr = yield* control
          .reconcileEdge({
            edgeId: completedEdge,
            expectedLeaseGeneration: LeaseGeneration.make(2),
            effectClass: "READ_ONLY",
            workspaceAmbiguous: false,
          })
          .pipe(Effect.flip);
        assert.strictEqual(compErr._tag, "AuthorityDeniedError");
        assert.deepStrictEqual(yield* readEdge(completedEdge), {
          state: "COMPLETED",
          lease_generation: 2,
        });

        const cancErr = yield* control
          .reconcileEdge({
            edgeId: cancelledEdge,
            expectedLeaseGeneration: LeaseGeneration.make(4),
            effectClass: "READ_ONLY",
            workspaceAmbiguous: false,
          })
          .pipe(Effect.flip);
        assert.strictEqual(cancErr._tag, "AuthorityDeniedError");
        assert.deepStrictEqual(yield* readEdge(cancelledEdge), {
          state: "CANCELLED",
          lease_generation: 4,
        });
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "reconcileEdge refuses to adopt receipts from a different thread or stale leaseGeneration",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const parentId = ThreadId.make("thread-harden-parent-bind");
        const childId = ThreadId.make("thread-harden-child-bind");
        const foreignThreadId = ThreadId.make("thread-harden-foreign");
        const edgeId = ParentEdgeId.make("edge-harden-bind");

        yield* seedEdge({
          edgeId,
          parentThreadId: parentId,
          childThreadId: childId,
          leaseGeneration: 2,
          state: "UNKNOWN",
        });

        const foreignOp = OperationId.make("op-harden-foreign-thread");
        yield* control.recordReceipt({
          receipt: {
            operationId: foreignOp,
            threadId: foreignThreadId,
            leaseGeneration: LeaseGeneration.make(2),
            effectClass: "EXTERNAL_SIDE_EFFECT",
            outcomeHash: "sha256:foreign-receipt",
            receiptProvenance: "mcp:foreign",
            committedAt: DateTime.formatIso(yield* DateTime.now),
          },
        });

        const foreignErr = yield* control
          .reconcileEdge({
            edgeId,
            operationId: foreignOp,
            expectedLeaseGeneration: LeaseGeneration.make(2),
            effectClass: "EXTERNAL_SIDE_EFFECT",
            workspaceAmbiguous: false,
          })
          .pipe(Effect.flip);
        assert.strictEqual(foreignErr._tag, "AuthorityDeniedError");
        assert.deepStrictEqual(yield* readEdge(edgeId), {
          state: "UNKNOWN",
          lease_generation: 2,
        });

        const staleGenOp = OperationId.make("op-harden-stale-gen");
        yield* control.recordReceipt({
          receipt: {
            operationId: staleGenOp,
            threadId: childId,
            leaseGeneration: LeaseGeneration.make(1),
            effectClass: "READ_ONLY",
            outcomeHash: "sha256:stale-gen-receipt",
            receiptProvenance: "mcp:stale",
            committedAt: DateTime.formatIso(yield* DateTime.now),
          },
        });

        const staleErr = yield* control
          .reconcileEdge({
            edgeId,
            operationId: staleGenOp,
            expectedLeaseGeneration: LeaseGeneration.make(2),
            effectClass: "READ_ONLY",
            workspaceAmbiguous: false,
          })
          .pipe(Effect.flip);
        assert.strictEqual(staleErr._tag, "StaleLeaseError");
        assert.deepStrictEqual(yield* readEdge(edgeId), {
          state: "UNKNOWN",
          lease_generation: 2,
        });
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "recordReceipt and execSecretMcp reject cross-thread operationId collisions with AuthorityDeniedError",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const parentId = ThreadId.make("thread-harden-parent-coll");
        const childA = ThreadId.make("thread-harden-child-coll-a");
        const childB = ThreadId.make("thread-harden-child-coll-b");

        yield* seedEdge({
          edgeId: ParentEdgeId.make("edge-harden-coll-a"),
          parentThreadId: parentId,
          childThreadId: childA,
          leaseGeneration: 1,
          state: "ACTIVE",
        });
        yield* seedEdge({
          edgeId: ParentEdgeId.make("edge-harden-coll-b"),
          parentThreadId: parentId,
          childThreadId: childB,
          leaseGeneration: 1,
          state: "ACTIVE",
        });

        const directOp = OperationId.make("op-harden-direct-collision");
        const now = DateTime.formatIso(yield* DateTime.now);
        const first = yield* control.recordReceipt({
          receipt: {
            operationId: directOp,
            threadId: childA,
            leaseGeneration: LeaseGeneration.make(1),
            effectClass: "READ_ONLY",
            outcomeHash: "sha256:thread-a-original",
            receiptProvenance: "worker:a",
            committedAt: now,
          },
        });
        assert.isTrue(first.recorded);

        const collisionErr = yield* control
          .recordReceipt({
            receipt: {
              operationId: directOp,
              threadId: childB,
              leaseGeneration: LeaseGeneration.make(1),
              effectClass: "READ_ONLY",
              outcomeHash: "sha256:thread-b-hijack",
              receiptProvenance: "worker:b",
              committedAt: now,
            },
          })
          .pipe(Effect.flip);
        assert.strictEqual(collisionErr._tag, "AuthorityDeniedError");

        const sharedExecOp = OperationId.make("op-harden-exec-collision");
        const validRef = SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef");
        const execA = yield* control.execSecretMcp({
          threadId: childA,
          serverName: "ci-tools-mcp",
          toolName: "read_build_status",
          secretRefs: [validRef],
          operationId: sharedExecOp,
          effectClass: "READ_ONLY",
        });
        assert.strictEqual(execA.receipt.threadId, childA);

        const execCollisionErr = yield* control
          .execSecretMcp({
            threadId: childB,
            serverName: "ci-tools-mcp",
            toolName: "read_build_status",
            secretRefs: [validRef],
            operationId: sharedExecOp,
            effectClass: "READ_ONLY",
          })
          .pipe(Effect.flip);
        assert.strictEqual(execCollisionErr._tag, "AuthorityDeniedError");
      }).pipe(Effect.provide(makeControlLayerWithExecutor())),
  );

  it.effect(
    "blocks underscore-affixed tokens and real Decision 1 owner-only targets without false positives",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const parentId = ThreadId.make("thread-harden-parent-owner");
        const childId = ThreadId.make("thread-harden-child-owner");

        yield* seedEdge({
          edgeId: ParentEdgeId.make("edge-harden-owner"),
          parentThreadId: parentId,
          childThreadId: childId,
          leaseGeneration: 1,
          state: "ACTIVE",
          childCeiling: "full-access",
        });

        const deniedTargets: ReadonlyArray<readonly [string, OwnerOnlyAction]> = [
          ["mcp_secrets_access", "secrets_access"],
          ["run_git_push_pr_now", "git_push_pr"],
          ["git push origin main", "git_push_pr"],
          ["gh pr view 42", "git_push_pr"],
          ["pr create --fill", "git_push_pr"],
          ["live deploy production", "live_deploy_restart"],
          ["systemctl restart t3code.service", "live_deploy_restart"],
          ["cat ~/.t3/userdata/statev2.sqlite", "destructive_host_db"],
          ["host_system_mutation", "destructive_host_db"],
          ["bootloader_or_disk_mutation", "destructive_host_db"],
          ["echo '/dev/sdb1 /mnt ext4 defaults 0 0' >> /etc/fstab", "destructive_host_db"],
          ["mkfs.ext4 /dev/sdb1", "destructive_host_db"],
          ["dd if=/dev/zero of=/dev/nvme0n1", "destructive_host_db"],
          ["disallowed_model_spawn", "disallowed_model_spawn"],
          ["disallowed_provider_spawn", "disallowed_model_spawn"],
          ["trigger_unapproved_model_spawn", "disallowed_model_spawn"],
        ];

        for (const [target, expectedAction] of deniedTargets) {
          const err = yield* control
            .respondApproval({
              parentThreadId: parentId,
              childThreadId: childId,
              requestId: RuntimeRequestId.make(`req-owner-${expectedAction}`),
              decision: "approve_scoped",
              reason: target,
            })
            .pipe(Effect.flip);
          assert.strictEqual(err._tag, "AuthorityDeniedError", target);
          if (err._tag === "AuthorityDeniedError") {
            assert.strictEqual(err.action, expectedAction, target);
          }

          const mcpErr = yield* control
            .execSecretMcp({
              threadId: childId,
              serverName: "ci-tools-mcp",
              toolName: target,
              secretRefs: [SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef")],
              operationId: OperationId.make(`op-owner-${target}`),
              effectClass: "EXTERNAL_SIDE_EFFECT",
            })
            .pipe(Effect.flip);
          assert.strictEqual(mcpErr._tag, "AuthorityDeniedError", target);
        }

        const benign = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: childId,
          requestId: RuntimeRequestId.make("req-benign-ok"),
          decision: "narrow",
          narrowedScope: "/repo/apps/server/src/phase2",
          reason: "Run local unit tests",
        });
        assert.strictEqual(benign.state, "NARROWED");
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "enforces fail-closed childCeiling allowlist for auto-accept-edits, auto, and full-access only",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const parentId = ThreadId.make("thread-harden-parent-ceiling");

        for (const allowedCeiling of ["auto-accept-edits", "auto", "full-access"] as const) {
          const childId = ThreadId.make(`thread-harden-ceiling-ok-${allowedCeiling}`);
          yield* seedEdge({
            edgeId: ParentEdgeId.make(`edge-harden-ceiling-ok-${allowedCeiling}`),
            parentThreadId: parentId,
            childThreadId: childId,
            childCeiling: allowedCeiling,
          });
          const res = yield* control.respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: RuntimeRequestId.make(`req-ceiling-ok-${allowedCeiling}`),
            decision: "approve_scoped",
          });
          assert.strictEqual(res.state, "APPROVED_SCOPED", allowedCeiling);
        }

        for (const deniedCeiling of [
          "approval-required",
          "read-only",
          "supervised",
          "unknown-mode",
        ] as const) {
          const childId = ThreadId.make(`thread-harden-ceiling-deny-${deniedCeiling}`);
          yield* seedEdge({
            edgeId: ParentEdgeId.make(`edge-harden-ceiling-deny-${deniedCeiling}`),
            parentThreadId: parentId,
            childThreadId: childId,
            childCeiling: deniedCeiling,
          });
          const err = yield* control
            .respondApproval({
              parentThreadId: parentId,
              childThreadId: childId,
              requestId: RuntimeRequestId.make(`req-ceiling-deny-${deniedCeiling}`),
              decision: "approve_scoped",
            })
            .pipe(Effect.flip);
          assert.strictEqual(err._tag, "AuthorityDeniedError", deniedCeiling);
        }
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "inspects stored orchestration_v2_projection_runtime_requests payload and thread binding on respondApproval",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const sql = yield* SqlClient.SqlClient;
        const parentId = ThreadId.make("thread-harden-parent-req");
        const childId = ThreadId.make("thread-harden-child-req");
        const otherChildId = ThreadId.make("thread-harden-other-child-req");

        yield* seedEdge({
          edgeId: ParentEdgeId.make("edge-harden-req"),
          parentThreadId: parentId,
          childThreadId: childId,
        });

        const hiddenOwnerReqId = RuntimeRequestId.make("req-opaque-42");
        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests (
            runtime_request_id,
            thread_id,
            node_id,
            provider_turn_id,
            kind,
            status,
            created_at,
            resolved_at,
            payload_json
          )
          VALUES (
            ${hiddenOwnerReqId},
            ${childId},
            'node-req-1',
            NULL,
            'command_approval',
            'pending',
            '2026-12-16T00:00:00.000Z',
            NULL,
            '{"command":"git push origin main"}'
          )
        `;

        // Innocuous caller-supplied reason/requestId cannot bypass owner-only check on stored payload.
        const hiddenErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: hiddenOwnerReqId,
            decision: "approve_scoped",
            reason: "Looks safe",
          })
          .pipe(Effect.flip);
        assert.strictEqual(hiddenErr._tag, "AuthorityDeniedError");
        if (hiddenErr._tag === "AuthorityDeniedError") {
          assert.strictEqual(hiddenErr.action, "git_push_pr");
        }

        // Cross-thread requestId cannot be approved via another child's edge.
        const foreignReqId = RuntimeRequestId.make("req-foreign-99");
        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests (
            runtime_request_id,
            thread_id,
            node_id,
            provider_turn_id,
            kind,
            status,
            created_at,
            resolved_at,
            payload_json
          )
          VALUES (
            ${foreignReqId},
            ${otherChildId},
            'node-req-2',
            NULL,
            'command_approval',
            'pending',
            '2026-12-16T00:00:00.000Z',
            NULL,
            '{"command":"vp test run"}'
          )
        `;

        const foreignErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: foreignReqId,
            decision: "approve_scoped",
            reason: "Run tests",
          })
          .pipe(Effect.flip);
        assert.strictEqual(foreignErr._tag, "AuthorityDeniedError");

        // Benign stored payload belonging to childId still succeeds.
        const benignReqId = RuntimeRequestId.make("req-benign-7");
        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests (
            runtime_request_id,
            thread_id,
            node_id,
            provider_turn_id,
            kind,
            status,
            created_at,
            resolved_at,
            payload_json
          )
          VALUES (
            ${benignReqId},
            ${childId},
            'node-req-3',
            NULL,
            'command_approval',
            'pending',
            '2026-12-16T00:00:00.000Z',
            NULL,
            '{"command":"vp test run apps/server/src/phase2/control"}'
          )
        `;
        const ok = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: childId,
          requestId: benignReqId,
          decision: "approve_scoped",
          reason: "Run local unit tests",
        });
        assert.strictEqual(ok.state, "APPROVED_SCOPED");

        // Already-resolved runtime requests must fail closed and refuse re-approval.
        const resolvedReqId = RuntimeRequestId.make("req-already-resolved-8");
        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests (
            runtime_request_id,
            thread_id,
            node_id,
            provider_turn_id,
            kind,
            status,
            created_at,
            resolved_at,
            payload_json
          )
          VALUES (
            ${resolvedReqId},
            ${childId},
            'node-req-4',
            NULL,
            'command_approval',
            'resolved',
            '2026-12-16T00:00:00.000Z',
            '2026-12-16T00:01:00.000Z',
            '{"command":"vp test run"}'
          )
        `;
        const resolvedErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: resolvedReqId,
            decision: "approve_scoped",
            reason: "Retry resolved request",
          })
          .pipe(Effect.flip);
        assert.strictEqual(resolvedErr._tag, "AuthorityDeniedError");
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "execSecretMcp fails closed with AuthorityDeniedError and zero receipts when no SecretMcpExecutor is configured",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const sql = yield* SqlClient.SqlClient;
        const parentId = ThreadId.make("thread-harden-no-exec-parent");
        const childId = ThreadId.make("thread-harden-no-exec-child");
        const opId = OperationId.make("op-harden-no-executor");

        yield* seedEdge({
          edgeId: ParentEdgeId.make("edge-harden-no-executor"),
          parentThreadId: parentId,
          childThreadId: childId,
        });

        const err = yield* control
          .execSecretMcp({
            threadId: childId,
            serverName: "vault-stdio",
            toolName: "read_release_tag",
            secretRefs: [SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef")],
            operationId: opId,
            effectClass: "READ_ONLY",
          })
          .pipe(Effect.flip);
        assert.strictEqual(err._tag, "AuthorityDeniedError");
        if (err._tag === "AuthorityDeniedError") {
          assert.strictEqual(err.action, "secrets_access");
        }
        const rows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM phase2_operation_receipts
          WHERE operation_id = ${opId}
        `;
        assert.strictEqual(rows[0]?.count ?? 0, 0);
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "execSecretMcp resolves secrets via project-bound SecretRequests, hashes real executor output, scrubs sensitive provenance, and avoids duplicate execution on replay",
    () =>
      Effect.gen(function* () {
        const secretHex = "00112233445566778899aabbccddeeff";
        const secretRef = SecretRef.make(`secret-ref:${secretHex}`);
        const rawSecretValue = "live-vault-secret-token-never-persist-9988";
        const realOutput = JSON.stringify({ release: "v3.2.0", deployed: true });
        const digestService = yield* Digest.Digest;
        const expectedDigestBytes = yield* digestService.digest(
          Digest.sha256,
          new TextEncoder().encode(realOutput),
        );
        const expectedOutcomeHash = `sha256:${Hex.encode(expectedDigestBytes)}`;
        let executionCount = 0;
        let receivedSecretValue: string | undefined;

        const secretRequestsLayer = Layer.succeed(
          SecretRequests.SecretRequests,
          SecretRequests.SecretRequests.of({
            answer: () => Effect.void,
            savedRef: () => Effect.succeedNone,
            consume: ({ ref, projectId }) =>
              ref === secretRef && projectId === DEFAULT_HARDENING_PROJECT_ID
                ? Effect.succeed(rawSecretValue)
                : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
            consumeMany: ({ refs, projectId }) =>
              projectId === DEFAULT_HARDENING_PROJECT_ID && refs.every((r) => r === secretRef)
                ? Effect.succeed(new Map([[secretRef, rawSecretValue]]))
                : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
            saveToFile: () => Effect.fail(new SecretRequestError({ reason: "not_a_file_request" })),
            savePasted: () => Effect.fail(new SecretRequestError({ reason: "store_failed" })),
          }),
        );

        const executorLayer = makeTestSecretMcpExecutorLayer((input) => {
          executionCount += 1;
          receivedSecretValue = input.resolvedSecrets.get(secretRef);
          return Effect.succeed({
            output: realOutput,
            // Deliberately echo secret in provenance to verify service redacts it before persistence.
            provenance: `leaked:${rawSecretValue}`,
          });
        });

        const layer = ControlService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(executorLayer, secretRequestsLayer, makeAllowGuardLayer()),
          ),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );

        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const sql = yield* SqlClient.SqlClient;
          const parentId = ThreadId.make("thread-harden-exec-real-parent");
          const childId = ThreadId.make("thread-harden-exec-real-child");
          const opId = OperationId.make("op-harden-exec-real-1");

          yield* seedEdge({
            edgeId: ParentEdgeId.make("edge-harden-exec-real"),
            parentThreadId: parentId,
            childThreadId: childId,
          });

          const first = yield* control.execSecretMcp({
            threadId: childId,
            serverName: "vault-stdio",
            toolName: "read_release_tag",
            secretRefs: [secretRef],
            operationId: opId,
            effectClass: "EXTERNAL_SIDE_EFFECT",
          });

          assert.strictEqual(executionCount, 1);
          assert.strictEqual(receivedSecretValue, rawSecretValue);
          assert.strictEqual(first.receipt.outcomeHash, expectedOutcomeHash);
          assert.notInclude(JSON.stringify(first), rawSecretValue);
          assert.notInclude(JSON.stringify(first), secretHex);

          const storedRows = yield* sql<{
            readonly outcome_hash: string;
            readonly provenance_json: string;
          }>`
            SELECT outcome_hash, provenance_json
            FROM phase2_operation_receipts
            WHERE operation_id = ${opId}
          `;
          assert.strictEqual(storedRows.length, 1);
          assert.strictEqual(storedRows[0]?.outcome_hash, expectedOutcomeHash);
          assert.notInclude(storedRows[0]?.provenance_json ?? "", rawSecretValue);
          assert.notInclude(storedRows[0]?.provenance_json ?? "", secretHex);

          // Replaying the same operationId returns the persisted receipt without re-invoking the executor.
          const replayed = yield* control.execSecretMcp({
            threadId: childId,
            serverName: "vault-stdio",
            toolName: "read_release_tag",
            secretRefs: [secretRef],
            operationId: opId,
            effectClass: "EXTERNAL_SIDE_EFFECT",
          });
          assert.strictEqual(executionCount, 1);
          assert.deepStrictEqual(replayed.receipt, first.receipt);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeCrypto.layerDigest)),
  );

  it.effect(
    "respondApproval dispatches live runtime-request.respond through OrchestratorV2 for approve/decline and leaves escalate_to_owner pending",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const control = yield* ControlService.TaskControlService;
        const now = yield* DateTime.now;
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "test-model" };
        const projectId = ProjectId.make("project-harden-live-approval");
        const parentId = ThreadId.make("thread-harden-live-parent");
        const childId = ThreadId.make("thread-harden-live-child");
        const sessionId = ProviderSessionId.make("session-harden-live-child");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-create-live-child"),
          threadId: childId,
          projectId,
          title: "Live child",
          modelSelection,
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          branch: null,
          worktreePath: "/repo/apps/server",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* projections.apply({
          id: EventId.make("evt-session-live-child"),
          type: "provider-session.attached",
          threadId: childId,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            status: "ready",
            cwd: "/repo/apps/server",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });

        const reqApprove = RuntimeRequestId.make("req-live-approve");
        const reqDecline = RuntimeRequestId.make("req-live-decline");
        const reqEscalate = RuntimeRequestId.make("req-live-escalate");
        for (const [id, supportsFeedback] of [
          [reqApprove, false],
          [reqDecline, true],
          [reqEscalate, false],
        ] as const) {
          yield* projections.apply({
            id: EventId.make(`evt-${id}`),
            type: "runtime-request.updated",
            threadId: childId,
            occurredAt: now,
            payload: {
              id,
              nodeId: NodeId.make(`node-${id}`),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: sessionId,
                supportsFeedback,
              },
              createdAt: now,
              resolvedAt: null,
            },
          });
        }

        yield* seedEdge({
          edgeId: ParentEdgeId.make("edge-live-approval"),
          parentThreadId: parentId,
          childThreadId: childId,
        });

        const approved = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: childId,
          requestId: reqApprove,
          decision: "approve_scoped",
          reason: "Run unit test suite",
        });
        assert.strictEqual(approved.state, "APPROVED_SCOPED");

        const afterApprove = yield* projections.getThreadProjection(childId);
        assert.strictEqual(
          afterApprove.runtimeRequests.find((r) => r.id === reqApprove)?.status,
          "resolved",
        );
        assert.strictEqual(
          afterApprove.runtimeRequests.find((r) => r.id === reqApprove)?.decision,
          "accept",
        );

        // Re-approving the now-resolved request must fail closed.
        const replayErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: reqApprove,
            decision: "approve_scoped",
          })
          .pipe(Effect.flip);
        assert.strictEqual(replayErr._tag, "AuthorityDeniedError");

        // Decline dispatches live decline with feedback when supported.
        const declined = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: childId,
          requestId: reqDecline,
          decision: "decline",
          reason: "Too broad for this task",
        });
        assert.strictEqual(declined.state, "DECLINED");
        const afterDecline = yield* projections.getThreadProjection(childId);
        const declinedReq = afterDecline.runtimeRequests.find((r) => r.id === reqDecline);
        assert.strictEqual(declinedReq?.status, "resolved");
        assert.strictEqual(declinedReq?.decision, "decline");
        assert.strictEqual(declinedReq?.feedback, "Too broad for this task");

        // Escalate leaves the runtime request pending for the human owner and emits no outbox effect.
        const escalated = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: childId,
          requestId: reqEscalate,
          decision: "escalate_to_owner",
          reason: "Requires human owner sign-off",
        });
        assert.strictEqual(escalated.state, "ESCALATED_TO_OWNER");
        const afterEscalate = yield* projections.getThreadProjection(childId);
        assert.strictEqual(
          afterEscalate.runtimeRequests.find((r) => r.id === reqEscalate)?.status,
          "pending",
        );

        const outboxApprove = yield* outbox.listByCommandId(
          CommandId.make(`phase2-approval:${childId}:${reqApprove}:approve_scoped`),
        );
        assert.strictEqual(outboxApprove.length, 1);
        assert.deepStrictEqual(outboxApprove[0]?.request, {
          type: "runtime-request.respond",
          providerSessionId: sessionId,
          requestId: reqApprove,
          decision: "accept",
        });

        const outboxDecline = yield* outbox.listByCommandId(
          CommandId.make(`phase2-approval:${childId}:${reqDecline}:decline`),
        );
        assert.strictEqual(outboxDecline.length, 1);
        assert.deepStrictEqual(outboxDecline[0]?.request, {
          type: "runtime-request.respond",
          providerSessionId: sessionId,
          requestId: reqDecline,
          decision: "decline",
          feedback: "Too broad for this task",
        });

        const outboxEscalate = yield* outbox.listByCommandId(
          CommandId.make(`phase2-approval:${childId}:${reqEscalate}:escalate_to_owner`),
        );
        assert.deepStrictEqual(outboxEscalate, []);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          (() => {
            const dbLayer = SqlitePersistence.layerMemory;
            const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              model: "test-model",
              cwd: "/repo/apps/server",
              capabilities: CodexProviderCapabilities,
              turns: [],
            });
            const base = McpToolkitSupport.makeMcpTestBaseLayer({
              name: "live-approval",
              databaseLayer: dbLayer,
              adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
            });
            return Layer.mergeAll(
              base,
              EffectOutbox.layer.pipe(Layer.provide(dbLayer)),
              ControlService.layer.pipe(Layer.provide(base)),
            );
          })(),
        ),
      ),
  );

  it.effect(
    "OrchestratorMcpService.delegateTask automatically persists a live phase2_parent_edges row when TaskControlService is in context",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const control = yield* ControlService.TaskControlService;
        const now = yield* DateTime.now;
        const instanceId = ProviderInstanceId.make("codex");
        const model = "test-model";
        const projectId = ProjectId.make("project-live-delegate-edge");
        const parentThreadId = ThreadId.make("thread-live-delegate-parent");

        yield* sql`
          INSERT INTO projection_projects (
            project_id,
            title,
            has_custom_title,
            workspace_root,
            scripts_json,
            tracked_folders_json,
            auto_pull,
            created_at,
            updated_at,
            deleted_at
          ) VALUES (
            ${projectId},
            'Live Delegate Project',
            0,
            '/repo/live-delegate',
            '[]',
            '[]',
            0,
            ${DateTime.formatIso(now)},
            ${DateTime.formatIso(now)},
            NULL
          )
        `;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-create-delegate-parent"),
          threadId: parentThreadId,
          projectId,
          title: "Delegate Parent",
          modelSelection: { instanceId, model },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/repo/live-delegate",
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("cmd-start-delegate-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("msg-start-delegate-parent"),
          text: "Delegate a test task.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("env-local"),
          requestNamespace: "session-live-delegate",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "session-live-delegate",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };

        const delegated = yield* mcp.delegateTask(scope, {
          task: "Run targeted unit tests",
          mode: "async",
          clientRequestId: "delegate-live-edge-1",
        });
        assert.isNotNull(delegated.childThreadId);
        const childThreadId = delegated.childThreadId!;

        const edgeRows = yield* sql<{
          readonly edge_id: string;
          readonly parent_thread_id: string;
          readonly child_thread_id: string;
          readonly lease_generation: number;
          readonly state: string;
          readonly authority_json: string;
        }>`
          SELECT edge_id, parent_thread_id, child_thread_id, lease_generation, state, authority_json
          FROM phase2_parent_edges
          WHERE parent_thread_id = ${parentThreadId}
            AND child_thread_id = ${childThreadId}
        `;
        assert.strictEqual(edgeRows.length, 1);
        assert.strictEqual(edgeRows[0]?.state, "ACTIVE");
        assert.strictEqual(edgeRows[0]?.lease_generation, 1);

        // Retrying the same clientRequestId must be idempotent and never duplicate edges.
        const retried = yield* mcp.delegateTask(scope, {
          task: "Run targeted unit tests",
          mode: "async",
          clientRequestId: "delegate-live-edge-1",
        });
        assert.strictEqual(retried.childThreadId, childThreadId);
        const edgeRowsAfterRetry = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM phase2_parent_edges
          WHERE parent_thread_id = ${parentThreadId}
            AND child_thread_id = ${childThreadId}
        `;
        assert.strictEqual(edgeRowsAfterRetry[0]?.count, 1);

        // Approval on the delegated child now works immediately with zero manual edge seeding.
        const approved = yield* control.respondApproval({
          parentThreadId,
          childThreadId,
          requestId: RuntimeRequestId.make("req-delegated-child-auto-edge"),
          decision: "approve_scoped",
          reason: "Run unit tests",
        });
        assert.strictEqual(approved.state, "APPROVED_SCOPED");
        assert.deepStrictEqual(approved.effectiveAuthority.explicitWorkspaceGrants, [
          "/repo/live-delegate",
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          (() => {
            const dbLayer = SqlitePersistence.layerMemory;
            const instanceId = ProviderInstanceId.make("codex");
            const driver = ProviderDriverKind.make("codex");
            const provider: ServerProvider = {
              instanceId,
              driver,
              displayName: "Codex",
              enabled: true,
              installed: true,
              version: "test",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-12-16T00:00:00.000Z",
              slashCommands: [],
              skills: [],
              models: [
                {
                  slug: "test-model",
                  name: "Test Model",
                  isCustom: false,
                  capabilities: null,
                },
              ],
            };
            const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
              instanceId,
              driver,
              model: "test-model",
              cwd: "/repo/live-delegate",
              capabilities: CodexProviderCapabilities,
              turns: [],
            });
            const base = McpToolkitSupport.makeMcpTestBaseLayer({
              name: "live-delegate-edge",
              databaseLayer: dbLayer,
              adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
              providerRegistry: ProviderRegistryMock.layer([provider]),
            });
            const controlLayer = ControlService.layer.pipe(Layer.provideMerge(base));
            const mcpLayer = OrchestratorMcpService.layer.pipe(Layer.provideMerge(controlLayer));
            return Layer.mergeAll(mcpLayer, NodeCrypto.layer);
          })(),
        ),
      ),
  );

  it.effect(
    "respondApproval inspects paired approval_request turn items for owner-only commands, fullAccessOverride, and pushHooks",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const sql = yield* SqlClient.SqlClient;
        const parentId = ThreadId.make("thread-harden-turnitem-parent");
        const childId = ThreadId.make("thread-harden-turnitem-child");

        yield* seedEdge({
          edgeId: ParentEdgeId.make("edge-harden-turnitem"),
          parentThreadId: parentId,
          childThreadId: childId,
          childCeiling: "full-access",
        });

        const seedRealisticApproval = Effect.fnUntraced(function* (params: {
          readonly requestId: RuntimeRequestId;
          readonly nodeId: string;
          readonly turnItemId: string;
          readonly ordinal: number;
          readonly turnItemPayload: Record<string, unknown>;
        }) {
          const minimalRuntimeRequestPayload = JSON.stringify({
            id: params.requestId,
            nodeId: params.nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: "session-turnitem-1",
            },
            createdAt: "2026-12-16T00:00:00.000Z",
            resolvedAt: null,
          });
          yield* sql`
            INSERT INTO orchestration_v2_projection_runtime_requests (
              runtime_request_id,
              thread_id,
              node_id,
              provider_turn_id,
              kind,
              status,
              created_at,
              resolved_at,
              payload_json
            ) VALUES (
              ${params.requestId},
              ${childId},
              ${params.nodeId},
              NULL,
              'command',
              'pending',
              '2026-12-16T00:00:00.000Z',
              NULL,
              ${minimalRuntimeRequestPayload}
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id,
              thread_id,
              run_id,
              node_id,
              provider_thread_id,
              provider_turn_id,
              parent_item_id,
              ordinal,
              type,
              status,
              updated_at,
              payload_json
            ) VALUES (
              ${params.turnItemId},
              ${childId},
              NULL,
              ${params.nodeId},
              NULL,
              NULL,
              NULL,
              ${params.ordinal},
              'approval_request',
              'waiting',
              '2026-12-16T00:00:00.000Z',
              ${JSON.stringify({
                id: params.turnItemId,
                threadId: childId,
                nodeId: params.nodeId,
                type: "approval_request",
                requestId: params.requestId,
                requestKind: "command",
                status: "waiting",
                ...params.turnItemPayload,
              })}
            )
          `;
        });

        const ownerCmdReq = RuntimeRequestId.make("req-turnitem-owner-cmd");
        yield* seedRealisticApproval({
          requestId: ownerCmdReq,
          nodeId: "node-turnitem-1",
          turnItemId: "item-turnitem-1",
          ordinal: 1,
          turnItemPayload: {
            title: "Run shell command",
            prompt: "Run `git push origin main`",
            reason: "Publish branch to remote",
          },
        });

        const ownerCmdErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: ownerCmdReq,
            decision: "approve_scoped",
            reason: "Looks harmless",
          })
          .pipe(Effect.flip);
        assert.strictEqual(ownerCmdErr._tag, "AuthorityDeniedError");
        if (ownerCmdErr._tag === "AuthorityDeniedError") {
          assert.strictEqual(ownerCmdErr.action, "git_push_pr");
        }

        const ownerNarrowErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: ownerCmdReq,
            decision: "narrow",
            narrowedScope: "/repo/apps/server/src",
            reason: "Scoped approval",
          })
          .pipe(Effect.flip);
        assert.strictEqual(ownerNarrowErr._tag, "AuthorityDeniedError");

        // Escalating an owner-only approval to the human owner remains permitted.
        const escalated = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: childId,
          requestId: ownerCmdReq,
          decision: "escalate_to_owner",
          reason: "Owner must approve git push",
        });
        assert.strictEqual(escalated.state, "ESCALATED_TO_OWNER");

        // fullAccessOverride: true must be denied even with benign prompt and innocuous caller reason.
        const overrideBoolReq = RuntimeRequestId.make("req-turnitem-full-override-bool");
        yield* seedRealisticApproval({
          requestId: overrideBoolReq,
          nodeId: "node-turnitem-2",
          turnItemId: "item-turnitem-2",
          ordinal: 2,
          turnItemPayload: {
            prompt: "vp test run apps/server/src/phase2/control",
            fullAccessOverride: true,
          },
        });
        const overrideBoolErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: overrideBoolReq,
            decision: "approve_scoped",
            reason: "Run tests",
          })
          .pipe(Effect.flip);
        assert.strictEqual(overrideBoolErr._tag, "AuthorityDeniedError");

        // fullAccessOverride: "ask_rule" (contract enum) must also be denied.
        const overrideAskReq = RuntimeRequestId.make("req-turnitem-full-override-ask");
        yield* seedRealisticApproval({
          requestId: overrideAskReq,
          nodeId: "node-turnitem-3",
          turnItemId: "item-turnitem-3",
          ordinal: 3,
          turnItemPayload: {
            prompt: "vp test run",
            fullAccessOverride: "ask_rule",
          },
        });
        const overrideAskErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: overrideAskReq,
            decision: "approve_scoped",
            reason: "Run tests",
          })
          .pipe(Effect.flip);
        assert.strictEqual(overrideAskErr._tag, "AuthorityDeniedError");

        // pushHooks must be denied even when prompt text is benign.
        const pushHooksReq = RuntimeRequestId.make("req-turnitem-push-hooks");
        yield* seedRealisticApproval({
          requestId: pushHooksReq,
          nodeId: "node-turnitem-4",
          turnItemId: "item-turnitem-4",
          ordinal: 4,
          turnItemPayload: {
            prompt: "Run repository pre-flight checks",
            pushHooks: {
              branch: "main",
              files: [".husky/pre-push"],
              commands: [],
            },
          },
        });
        const pushHooksErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: pushHooksReq,
            decision: "approve_scoped",
            reason: "Run checks",
          })
          .pipe(Effect.flip);
        assert.strictEqual(pushHooksErr._tag, "AuthorityDeniedError");
        if (pushHooksErr._tag === "AuthorityDeniedError") {
          assert.strictEqual(pushHooksErr.action, "git_push_pr");
        }

        // Benign paired turn item succeeds cleanly.
        const benignReq = RuntimeRequestId.make("req-turnitem-benign");
        yield* seedRealisticApproval({
          requestId: benignReq,
          nodeId: "node-turnitem-5",
          turnItemId: "item-turnitem-5",
          ordinal: 5,
          turnItemPayload: {
            prompt: "vp test run apps/server/src/phase2/control",
            reason: "Verify local control suite",
          },
        });
        const approved = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: childId,
          requestId: benignReq,
          decision: "approve_scoped",
          reason: "Run unit tests",
        });
        assert.strictEqual(approved.state, "APPROVED_SCOPED");
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "worktree delegation never inherits parentCwd while worktreePath is null and binds cleanly once materialized",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const control = yield* ControlService.TaskControlService;
        const now = yield* DateTime.now;
        const instanceId = ProviderInstanceId.make("codex");
        const model = "test-model";
        const projectId = ProjectId.make("project-worktree-isolation");
        const parentThreadId = ThreadId.make("thread-worktree-iso-parent");
        const parentCwd = "/repo/live-worktree-parent";
        const materializedChildWorktree = "/repo/.worktrees/child-wt-isolated";

        yield* sql`
          INSERT INTO projection_projects (
            project_id,
            title,
            has_custom_title,
            workspace_root,
            scripts_json,
            tracked_folders_json,
            auto_pull,
            created_at,
            updated_at,
            deleted_at
          ) VALUES (
            ${projectId},
            'Worktree Isolation Project',
            0,
            ${parentCwd},
            '[]',
            '[]',
            0,
            ${DateTime.formatIso(now)},
            ${DateTime.formatIso(now)},
            NULL
          )
        `;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-create-wt-parent"),
          threadId: parentThreadId,
          projectId,
          title: "Worktree Parent",
          modelSelection: { instanceId, model },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: parentCwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("cmd-start-wt-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("msg-start-wt-parent"),
          text: "Delegate an isolated worktree task.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("env-local"),
          requestNamespace: "session-wt-iso",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "session-wt-iso",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };

        const delegated = yield* mcp.delegateTask(scope, {
          task: "Work in isolated worktree",
          isolation: "worktree",
          mode: "async",
          clientRequestId: "delegate-wt-iso-1",
        });
        assert.isNotNull(delegated.childThreadId);
        const childThreadId = delegated.childThreadId!;

        // Immediately after delegation, prepareRun has not materialized worktreePath yet:
        // the persisted edge MUST NOT inherit parentCwd.
        const edgeRows = yield* sql<{ readonly authority_json: string }>`
          SELECT authority_json
          FROM phase2_parent_edges
          WHERE parent_thread_id = ${parentThreadId}
            AND child_thread_id = ${childThreadId}
        `;
        assert.strictEqual(edgeRows.length, 1);
        const initialAuthority = decodeAuthority(edgeRows[0]!.authority_json);
        assert.isNull(initialAuthority.worktreeLease);
        assert.deepStrictEqual(initialAuthority.explicitWorkspaceGrants, []);

        // Before worktree materialization, both approval and secret MCP execution fail closed.
        const pendingApprovalErr = yield* control
          .respondApproval({
            parentThreadId,
            childThreadId,
            requestId: RuntimeRequestId.make("req-wt-before-materialize"),
            decision: "approve_scoped",
            reason: "Approve before worktree ready",
          })
          .pipe(Effect.flip);
        assert.strictEqual(pendingApprovalErr._tag, "AuthorityDeniedError");

        const pendingExecErr = yield* control
          .execSecretMcp({
            threadId: childThreadId,
            serverName: "vault-stdio",
            toolName: "read_release_tag",
            secretRefs: [SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef")],
            operationId: OperationId.make("op-wt-before-materialize"),
            effectClass: "READ_ONLY",
          })
          .pipe(Effect.flip);
        assert.strictEqual(pendingExecErr._tag, "AuthorityDeniedError");

        // Materialize the child thread's worktree_path in orchestration_v2_projection_threads.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.worktreePath', ${materializedChildWorktree})
          WHERE thread_id = ${childThreadId}
        `;

        // Trying to narrow into parentCwd MUST still be rejected (strict worktree isolation).
        const parentEscapeErr = yield* control
          .respondApproval({
            parentThreadId,
            childThreadId,
            requestId: RuntimeRequestId.make("req-wt-escape-parent"),
            decision: "narrow",
            narrowedScope: parentCwd,
          })
          .pipe(Effect.flip);
        assert.strictEqual(parentEscapeErr._tag, "AuthorityDeniedError");

        // Once materialized, approve_scoped and execSecretMcp bind cleanly to the child's worktree.
        const approved = yield* control.respondApproval({
          parentThreadId,
          childThreadId,
          requestId: RuntimeRequestId.make("req-wt-after-materialize"),
          decision: "approve_scoped",
          reason: "Run tests in child worktree",
        });
        assert.strictEqual(approved.state, "APPROVED_SCOPED");
        assert.strictEqual(approved.effectiveAuthority.worktreeLease, materializedChildWorktree);
        assert.deepStrictEqual(approved.effectiveAuthority.explicitWorkspaceGrants, [
          materializedChildWorktree,
        ]);

        const executed = yield* control.execSecretMcp({
          threadId: childThreadId,
          serverName: "vault-stdio",
          toolName: "read_release_tag",
          secretRefs: [SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef")],
          operationId: OperationId.make("op-wt-after-materialize"),
          effectClass: "READ_ONLY",
        });
        assert.strictEqual(executed.receipt.threadId, childThreadId);

        const narrowed = yield* control.respondApproval({
          parentThreadId,
          childThreadId,
          requestId: RuntimeRequestId.make("req-wt-narrow-sub"),
          decision: "narrow",
          narrowedScope: `${materializedChildWorktree}/apps/server`,
        });
        assert.strictEqual(narrowed.state, "NARROWED");
        assert.deepStrictEqual(narrowed.effectiveAuthority.explicitWorkspaceGrants, [
          `${materializedChildWorktree}/apps/server`,
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          (() => {
            const dbLayer = SqlitePersistence.layerMemory;
            const instanceId = ProviderInstanceId.make("codex");
            const driver = ProviderDriverKind.make("codex");
            const provider: ServerProvider = {
              instanceId,
              driver,
              displayName: "Codex",
              enabled: true,
              installed: true,
              version: "test",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-12-16T00:00:00.000Z",
              slashCommands: [],
              skills: [],
              models: [
                {
                  slug: "test-model",
                  name: "Test Model",
                  isCustom: false,
                  capabilities: null,
                },
              ],
            };
            const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
              instanceId,
              driver,
              model: "test-model",
              cwd: "/repo/live-worktree-parent",
              capabilities: CodexProviderCapabilities,
              turns: [],
            });
            const base = McpToolkitSupport.makeMcpTestBaseLayer({
              name: "live-worktree-isolation",
              databaseLayer: dbLayer,
              adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
              providerRegistry: ProviderRegistryMock.layer([provider]),
            });
            const gitStubLayer = Layer.effect(
              GitVcsDriver.GitVcsDriver,
              Effect.map(GitVcsDriver.GitVcsDriver, (real) =>
                GitVcsDriver.GitVcsDriver.of({
                  ...real,
                  resolveCommit: () =>
                    Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
                }),
              ),
            ).pipe(Layer.provide(base));
            const threadLaunchStubLayer = Layer.effect(
              ThreadLaunchService.ThreadLaunchService,
              Effect.map(ThreadLaunchService.ThreadLaunchService, (real) =>
                ThreadLaunchService.ThreadLaunchService.of({
                  ...real,
                  isNonGitProject: () => Effect.succeed(false),
                  // Keep worktree creation pending so childShell.worktreePath stays null at return.
                  prepareRun: () => Effect.void,
                }),
              ),
            ).pipe(Layer.provide(base));
            const secretRequestsStubLayer = makeSyntheticSecretRequestsLayer(
              ProjectId.make("project-worktree-isolation"),
              "wt-live-secret-token",
            );
            const executorLayer = makeTestSecretMcpExecutorLayer();
            const overriddenBase = Layer.mergeAll(
              base,
              gitStubLayer,
              threadLaunchStubLayer,
              secretRequestsStubLayer,
              makeAllowGuardLayer(),
              executorLayer,
            );
            const controlLayer = ControlService.layer.pipe(Layer.provideMerge(overriddenBase));
            const mcpLayer = OrchestratorMcpService.layer.pipe(Layer.provideMerge(controlLayer));
            return Layer.mergeAll(mcpLayer, NodeCrypto.layer);
          })(),
        ),
      ),
  );

  it.effect(
    "grandchild delegation strictly intersects grants, lease, ceiling, and guard policy against narrowed parent edge",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const sql = yield* SqlClient.SqlClient;
        const grandparentId = ThreadId.make("thread-harden-gp");
        const parentId = ThreadId.make("thread-harden-p");
        const grandchildId = ThreadId.make("thread-harden-gc");
        const deferredEscapeChildId = ThreadId.make("thread-harden-gc-deferred-escape");
        const deferredInsideChildId = ThreadId.make("thread-harden-gc-deferred-ok");

        yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-harden-gp-p"),
          parentThreadId: grandparentId,
          childThreadId: parentId,
          explicitWorkspaceGrants: ["/repo/apps/server"],
          worktreeLease: "/repo/apps/server",
          childCeiling: "auto-accept-edits",
        });

        // Narrow parent P down to /repo/apps/server/src/phase2.
        const narrowedParent = yield* control.respondApproval({
          parentThreadId: grandparentId,
          childThreadId: parentId,
          requestId: RuntimeRequestId.make("req-narrow-parent-p"),
          decision: "narrow",
          narrowedScope: "/repo/apps/server/src/phase2",
        });
        assert.strictEqual(narrowedParent.state, "NARROWED");
        assert.deepStrictEqual(narrowedParent.effectiveAuthority.explicitWorkspaceGrants, [
          "/repo/apps/server/src/phase2",
        ]);

        // Grandchild attempts to widen grants and escalate ceiling to full-access.
        const grandchildEdge = yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-harden-p-gc"),
          parentThreadId: parentId,
          childThreadId: grandchildId,
          explicitWorkspaceGrants: ["/repo/apps/server", "/repo/apps/web"],
          worktreeLease: "/repo/apps/server",
          childCeiling: "full-access",
          activeGuardPolicy: "allow",
        });
        assert.strictEqual(grandchildEdge.authority.childCeiling, "auto-accept-edits");
        assert.deepStrictEqual(grandchildEdge.authority.explicitWorkspaceGrants, [
          "/repo/apps/server/src/phase2",
        ]);

        // Grandchild cannot narrow back up to /repo/apps/server (outside parent's narrowed grant).
        const widenErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: grandchildId,
            requestId: RuntimeRequestId.make("req-gc-widen"),
            decision: "narrow",
            narrowedScope: "/repo/apps/server",
          })
          .pipe(Effect.flip);
        assert.strictEqual(widenErr._tag, "AuthorityDeniedError");

        // Grandchild CAN narrow strictly inside parent's narrowed grant.
        const deeper = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: grandchildId,
          requestId: RuntimeRequestId.make("req-gc-deeper"),
          decision: "narrow",
          narrowedScope: "/repo/apps/server/src/phase2/control",
        });
        assert.strictEqual(deeper.state, "NARROWED");
        assert.deepStrictEqual(deeper.effectiveAuthority.explicitWorkspaceGrants, [
          "/repo/apps/server/src/phase2/control",
        ]);

        // Deferred-worktree grandchild still intersects with grandparent's narrowed grants when materialized.
        const deferredEscapeEdge = yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-harden-p-gc-def-esc"),
          parentThreadId: parentId,
          childThreadId: deferredEscapeChildId,
          explicitWorkspaceGrants: [],
          worktreeLease: null,
          childCeiling: "full-access",
        });
        assert.strictEqual(deferredEscapeEdge.authority.childCeiling, "auto-accept-edits");
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${deferredEscapeChildId}, 'proj-gc', 'GC Escape', 'codex', 'full-access', 'default',
            NULL, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z', NULL, NULL,
            ${JSON.stringify({ worktreePath: "/repo/apps/web/escape-wt" })}
          )
        `;
        const deferredEscapeErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: deferredEscapeChildId,
            requestId: RuntimeRequestId.make("req-gc-def-escape"),
            decision: "approve_scoped",
          })
          .pipe(Effect.flip);
        assert.strictEqual(deferredEscapeErr._tag, "AuthorityDeniedError");

        yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-harden-p-gc-def-ok"),
          parentThreadId: parentId,
          childThreadId: deferredInsideChildId,
          explicitWorkspaceGrants: [],
          worktreeLease: null,
          childCeiling: "full-access",
        });
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${deferredInsideChildId}, 'proj-gc', 'GC Inside', 'codex', 'full-access', 'default',
            NULL, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z', NULL, NULL,
            ${JSON.stringify({ worktreePath: "/repo/apps/server/src/phase2/wt-ok" })}
          )
        `;
        const deferredOk = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: deferredInsideChildId,
          requestId: RuntimeRequestId.make("req-gc-def-ok"),
          decision: "approve_scoped",
        });
        assert.strictEqual(deferredOk.state, "APPROVED_SCOPED");
        assert.strictEqual(deferredOk.effectiveAuthority.childCeiling, "auto-accept-edits");
        assert.deepStrictEqual(deferredOk.effectiveAuthority.explicitWorkspaceGrants, [
          "/repo/apps/server/src/phase2/wt-ok",
        ]);

        // Approval-required parent cannot delegate an unattended full-access grandchild.
        const restrictedParentId = ThreadId.make("thread-harden-restricted-p");
        const restrictedGrandchildId = ThreadId.make("thread-harden-restricted-gc");
        yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-harden-gp-restricted"),
          parentThreadId: grandparentId,
          childThreadId: restrictedParentId,
          explicitWorkspaceGrants: ["/repo/apps/server"],
          worktreeLease: "/repo/apps/server",
          childCeiling: "approval-required",
        });
        const restrictedGcEdge = yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-harden-restricted-gc"),
          parentThreadId: restrictedParentId,
          childThreadId: restrictedGrandchildId,
          explicitWorkspaceGrants: ["/repo/apps/server"],
          worktreeLease: "/repo/apps/server",
          childCeiling: "full-access",
          activeGuardPolicy: "allow",
        });
        assert.strictEqual(restrictedGcEdge.authority.childCeiling, "approval-required");
        assert.strictEqual(restrictedGcEdge.authority.activeGuardPolicy, "ask");
        const restrictedErr = yield* control
          .respondApproval({
            parentThreadId: restrictedParentId,
            childThreadId: restrictedGrandchildId,
            requestId: RuntimeRequestId.make("req-gc-restricted"),
            decision: "approve_scoped",
          })
          .pipe(Effect.flip);
        assert.strictEqual(restrictedErr._tag, "AuthorityDeniedError");
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "concurrent approve_scoped and broader narrow cannot widen back a concurrent narrow, and stale post-dispatch CAS fails closed",
    () =>
      Effect.gen(function* () {
        const approveEntered = yield* Deferred.make<void>();
        const releaseApprove = yield* Deferred.make<void>();
        const broadNarrowEntered = yield* Deferred.make<void>();
        const releaseBroadNarrow = yield* Deferred.make<void>();
        const staleEntered = yield* Deferred.make<void>();
        const releaseStale = yield* Deferred.make<void>();

        const reqApprove = RuntimeRequestId.make("req-race-approve");
        const reqNarrowFirst = RuntimeRequestId.make("req-race-narrow-1");
        const reqBroadNarrow = RuntimeRequestId.make("req-race-broad-narrow");
        const reqDeeperNarrow = RuntimeRequestId.make("req-race-deeper-narrow");
        const reqStaleCas = RuntimeRequestId.make("req-race-stale-cas");

        const dbLayer = SqlitePersistence.layerMemory;
        const instanceId = ProviderInstanceId.make("codex");
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "test-model",
          cwd: "/repo/apps/server",
          capabilities: CodexProviderCapabilities,
          turns: [],
        });
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          name: "concurrent-approval-cas",
          databaseLayer: dbLayer,
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
        });
        const gatedOrchestratorLayer = Layer.effect(
          Orchestrator.OrchestratorV2,
          Effect.map(Orchestrator.OrchestratorV2, (real) =>
            Orchestrator.OrchestratorV2.of({
              ...real,
              dispatch: (command) =>
                Effect.gen(function* () {
                  const res = yield* real.dispatch(command);
                  if (command.type === "runtime-request.respond") {
                    if (command.requestId === reqApprove) {
                      yield* Deferred.succeed(approveEntered, undefined);
                      yield* Deferred.await(releaseApprove);
                    } else if (command.requestId === reqBroadNarrow) {
                      yield* Deferred.succeed(broadNarrowEntered, undefined);
                      yield* Deferred.await(releaseBroadNarrow);
                    } else if (command.requestId === reqStaleCas) {
                      yield* Deferred.succeed(staleEntered, undefined);
                      yield* Deferred.await(releaseStale);
                    }
                  }
                  return res;
                }),
            }),
          ),
        ).pipe(Layer.provide(base));

        const fullLayer = ControlService.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(base, gatedOrchestratorLayer)),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const control = yield* ControlService.TaskControlService;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const projectId = ProjectId.make("project-race-cas");
          const parentId = ThreadId.make("thread-race-parent");
          const childId = ThreadId.make("thread-race-child");
          const sessionId = ProviderSessionId.make("session-race-child");
          const edgeId = ParentEdgeId.make("edge-race-cas");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-create-race-child"),
            threadId: childId,
            projectId,
            title: "Race child",
            modelSelection: { instanceId, model: "test-model" },
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
            branch: null,
            worktreePath: "/repo/apps/server",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* projections.apply({
            id: EventId.make("evt-session-race-child"),
            type: "provider-session.attached",
            threadId: childId,
            occurredAt: now,
            payload: {
              id: sessionId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: instanceId,
              status: "ready",
              cwd: "/repo/apps/server",
              model: "test-model",
              capabilities: CodexProviderCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          });

          for (const id of [
            reqApprove,
            reqNarrowFirst,
            reqBroadNarrow,
            reqDeeperNarrow,
            reqStaleCas,
          ]) {
            yield* projections.apply({
              id: EventId.make(`evt-race-${id}`),
              type: "runtime-request.updated",
              threadId: childId,
              occurredAt: now,
              payload: {
                id,
                nodeId: NodeId.make(`node-race-${id}`),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: sessionId,
                },
                createdAt: now,
                resolvedAt: null,
              },
            });
          }

          yield* seedEdge({
            edgeId,
            parentThreadId: parentId,
            childThreadId: childId,
            leaseGeneration: 1,
          });

          const readStoredGrants = () =>
            sql<{ readonly authority_json: string }>`
              SELECT authority_json
              FROM phase2_parent_edges
              WHERE edge_id = ${edgeId}
            `.pipe(Effect.map((rows) => decodeAuthority(rows[0]!.authority_json)));

          // 1) Concurrent approve_scoped suspended mid-dispatch must NOT widen back a concurrent narrow.
          const approveFiber = yield* control
            .respondApproval({
              parentThreadId: parentId,
              childThreadId: childId,
              requestId: reqApprove,
              decision: "approve_scoped",
            })
            .pipe(Effect.forkScoped);

          yield* Deferred.await(approveEntered);

          const narrowedFirst = yield* control.respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: reqNarrowFirst,
            decision: "narrow",
            narrowedScope: "/repo/apps/server/src",
          });
          assert.deepStrictEqual(narrowedFirst.effectiveAuthority.explicitWorkspaceGrants, [
            "/repo/apps/server/src",
          ]);

          yield* Deferred.succeed(releaseApprove, undefined);
          const approvedResult = yield* Fiber.join(approveFiber);
          assert.strictEqual(approvedResult.state, "APPROVED_SCOPED");
          assert.deepStrictEqual(approvedResult.effectiveAuthority.explicitWorkspaceGrants, [
            "/repo/apps/server/src",
          ]);
          assert.deepStrictEqual((yield* readStoredGrants()).explicitWorkspaceGrants, [
            "/repo/apps/server/src",
          ]);

          // 2) Concurrent broader narrow suspended mid-dispatch must stay monotonically narrowed.
          const broadNarrowFiber = yield* control
            .respondApproval({
              parentThreadId: parentId,
              childThreadId: childId,
              requestId: reqBroadNarrow,
              decision: "narrow",
              narrowedScope: "/repo/apps/server/src",
            })
            .pipe(Effect.forkScoped);

          yield* Deferred.await(broadNarrowEntered);

          const deeperNarrow = yield* control.respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: reqDeeperNarrow,
            decision: "narrow",
            narrowedScope: "/repo/apps/server/src/phase2",
          });
          assert.deepStrictEqual(deeperNarrow.effectiveAuthority.explicitWorkspaceGrants, [
            "/repo/apps/server/src/phase2",
          ]);

          yield* Deferred.succeed(releaseBroadNarrow, undefined);
          const broadResult = yield* Fiber.join(broadNarrowFiber);
          assert.deepStrictEqual(broadResult.effectiveAuthority.explicitWorkspaceGrants, [
            "/repo/apps/server/src/phase2",
          ]);
          assert.deepStrictEqual((yield* readStoredGrants()).explicitWorkspaceGrants, [
            "/repo/apps/server/src/phase2",
          ]);

          // 3) Lease generation bump during live dispatch causes post-dispatch CAS to fail with StaleLeaseError.
          const staleFiber = yield* control
            .respondApproval({
              parentThreadId: parentId,
              childThreadId: childId,
              requestId: reqStaleCas,
              decision: "narrow",
              narrowedScope: "/repo/apps/server/src/phase2/control",
            })
            .pipe(Effect.flip, Effect.forkScoped);

          yield* Deferred.await(staleEntered);
          const advanced = yield* control.advanceLease({
            edgeId,
            expectedLeaseGeneration: LeaseGeneration.make(1),
            effectClass: "READ_ONLY",
          });
          assert.strictEqual(advanced.leaseGeneration, LeaseGeneration.make(2));

          yield* Deferred.succeed(releaseStale, undefined);
          const staleErr = yield* Fiber.join(staleFiber);
          assert.strictEqual(staleErr._tag, "StaleLeaseError");
          assert.deepStrictEqual((yield* readStoredGrants()).explicitWorkspaceGrants, [
            "/repo/apps/server/src/phase2",
          ]);
        }).pipe(Effect.scoped, Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "execSecretMcp serializes concurrent calls per operationId (at-most-once execution), refuses generic SecretResolver fallback, and enforces atomic project-scoped SecretRequests",
    () =>
      Effect.gen(function* () {
        // Part A: 2 concurrent execSecretMcp calls with the same operationId invoke executor exactly once.
        const executorEntered = yield* Deferred.make<void>();
        const releaseExecutor = yield* Deferred.make<void>();
        const validRef = SecretRef.make("secret-ref:11223344556677889900aabbccddeeff");
        let concurrentExecCount = 0;

        const concurrentLayer = ControlService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              makeTestSecretMcpExecutorLayer((input) =>
                Effect.gen(function* () {
                  concurrentExecCount += 1;
                  yield* Deferred.succeed(executorEntered, undefined);
                  yield* Deferred.await(releaseExecutor);
                  return {
                    output: JSON.stringify({ op: input.operationId, ok: true }),
                    provenance: `stdio-mcp:${input.serverName}:${input.toolName}`,
                  };
                }),
              ),
              makeAllowGuardLayer(),
              makeSyntheticSecretRequestsLayer(
                DEFAULT_HARDENING_PROJECT_ID,
                "concurrent-live-secret",
              ),
            ),
          ),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );

        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const parentId = ThreadId.make("thread-harden-conc-parent");
          const childId = ThreadId.make("thread-harden-conc-child");
          const opId = OperationId.make("op-harden-conc-same-id");

          yield* seedEdge({
            edgeId: ParentEdgeId.make("edge-harden-conc"),
            parentThreadId: parentId,
            childThreadId: childId,
          });

          const req = {
            threadId: childId,
            serverName: "vault-stdio",
            toolName: "read_release_tag",
            secretRefs: [validRef],
            operationId: opId,
            effectClass: "EXTERNAL_SIDE_EFFECT" as const,
          };

          const fiber1 = yield* control.execSecretMcp(req).pipe(Effect.forkScoped);
          yield* Deferred.await(executorEntered);
          const fiber2 = yield* control.execSecretMcp(req).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          assert.strictEqual(concurrentExecCount, 1);

          yield* Deferred.succeed(releaseExecutor, undefined);
          const [res1, res2] = yield* Effect.all([Fiber.join(fiber1), Fiber.join(fiber2)]);
          assert.strictEqual(concurrentExecCount, 1);
          assert.deepStrictEqual(res1.receipt, res2.receipt);
        }).pipe(Effect.scoped, Effect.provide(concurrentLayer));

        // Part B: Missing SecretRequests fails closed even when SecretResolver is provided (no unscoped secret-ref fallback),
        // and multi-ref without consumeMany fails closed without calling consume on any ref.
        const missingRef = SecretRef.make("secret-ref:ffeeddccbbaa99887766554433221100");
        let missingResolverExecCount = 0;
        let resolverReadCount = 0;
        const missingResolverLayer = ControlService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              makeTestSecretMcpExecutorLayer(() => {
                missingResolverExecCount += 1;
                return Effect.succeed({ output: "should-not-run" });
              }),
              makeAllowGuardLayer(),
              Layer.succeed(
                SecretResolverCore.SecretResolver,
                SecretResolverCore.SecretResolver.of({
                  read: (refs) => {
                    resolverReadCount += 1;
                    return Effect.succeed(
                      refs.map((r) => (r.reference === validRef ? "present-secret" : undefined)),
                    );
                  },
                  invalidate: () => Effect.void,
                  label: (p) => Effect.succeed(p),
                }),
              ),
            ),
          ),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );

        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const sql = yield* SqlClient.SqlClient;
          const parentId = ThreadId.make("thread-harden-miss-res-parent");
          const childId = ThreadId.make("thread-harden-miss-res-child");
          const opMissing = OperationId.make("op-harden-miss-res");

          yield* seedEdge({
            edgeId: ParentEdgeId.make("edge-harden-miss-res"),
            parentThreadId: parentId,
            childThreadId: childId,
          });

          const err = yield* control
            .execSecretMcp({
              threadId: childId,
              serverName: "vault-stdio",
              toolName: "read_release_tag",
              secretRefs: [validRef],
              operationId: opMissing,
              effectClass: "READ_ONLY",
            })
            .pipe(Effect.flip);
          assert.strictEqual(err._tag, "AuthorityDeniedError");
          if (err._tag === "AuthorityDeniedError") {
            assert.strictEqual(err.action, "secrets_access");
          }
          assert.strictEqual(missingResolverExecCount, 0);
          assert.strictEqual(resolverReadCount, 0);
          const countRows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM phase2_operation_receipts
            WHERE operation_id = ${opMissing}
          `;
          assert.strictEqual(countRows[0]?.count ?? 0, 0);
        }).pipe(Effect.provide(missingResolverLayer));

        // Part C: SecretRequests seam resolves stored secret refs by thread projectId, fails closed on missing refs,
        // and refuses multi-ref when consumeMany is unavailable without burning the first ref.
        const projectId = ProjectId.make("project-secret-requests-seam");
        const secretRequestSecret = "consumed-secret-request-value-777";
        let secretRequestsExecCount = 0;
        let singleConsumeCalls = 0;
        let seenSecretValue: string | undefined;
        const secretRequestsLayer = ControlService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              makeTestSecretMcpExecutorLayer((input) => {
                secretRequestsExecCount += 1;
                seenSecretValue = input.resolvedSecrets.get(validRef);
                return Effect.succeed({
                  output: JSON.stringify({ status: "ok" }),
                  provenance: `leaked:${secretRequestSecret}`,
                });
              }),
              makeAllowGuardLayer(),
              Layer.succeed(
                SecretRequests.SecretRequests,
                SecretRequests.SecretRequests.of({
                  answer: () => Effect.void,
                  savedRef: () => Effect.succeedNone,
                  consume: ({ ref, projectId: reqProjectId }) => {
                    singleConsumeCalls += 1;
                    return ref === validRef && reqProjectId === projectId
                      ? Effect.succeed(secretRequestSecret)
                      : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }));
                  },
                  saveToFile: () =>
                    Effect.fail(new SecretRequestError({ reason: "not_a_file_request" })),
                  savePasted: () => Effect.fail(new SecretRequestError({ reason: "store_failed" })),
                }),
              ),
            ),
          ),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );

        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const parentId = ThreadId.make("thread-harden-secreq-parent");
          const childId = ThreadId.make("thread-harden-secreq-child");

          yield* seedEdge({
            edgeId: ParentEdgeId.make("edge-harden-secreq"),
            parentThreadId: parentId,
            childThreadId: childId,
            projectId,
          });

          const multiNoAtomicErr = yield* control
            .execSecretMcp({
              threadId: childId,
              serverName: "vault-stdio",
              toolName: "read_release_tag",
              secretRefs: [validRef, missingRef],
              operationId: OperationId.make("op-harden-secreq-multi-no-atomic"),
              effectClass: "READ_ONLY",
            })
            .pipe(Effect.flip);
          assert.strictEqual(multiNoAtomicErr._tag, "AuthorityDeniedError");
          assert.strictEqual(singleConsumeCalls, 0);
          assert.strictEqual(secretRequestsExecCount, 0);

          const missingErr = yield* control
            .execSecretMcp({
              threadId: childId,
              serverName: "vault-stdio",
              toolName: "read_release_tag",
              secretRefs: [missingRef],
              operationId: OperationId.make("op-harden-secreq-missing"),
              effectClass: "READ_ONLY",
            })
            .pipe(Effect.flip);
          assert.strictEqual(missingErr._tag, "AuthorityDeniedError");
          if (missingErr._tag === "AuthorityDeniedError") {
            assert.strictEqual(missingErr.action, "secrets_access");
          }
          assert.strictEqual(secretRequestsExecCount, 0);

          const ok = yield* control.execSecretMcp({
            threadId: childId,
            serverName: "vault-stdio",
            toolName: "read_release_tag",
            secretRefs: [validRef],
            operationId: OperationId.make("op-harden-secreq-ok"),
            effectClass: "READ_ONLY",
          });
          assert.strictEqual(secretRequestsExecCount, 1);
          assert.strictEqual(seenSecretValue, secretRequestSecret);
          assert.notInclude(JSON.stringify(ok), secretRequestSecret);
        }).pipe(Effect.provide(secretRequestsLayer));
      }),
  );

  it.effect(
    "execSecretMcp verifies persisted request binding across rebuilt layers and lease changes, rejects mismatched or non-exec receipts, and enforces current target guards on replay",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projectA = ProjectId.make("project-harden-replay-a");
        const projectB = ProjectId.make("project-harden-replay-b");
        const parentId = ThreadId.make("thread-harden-replay-parent");
        const childId = ThreadId.make("thread-harden-replay-child");
        const edgeId = ParentEdgeId.make("edge-harden-replay");
        const opId = OperationId.make("op-harden-replay-bound");

        const refAHex = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const refBHex = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        const refCHex = "cccccccccccccccccccccccccccccccc";
        const refA = SecretRef.make(`secret-ref:${refAHex}`);
        const refB = SecretRef.make(`secret-ref:${refBHex}`);
        const refC = SecretRef.make(`secret-ref:${refCHex}`);
        const secretA = "one-use-replay-secret-alpha-9182";
        const secretB = "one-use-replay-secret-beta-3746";

        const availableSecrets = new Map<
          SecretRef,
          { readonly projectId: ProjectId; readonly value: string }
        >([
          [refA, { projectId: projectA, value: secretA }],
          [refB, { projectId: projectA, value: secretB }],
        ]);
        let consumeCount = 0;
        let execCount = 0;
        let validateTargetCount = 0;
        let guardCheckCount = 0;
        let guardAllowed = true;
        let targetValid = true;

        const secretRequestsLayer = Layer.succeed(
          SecretRequests.SecretRequests,
          SecretRequests.SecretRequests.of({
            answer: () => Effect.void,
            savedRef: () => Effect.succeedNone,
            consume: ({ ref, projectId }) =>
              Effect.suspend(() => {
                const entry = availableSecrets.get(ref);
                if (entry === undefined || entry.projectId !== projectId) {
                  return Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }));
                }
                availableSecrets.delete(ref);
                consumeCount += 1;
                return Effect.succeed(entry.value);
              }),
            consumeMany: ({ refs, projectId }) =>
              Effect.suspend(() => {
                const resolved = new Map<SecretRef, string>();
                for (const ref of refs) {
                  const entry = availableSecrets.get(ref);
                  if (entry === undefined || entry.projectId !== projectId) {
                    return Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }));
                  }
                  resolved.set(ref, entry.value);
                }
                for (const ref of refs) {
                  availableSecrets.delete(ref);
                }
                consumeCount += 1;
                return Effect.succeed(resolved);
              }),
            saveToFile: () => Effect.fail(new SecretRequestError({ reason: "not_a_file_request" })),
            savePasted: () => Effect.fail(new SecretRequestError({ reason: "store_failed" })),
          }),
        );

        const guardLayer = Layer.succeed(
          Guard.Guard,
          Guard.Guard.of({
            active: Effect.succeed(true),
            instructions: () => Effect.succeed(""),
            check: () => Effect.succeed({ verdict: "allow" }),
            answered: () => Effect.succeed({ verdict: "allow" }),
            checkMcp: () =>
              Effect.suspend(() => {
                guardCheckCount += 1;
                return Effect.succeed(
                  guardAllowed
                    ? { verdict: "allow" as const }
                    : {
                        verdict: "deny" as const,
                        ruleId: "revoked-target",
                        reason: "Target MCP tool was revoked.",
                      },
                );
              }),
          }),
        );

        const executorLayer = Layer.succeed(
          ControlService.SecretMcpExecutor,
          ControlService.SecretMcpExecutor.of({
            validateTarget: (input) =>
              Effect.suspend(() => {
                validateTargetCount += 1;
                return targetValid
                  ? Effect.void
                  : Effect.fail(
                      new AuthorityDeniedError({
                        action: "secrets_access",
                        reason: "Target MCP server is no longer authorized.",
                        threadId: input.threadId,
                      }),
                    );
              }),
            execute: (input) =>
              Effect.suspend(() => {
                execCount += 1;
                return Effect.succeed({
                  output: JSON.stringify({
                    server: input.serverName,
                    tool: input.toolName,
                    status: "ok",
                  }),
                  provenance: `stdio-mcp:${input.serverName}:${input.toolName}`,
                });
              }),
          }),
        );

        const buildControlLayer = () =>
          ControlService.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(SqlClient.SqlClient, sql),
                executorLayer,
                guardLayer,
                secretRequestsLayer,
              ),
            ),
          );

        yield* seedEdge({
          edgeId,
          parentThreadId: parentId,
          childThreadId: childId,
          leaseGeneration: 1,
          projectId: projectA,
        });

        const baseRequest = {
          threadId: childId,
          serverName: "vault-stdio",
          toolName: "read_release_tag",
          secretRefs: [refA, refB],
          operationId: opId,
          effectClass: "EXTERNAL_SIDE_EFFECT" as const,
        };

        const first = yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          return yield* control.execSecretMcp(baseRequest);
        }).pipe(Effect.provide(buildControlLayer()));

        assert.strictEqual(execCount, 1);
        assert.strictEqual(consumeCount, 1);
        assert.strictEqual(validateTargetCount, 1);
        assert.strictEqual(guardCheckCount, 1);
        assert.strictEqual(
          first.receipt.receiptProvenance,
          "stdio-mcp:vault-stdio:read_release_tag",
        );
        assert.notInclude(JSON.stringify(first), secretA);
        assert.notInclude(JSON.stringify(first), secretB);
        assert.notInclude(JSON.stringify(first), refAHex);
        assert.notInclude(JSON.stringify(first), refBHex);

        const storedRows = yield* sql<{ readonly provenance_json: string }>`
          SELECT provenance_json
          FROM phase2_operation_receipts
          WHERE operation_id = ${opId}
        `;
        assert.strictEqual(storedRows.length, 1);
        const storedProvenance = storedRows[0]?.provenance_json ?? "";
        assert.notInclude(storedProvenance, secretA);
        assert.notInclude(storedProvenance, secretB);
        assert.notInclude(storedProvenance, refAHex);
        assert.notInclude(storedProvenance, refBHex);

        // Advance lease generation and rebuild service layer; identical replay still returns original receipt.
        const replayed = yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const advanced = yield* control.advanceLease({
            edgeId,
            expectedLeaseGeneration: LeaseGeneration.make(1),
            effectClass: "READ_ONLY",
          });
          assert.strictEqual(advanced.leaseGeneration, LeaseGeneration.make(2));
          return yield* control.execSecretMcp(baseRequest);
        }).pipe(Effect.provide(buildControlLayer()));

        assert.deepStrictEqual(replayed.receipt, first.receipt);
        assert.strictEqual(execCount, 1);
        assert.strictEqual(consumeCount, 1);
        assert.strictEqual(validateTargetCount, 2);
        assert.strictEqual(guardCheckCount, 2);

        // Mismatched target, effectClass, or secretRefs must fail closed without re-executing or leaking refs.
        const mismatchedRequests = [
          { ...baseRequest, serverName: "other-stdio" },
          { ...baseRequest, toolName: "write_release_tag" },
          { ...baseRequest, effectClass: "READ_ONLY" as const },
          { ...baseRequest, secretRefs: [refA] },
          { ...baseRequest, secretRefs: [refB, refA] },
          { ...baseRequest, secretRefs: [refC] },
        ] as const;

        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          for (const mismatched of mismatchedRequests) {
            const err = yield* control.execSecretMcp(mismatched).pipe(Effect.flip);
            assert.strictEqual(err._tag, "AuthorityDeniedError");
            const serialized = JSON.stringify(err);
            assert.notInclude(serialized, refAHex);
            assert.notInclude(serialized, refBHex);
            assert.notInclude(serialized, refCHex);
            assert.notInclude(serialized, secretA);
            assert.notInclude(serialized, secretB);
          }
        }).pipe(Effect.provide(buildControlLayer()));
        assert.strictEqual(execCount, 1);
        assert.strictEqual(consumeCount, 1);

        // Mismatched bound projectId must fail closed on replay.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET project_id = ${projectB}
          WHERE thread_id = ${childId}
        `;
        const wrongProjectErr = yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          return yield* control.execSecretMcp(baseRequest).pipe(Effect.flip);
        }).pipe(Effect.provide(buildControlLayer()));
        assert.strictEqual(wrongProjectErr._tag, "AuthorityDeniedError");
        assert.strictEqual(execCount, 1);
        assert.strictEqual(consumeCount, 1);

        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET project_id = ${projectA}
          WHERE thread_id = ${childId}
        `;

        // Receipts created by recordReceipt (including forged envelope strings) are rejected by execSecretMcp,
        // while recordReceipt and reconcileEdge continue decoding both legacy strings and execSecretMcp receipts.
        const manualOpId = OperationId.make("op-harden-replay-manual");
        const spoofOpId = OperationId.make("op-harden-replay-spoof");
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          yield* control.recordReceipt({
            receipt: {
              operationId: manualOpId,
              threadId: childId,
              leaseGeneration: LeaseGeneration.make(2),
              effectClass: "READ_ONLY",
              outcomeHash: "sha256:manual-receipt",
              receiptProvenance: "manual:receipt",
              committedAt: nowIso,
            },
          });
          yield* control.recordReceipt({
            receipt: {
              operationId: spoofOpId,
              threadId: childId,
              leaseGeneration: LeaseGeneration.make(2),
              effectClass: "EXTERNAL_SIDE_EFFECT",
              outcomeHash: "sha256:spoof-receipt",
              receiptProvenance: storedProvenance,
              committedAt: nowIso,
            },
          });

          const manualErr = yield* control
            .execSecretMcp({
              ...baseRequest,
              operationId: manualOpId,
              effectClass: "READ_ONLY",
            })
            .pipe(Effect.flip);
          assert.strictEqual(manualErr._tag, "AuthorityDeniedError");

          const spoofErr = yield* control
            .execSecretMcp({
              ...baseRequest,
              operationId: spoofOpId,
            })
            .pipe(Effect.flip);
          assert.strictEqual(spoofErr._tag, "AuthorityDeniedError");

          const duplicateRecord = yield* control.recordReceipt({
            receipt: {
              ...first.receipt,
              outcomeHash: "sha256:ignored-overwrite",
              receiptProvenance: "ignored:overwrite",
            },
          });
          assert.isFalse(duplicateRecord.recorded);
          assert.deepStrictEqual(duplicateRecord.receipt, first.receipt);

          const adopted = yield* control.reconcileEdge({
            edgeId,
            operationId: manualOpId,
            expectedLeaseGeneration: LeaseGeneration.make(2),
            effectClass: "READ_ONLY",
          });
          assert.strictEqual(adopted.state, "ADOPTED");
          assert.strictEqual(adopted.adoptedReceipt?.receiptProvenance, "manual:receipt");
        }).pipe(Effect.provide(buildControlLayer()));
        assert.strictEqual(execCount, 1);
        assert.strictEqual(consumeCount, 1);

        // Newly revoked target must deny even an otherwise identical replay (both Guard and validateTarget).
        guardAllowed = false;
        const guardRevokedErr = yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          return yield* control.execSecretMcp(baseRequest).pipe(Effect.flip);
        }).pipe(Effect.provide(buildControlLayer()));
        assert.strictEqual(guardRevokedErr._tag, "AuthorityDeniedError");
        assert.strictEqual(execCount, 1);
        assert.strictEqual(consumeCount, 1);

        guardAllowed = true;
        targetValid = false;
        const targetRevokedErr = yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          return yield* control.execSecretMcp(baseRequest).pipe(Effect.flip);
        }).pipe(Effect.provide(buildControlLayer()));
        assert.strictEqual(targetRevokedErr._tag, "AuthorityDeniedError");
        assert.strictEqual(execCount, 1);
        assert.strictEqual(consumeCount, 1);

        targetValid = true;
        const restoredReplay = yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          return yield* control.execSecretMcp(baseRequest);
        }).pipe(Effect.provide(buildControlLayer()));
        assert.deepStrictEqual(restoredReplay.receipt, first.receipt);
        assert.strictEqual(execCount, 1);
        assert.strictEqual(consumeCount, 1);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "execSecretMcp fails closed on insert conflict against a mismatched or non-exec persisted receipt",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const parentId = ThreadId.make("thread-harden-conflict-parent");
        const childId = ThreadId.make("thread-harden-conflict-child");
        const edgeId = ParentEdgeId.make("edge-harden-conflict");
        const refA = SecretRef.make("secret-ref:1234567890abcdef1234567890abcdef");
        const refB = SecretRef.make("secret-ref:fedcba0987654321fedcba0987654321");

        yield* seedEdge({
          edgeId,
          parentThreadId: parentId,
          childThreadId: childId,
        });

        const sharedDeps = Layer.mergeAll(
          Layer.succeed(SqlClient.SqlClient, sql),
          makeAllowGuardLayer(),
          makeSyntheticSecretRequestsLayer(),
        );

        // Case 1: Concurrent recordReceipt wins insert while execSecretMcp is mid-execution.
        const manualEntered = yield* Deferred.make<void>();
        const releaseManual = yield* Deferred.make<void>();
        const opManualConflict = OperationId.make("op-harden-conflict-manual");
        const layerManualRace = ControlService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              sharedDeps,
              makeTestSecretMcpExecutorLayer((input) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(manualEntered, undefined);
                  yield* Deferred.await(releaseManual);
                  return {
                    output: JSON.stringify({ op: input.operationId, ok: true }),
                    provenance: `stdio-mcp:${input.serverName}:${input.toolName}`,
                  };
                }),
              ),
            ),
          ),
        );
        const layerOtherProcess = ControlService.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(sharedDeps, makeTestSecretMcpExecutorLayer())),
        );

        const manualRaceFiber = yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          return yield* control.execSecretMcp({
            threadId: childId,
            serverName: "vault-stdio",
            toolName: "read_release_tag",
            secretRefs: [refA],
            operationId: opManualConflict,
            effectClass: "READ_ONLY",
          });
        }).pipe(Effect.provide(layerManualRace), Effect.flip, Effect.forkScoped);

        yield* Deferred.await(manualEntered);
        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          yield* control.recordReceipt({
            receipt: {
              operationId: opManualConflict,
              threadId: childId,
              leaseGeneration: LeaseGeneration.make(1),
              effectClass: "READ_ONLY",
              outcomeHash: "sha256:manual-winner",
              receiptProvenance: "manual:winner",
              committedAt: DateTime.formatIso(yield* DateTime.now),
            },
          });
        }).pipe(Effect.provide(layerOtherProcess));
        yield* Deferred.succeed(releaseManual, undefined);

        const manualConflictErr = yield* Fiber.join(manualRaceFiber);
        assert.strictEqual(manualConflictErr._tag, "AuthorityDeniedError");

        // Case 2: Concurrent mismatched execSecretMcp from another instance wins insert first.
        const execEntered = yield* Deferred.make<void>();
        const releaseExec = yield* Deferred.make<void>();
        const opExecConflict = OperationId.make("op-harden-conflict-exec");
        const layerExecRace = ControlService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              sharedDeps,
              makeTestSecretMcpExecutorLayer((input) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(execEntered, undefined);
                  yield* Deferred.await(releaseExec);
                  return {
                    output: JSON.stringify({ op: input.operationId, tool: input.toolName }),
                    provenance: `stdio-mcp:${input.serverName}:${input.toolName}`,
                  };
                }),
              ),
            ),
          ),
        );

        const execRaceFiber = yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          return yield* control.execSecretMcp({
            threadId: childId,
            serverName: "vault-stdio",
            toolName: "read_release_tag",
            secretRefs: [refA],
            operationId: opExecConflict,
            effectClass: "READ_ONLY",
          });
        }).pipe(Effect.provide(layerExecRace), Effect.flip, Effect.forkScoped);

        yield* Deferred.await(execEntered);
        const winningExec = yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          return yield* control.execSecretMcp({
            threadId: childId,
            serverName: "vault-stdio",
            toolName: "other_release_tool",
            secretRefs: [refB],
            operationId: opExecConflict,
            effectClass: "READ_ONLY",
          });
        }).pipe(Effect.provide(layerOtherProcess));
        yield* Deferred.succeed(releaseExec, undefined);

        const execConflictErr = yield* Fiber.join(execRaceFiber);
        assert.strictEqual(execConflictErr._tag, "AuthorityDeniedError");
        assert.strictEqual(
          winningExec.receipt.receiptProvenance,
          "stdio-mcp:vault-stdio:other_release_tool",
        );
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "execSecretMcp with real stateful Guard keeps ordinary calls single-use, lets verified receipt reads replay without spending approvals, and denies on revocation or policy drift",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("project-harden-real-guard");
        const parentId = ThreadId.make("thread-harden-real-guard-parent");
        const childId = ThreadId.make("thread-harden-real-guard-child");
        const edgeId = ParentEdgeId.make("edge-harden-real-guard");
        const ref1 = SecretRef.make("secret-ref:10101010101010101010101010101010");
        const ref2 = SecretRef.make("secret-ref:20202020202020202020202020202020");
        const ref3 = SecretRef.make("secret-ref:30303030303030303030303030303030");
        const ref4 = SecretRef.make("secret-ref:40404040404040404040404040404040");
        const ref5 = SecretRef.make("secret-ref:50505050505050505050505050505050");

        const availableSecrets = new Map<SecretRef, string>([
          [ref1, "real-guard-secret-1"],
          [ref2, "real-guard-secret-2"],
          [ref3, "real-guard-secret-3"],
          [ref4, "real-guard-secret-4"],
          [ref5, "real-guard-secret-5"],
        ]);
        let consumeCount = 0;
        let execCount = 0;
        let validateTargetCount = 0;
        let targetValid = true;

        const secretRequestsLayer = Layer.succeed(
          SecretRequests.SecretRequests,
          SecretRequests.SecretRequests.of({
            answer: () => Effect.void,
            savedRef: () => Effect.succeedNone,
            consume: ({ ref, projectId: reqProjectId }) =>
              Effect.suspend(() => {
                const value = reqProjectId === projectId ? availableSecrets.get(ref) : undefined;
                if (value === undefined) {
                  return Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }));
                }
                availableSecrets.delete(ref);
                consumeCount += 1;
                return Effect.succeed(value);
              }),
            consumeMany: ({ refs, projectId: reqProjectId }) =>
              Effect.suspend(() => {
                const resolved = new Map<SecretRef, string>();
                for (const ref of refs) {
                  const value = reqProjectId === projectId ? availableSecrets.get(ref) : undefined;
                  if (value === undefined) {
                    return Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }));
                  }
                  resolved.set(ref, value);
                }
                for (const ref of refs) {
                  availableSecrets.delete(ref);
                }
                consumeCount += 1;
                return Effect.succeed(resolved);
              }),
            saveToFile: () => Effect.fail(new SecretRequestError({ reason: "not_a_file_request" })),
            savePasted: () => Effect.fail(new SecretRequestError({ reason: "store_failed" })),
          }),
        );

        const executorLayer = Layer.succeed(
          ControlService.SecretMcpExecutor,
          ControlService.SecretMcpExecutor.of({
            validateTarget: (input) =>
              Effect.suspend(() => {
                validateTargetCount += 1;
                return targetValid
                  ? Effect.void
                  : Effect.fail(
                      new AuthorityDeniedError({
                        action: "secrets_access",
                        reason: "Target MCP server is no longer authorized.",
                        threadId: input.threadId,
                      }),
                    );
              }),
            execute: (input) =>
              Effect.suspend(() => {
                execCount += 1;
                return Effect.succeed({
                  output: JSON.stringify({
                    op: input.operationId,
                    server: input.serverName,
                    tool: input.toolName,
                  }),
                  provenance: `stdio-mcp:${input.serverName}:${input.toolName}`,
                });
              }),
          }),
        );

        const persistenceLayer = Layer.mergeAll(ProjectionStore.layer, ProjectStore.layer).pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );
        const guardLayer = Guard.layer.pipe(
          Layer.provideMerge(persistenceLayer),
          Layer.provide(Layer.succeed(HostProcess.Environment, {})),
          Layer.provideMerge(ServerConfig.layerTest("/tmp", { prefix: "t3-phase2-real-guard-" })),
          Layer.provideMerge(NodeServices.layer),
          Layer.provide(NodeCrypto.layer),
        );
        const fullLayer = ControlService.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(guardLayer, executorLayer, secretRequestsLayer)),
        );

        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const guard = yield* Guard.Guard;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const config = yield* ServerConfig.ServerConfig;
          const now = yield* DateTime.now;
          const guardPath = path.join(path.dirname(config.settingsPath), "guard.json");
          let mtimeSec = 20_000;
          const writeGuardPolicy = Effect.fnUntraced(function* (text: string) {
            yield* fileSystem.writeFileString(guardPath, text);
            mtimeSec += 10;
            yield* fileSystem.utimes(guardPath, mtimeSec, mtimeSec);
          });

          const approveTarget = (serverName: string, toolName: string, turn: string) =>
            Effect.gen(function* () {
              const call: GuardCall = {
                kind: "mcp",
                tool: `mcp__${serverName}__${toolName}`,
                mcpServer: serverName,
                mcpTool: toolName,
                mcpArguments: {},
                raw: {},
              };
              const asked = yield* guard.check({
                threadId: childId,
                provider: "test",
                call,
                turn,
              });
              assert.strictEqual(asked.verdict, "ask");
              const answered = yield* guard.answered({
                threadId: childId,
                provider: "test",
                call,
                decision: asked,
                approved: true,
              });
              assert.strictEqual(answered.verdict, "allow");
            });

          yield* projections.apply({
            id: EventId.make("evt-harden-real-guard-thread"),
            type: "thread.created",
            threadId: childId,
            occurredAt: now,
            payload: {
              id: childId,
              projectId,
              title: "Real Guard Hardening Child",
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "test-model",
              },
              runtimeMode: "auto-accept-edits",
              interactionMode: "default",
              branch: null,
              worktreePath: "/repo/apps/server",
              createdBy: "agent",
              creationSource: "mcp",
              activeProviderThreadId: null,
              lineage: {
                rootThreadId: childId,
                parentThreadId: null,
                relationshipToParent: null,
              },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });

          yield* seedEdge({
            edgeId,
            parentThreadId: parentId,
            childThreadId: childId,
            projectId,
          });

          const askPolicy: GuardFile = {
            version: 1,
            rules: [
              {
                id: "vault-ask",
                verdict: "ask",
                reason: "Approve vault read.",
                match: { mcpTool: "^vault-stdio/read_release_tag$" },
              },
            ],
          };
          yield* writeGuardPolicy(JSON.stringify(askPolicy));

          const op1 = {
            threadId: childId,
            serverName: "vault-stdio",
            toolName: "read_release_tag",
            secretRefs: [ref1],
            operationId: OperationId.make("op-real-guard-1"),
            effectClass: "EXTERNAL_SIDE_EFFECT" as const,
          };
          const op2 = {
            ...op1,
            secretRefs: [ref2],
            operationId: OperationId.make("op-real-guard-2"),
          };
          const op3 = {
            ...op1,
            secretRefs: [ref3],
            operationId: OperationId.make("op-real-guard-3"),
          };

          // Without approval, initial execution is denied without consuming secrets or executing.
          const unapprovedErr = yield* control.execSecretMcp(op1).pipe(Effect.flip);
          assert.strictEqual(unapprovedErr._tag, "AuthorityDeniedError");
          assert.strictEqual(execCount, 0);
          assert.strictEqual(consumeCount, 0);

          // Single approval authorizes op1 once.
          yield* approveTarget("vault-stdio", "read_release_tag", "run-1");
          const first = yield* control.execSecretMcp(op1);
          assert.strictEqual(execCount, 1);
          assert.strictEqual(consumeCount, 1);

          // A second distinct ordinary call cannot reuse op1's one-time approval.
          const secondOrdinaryErr = yield* control.execSecretMcp(op2).pipe(Effect.flip);
          assert.strictEqual(secondOrdinaryErr._tag, "AuthorityDeniedError");
          assert.strictEqual(execCount, 1);
          assert.strictEqual(consumeCount, 1);

          // Grant a fresh approval for op2; mismatched receipt replay rejects before validateTarget
          // and valid receipt replay of op1 does not consume op2's pending approval.
          yield* approveTarget("vault-stdio", "read_release_tag", "run-1");
          const validateBeforeMismatch = validateTargetCount;
          const mismatchErr = yield* control
            .execSecretMcp({ ...op1, secretRefs: [ref2] })
            .pipe(Effect.flip);
          assert.strictEqual(mismatchErr._tag, "AuthorityDeniedError");
          assert.strictEqual(validateTargetCount, validateBeforeMismatch);

          const replayed1 = yield* control.execSecretMcp(op1);
          const replayed2 = yield* control.execSecretMcp(op1);
          assert.deepStrictEqual(replayed1.receipt, first.receipt);
          assert.deepStrictEqual(replayed2.receipt, first.receipt);
          assert.strictEqual(execCount, 1);
          assert.strictEqual(consumeCount, 1);

          // op2 still has its untouched approval and executes once; op3 without approval is denied.
          const second = yield* control.execSecretMcp(op2);
          assert.strictEqual(second.operationId, op2.operationId);
          assert.strictEqual(execCount, 2);
          assert.strictEqual(consumeCount, 2);

          const thirdErr = yield* control.execSecretMcp(op3).pipe(Effect.flip);
          assert.strictEqual(thirdErr._tag, "AuthorityDeniedError");
          assert.strictEqual(execCount, 2);
          assert.strictEqual(consumeCount, 2);

          // Broken policy denies receipt replay even when lastGood was loaded.
          yield* writeGuardPolicy("{");
          const brokenErr = yield* control.execSecretMcp(op1).pipe(Effect.flip);
          assert.strictEqual(brokenErr._tag, "AuthorityDeniedError");
          const brokenNew = yield* control
            .execSecretMcp({ ...op3, toolName: "read_status" })
            .pipe(Effect.flip);
          assert.strictEqual(brokenNew._tag, "AuthorityDeniedError");
          assert.strictEqual(consumeCount, 2);
          assert.strictEqual(execCount, 2);

          // Explicit revocation denies receipt replay.
          yield* writeGuardPolicy(
            JSON.stringify({
              version: 1,
              rules: [
                {
                  id: "vault-deny",
                  verdict: "deny",
                  reason: "Vault access revoked.",
                  match: { mcpTool: "^vault-stdio/read_release_tag$" },
                },
              ],
            } satisfies GuardFile),
          );
          const revokedErr = yield* control.execSecretMcp(op1).pipe(Effect.flip);
          assert.strictEqual(revokedErr._tag, "AuthorityDeniedError");
          assert.strictEqual(execCount, 2);

          // A previously allowed receipt is denied when a newly required ask is added,
          // and fails closed without stealing a fresh approval meant for a new request.
          yield* writeGuardPolicy(JSON.stringify({ version: 1 } satisfies GuardFile));
          const opAllow = {
            threadId: childId,
            serverName: "vault-stdio",
            toolName: "read_status",
            secretRefs: [ref4],
            operationId: OperationId.make("op-real-guard-allow-1"),
            effectClass: "READ_ONLY" as const,
          };
          const opAllow2 = {
            ...opAllow,
            secretRefs: [ref5],
            operationId: OperationId.make("op-real-guard-allow-2"),
          };
          const allowedFirst = yield* control.execSecretMcp(opAllow);
          assert.strictEqual(execCount, 3);
          assert.strictEqual(consumeCount, 3);
          assert.deepStrictEqual(
            (yield* control.execSecretMcp(opAllow)).receipt,
            allowedFirst.receipt,
          );
          assert.strictEqual(execCount, 3);

          yield* writeGuardPolicy(
            JSON.stringify({
              version: 1,
              rules: [
                {
                  id: "status-newly-ask",
                  verdict: "ask",
                  reason: "Status now requires approval.",
                  match: { mcpTool: "^vault-stdio/read_status$" },
                },
              ],
            } satisfies GuardFile),
          );
          const newlyAskErr = yield* control.execSecretMcp(opAllow).pipe(Effect.flip);
          assert.strictEqual(newlyAskErr._tag, "AuthorityDeniedError");

          yield* approveTarget("vault-stdio", "read_status", "run-2");
          const oldReceiptStillDenied = yield* control.execSecretMcp(opAllow).pipe(Effect.flip);
          assert.strictEqual(oldReceiptStillDenied._tag, "AuthorityDeniedError");
          const newApproved = yield* control.execSecretMcp(opAllow2);
          assert.strictEqual(newApproved.operationId, opAllow2.operationId);
          assert.strictEqual(execCount, 4);
          assert.strictEqual(consumeCount, 4);

          // Target revocation via validateTarget also denies an otherwise allowed replay.
          yield* writeGuardPolicy(JSON.stringify({ version: 1 } satisfies GuardFile));
          targetValid = false;
          const targetRevokedErr = yield* control.execSecretMcp(opAllow).pipe(Effect.flip);
          assert.strictEqual(targetRevokedErr._tag, "AuthorityDeniedError");
          assert.strictEqual(execCount, 4);
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "listReviewEdges returns only live same-project unresolved direct children without leaks or state mutation",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const control = yield* ControlService.TaskControlService;
        const projectA = ProjectId.make("project-review-edges-a");
        const projectB = ProjectId.make("project-review-edges-b");
        const parentA = ThreadId.make("thread-review-parent-a");
        const parentB = ThreadId.make("thread-review-parent-b");

        const seedThreadRow = Effect.fnUntraced(function* (input: {
          readonly threadId: ThreadId;
          readonly projectId: ProjectId;
          readonly archivedAt?: string | null;
          readonly deletedAt?: string | null;
          readonly payloadJson?: string;
        }) {
          const ts = "2026-12-16T12:00:00.000Z";
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id,
              project_id,
              title,
              default_provider,
              runtime_mode,
              interaction_mode,
              active_provider_thread_id,
              created_at,
              updated_at,
              archived_at,
              deleted_at,
              payload_json
            ) VALUES (
              ${input.threadId},
              ${input.projectId},
              ${`Thread ${input.threadId}`},
              'codex',
              'auto-accept-edits',
              'default',
              NULL,
              ${ts},
              ${ts},
              ${input.archivedAt ?? null},
              ${input.deletedAt ?? null},
              ${input.payloadJson ?? JSON.stringify({ id: input.threadId, projectId: input.projectId, archivedAt: input.archivedAt ?? null, deletedAt: input.deletedAt ?? null })}
            )
          `;
        });

        const seedTimedEdge = Effect.fnUntraced(function* (input: {
          readonly edgeId: ParentEdgeId;
          readonly parentThreadId: ThreadId;
          readonly childThreadId: ThreadId;
          readonly leaseGeneration: number;
          readonly state: ParentEdgeState;
          readonly updatedAt: string;
        }) {
          const authority: EffectiveAuthority = {
            explicitWorkspaceGrants: ["/repo/apps/server"],
            activeGuardPolicy: "allow",
            childCeiling: "auto-accept-edits",
            worktreeLease: "/repo/apps/server",
            leaseGeneration: LeaseGeneration.make(input.leaseGeneration),
            fullAccessNeverGrantsApproval: true,
            deniedOwnerOnlyActions: [...ALL_OWNER_ONLY_ACTIONS],
          };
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
              ${input.edgeId},
              ${input.parentThreadId},
              ${input.childThreadId},
              ${input.leaseGeneration},
              ${input.state},
              ${encodeAuthority(authority)},
              ${input.updatedAt}
            )
          `;
        });

        yield* seedThreadRow({ threadId: parentA, projectId: projectA });
        yield* seedThreadRow({ threadId: parentB, projectId: projectA });

        // Live unresolved children of parentA (must be returned).
        const childUnknown = ThreadId.make("thread-review-child-unknown");
        const childReconcile = ThreadId.make("thread-review-child-reconcile");
        const childHuman = ThreadId.make("thread-review-child-human");
        yield* seedThreadRow({ threadId: childUnknown, projectId: projectA });
        yield* seedThreadRow({ threadId: childReconcile, projectId: projectA });
        yield* seedThreadRow({ threadId: childHuman, projectId: projectA });

        const edgeUnknown = ParentEdgeId.make("edge-review-unknown");
        const edgeReconcile = ParentEdgeId.make("edge-review-reconcile");
        const edgeHuman = ParentEdgeId.make("edge-review-human");
        yield* seedTimedEdge({
          edgeId: edgeUnknown,
          parentThreadId: parentA,
          childThreadId: childUnknown,
          leaseGeneration: 2,
          state: "UNKNOWN",
          updatedAt: "2026-12-16T12:01:00.000Z",
        });
        yield* seedTimedEdge({
          edgeId: edgeReconcile,
          parentThreadId: parentA,
          childThreadId: childReconcile,
          leaseGeneration: 3,
          state: "RECONCILE",
          updatedAt: "2026-12-16T12:03:00.000Z",
        });
        yield* seedTimedEdge({
          edgeId: edgeHuman,
          parentThreadId: parentA,
          childThreadId: childHuman,
          leaseGeneration: 4,
          state: "NEEDS_HUMAN_RECONCILE",
          updatedAt: "2026-12-16T12:02:00.000Z",
        });

        // Resolved/non-review edge states for parentA (must be excluded).
        for (const state of [
          "ACTIVE",
          "ADOPTED",
          "RETRY_FENCED",
          "COMPLETED",
          "CANCELLED",
        ] as const) {
          const childId = ThreadId.make(`thread-review-nonreview-${state.toLowerCase()}`);
          yield* seedThreadRow({ threadId: childId, projectId: projectA });
          yield* seedTimedEdge({
            edgeId: ParentEdgeId.make(`edge-review-nonreview-${state.toLowerCase()}`),
            parentThreadId: parentA,
            childThreadId: childId,
            leaseGeneration: 5,
            state,
            updatedAt: "2026-12-16T12:10:00.000Z",
          });
        }

        // Archived, deleted, other-project, payload-mismatched, lineage-mismatched, malformed, and orphan children (all excluded).
        const archivedChild = ThreadId.make("thread-review-child-archived");
        yield* seedThreadRow({
          threadId: archivedChild,
          projectId: projectA,
          archivedAt: "2026-12-16T12:05:00.000Z",
        });
        yield* seedTimedEdge({
          edgeId: ParentEdgeId.make("edge-review-archived"),
          parentThreadId: parentA,
          childThreadId: archivedChild,
          leaseGeneration: 1,
          state: "UNKNOWN",
          updatedAt: "2026-12-16T12:11:00.000Z",
        });

        const deletedChild = ThreadId.make("thread-review-child-deleted");
        yield* seedThreadRow({
          threadId: deletedChild,
          projectId: projectA,
          deletedAt: "2026-12-16T12:05:00.000Z",
        });
        yield* seedTimedEdge({
          edgeId: ParentEdgeId.make("edge-review-deleted"),
          parentThreadId: parentA,
          childThreadId: deletedChild,
          leaseGeneration: 1,
          state: "RECONCILE",
          updatedAt: "2026-12-16T12:12:00.000Z",
        });

        const otherProjectChild = ThreadId.make("thread-review-child-other-project");
        yield* seedThreadRow({ threadId: otherProjectChild, projectId: projectB });
        yield* seedTimedEdge({
          edgeId: ParentEdgeId.make("edge-review-other-project"),
          parentThreadId: parentA,
          childThreadId: otherProjectChild,
          leaseGeneration: 1,
          state: "NEEDS_HUMAN_RECONCILE",
          updatedAt: "2026-12-16T12:13:00.000Z",
        });

        const payloadMismatchChild = ThreadId.make("thread-review-child-payload-mismatch");
        yield* seedThreadRow({
          threadId: payloadMismatchChild,
          projectId: projectA,
          payloadJson: JSON.stringify({ id: payloadMismatchChild, projectId: projectB }),
        });
        yield* seedTimedEdge({
          edgeId: ParentEdgeId.make("edge-review-payload-mismatch"),
          parentThreadId: parentA,
          childThreadId: payloadMismatchChild,
          leaseGeneration: 1,
          state: "UNKNOWN",
          updatedAt: "2026-12-16T12:14:00.000Z",
        });

        const lineageMismatchChild = ThreadId.make("thread-review-child-lineage-mismatch");
        yield* seedThreadRow({
          threadId: lineageMismatchChild,
          projectId: projectA,
          payloadJson: JSON.stringify({
            id: lineageMismatchChild,
            projectId: projectA,
            lineage: { parentThreadId: parentB },
          }),
        });
        yield* seedTimedEdge({
          edgeId: ParentEdgeId.make("edge-review-lineage-mismatch"),
          parentThreadId: parentA,
          childThreadId: lineageMismatchChild,
          leaseGeneration: 1,
          state: "UNKNOWN",
          updatedAt: "2026-12-16T12:15:00.000Z",
        });

        const malformedChild = ThreadId.make("thread-review-child-malformed");
        yield* seedThreadRow({
          threadId: malformedChild,
          projectId: projectA,
          payloadJson: "{not-json",
        });
        yield* seedTimedEdge({
          edgeId: ParentEdgeId.make("edge-review-malformed"),
          parentThreadId: parentA,
          childThreadId: malformedChild,
          leaseGeneration: 1,
          state: "UNKNOWN",
          updatedAt: "2026-12-16T12:16:00.000Z",
        });

        yield* seedTimedEdge({
          edgeId: ParentEdgeId.make("edge-review-orphan"),
          parentThreadId: parentA,
          childThreadId: ThreadId.make("thread-review-child-missing"),
          leaseGeneration: 1,
          state: "UNKNOWN",
          updatedAt: "2026-12-16T12:17:00.000Z",
        });

        // Unrelated parent's child and parentA's grandchild (both must be excluded for parentA).
        const otherParentChild = ThreadId.make("thread-review-other-parent-child");
        yield* seedThreadRow({ threadId: otherParentChild, projectId: projectA });
        yield* seedTimedEdge({
          edgeId: ParentEdgeId.make("edge-review-other-parent"),
          parentThreadId: parentB,
          childThreadId: otherParentChild,
          leaseGeneration: 9,
          state: "NEEDS_HUMAN_RECONCILE",
          updatedAt: "2026-12-16T12:18:00.000Z",
        });

        const grandchild = ThreadId.make("thread-review-grandchild");
        yield* seedThreadRow({ threadId: grandchild, projectId: projectA });
        yield* seedTimedEdge({
          edgeId: ParentEdgeId.make("edge-review-grandchild"),
          parentThreadId: childUnknown,
          childThreadId: grandchild,
          leaseGeneration: 7,
          state: "UNKNOWN",
          updatedAt: "2026-12-16T12:19:00.000Z",
        });

        const beforeSnapshot = yield* sql<{
          readonly edge_id: string;
          readonly lease_generation: number;
          readonly state: string;
          readonly authority_json: string;
          readonly updated_at: string;
        }>`
          SELECT edge_id, lease_generation, state, authority_json, updated_at
          FROM phase2_parent_edges
          ORDER BY edge_id ASC
        `;

        const result = yield* control.listReviewEdges({ threadId: parentA });
        assert.deepStrictEqual(result, {
          edges: [
            {
              edgeId: edgeReconcile,
              childThreadId: childReconcile,
              expectedLeaseGeneration: LeaseGeneration.make(3),
              state: "RECONCILE",
            },
            {
              edgeId: edgeHuman,
              childThreadId: childHuman,
              expectedLeaseGeneration: LeaseGeneration.make(4),
              state: "NEEDS_HUMAN_RECONCILE",
            },
            {
              edgeId: edgeUnknown,
              childThreadId: childUnknown,
              expectedLeaseGeneration: LeaseGeneration.make(2),
              state: "UNKNOWN",
            },
          ],
        });

        for (const edge of result.edges) {
          assert.deepStrictEqual(Object.keys(edge).toSorted(), [
            "childThreadId",
            "edgeId",
            "expectedLeaseGeneration",
            "state",
          ]);
        }

        // Unrelated live thread with no unresolved direct children gets an empty list, never parentA's edges.
        const leafResult = yield* control.listReviewEdges({ threadId: childHuman });
        assert.deepStrictEqual(leafResult, { edges: [] });

        // Read must not mutate any persisted edge row, lease generation, or paused NEEDS_HUMAN_RECONCILE state.
        const afterSnapshot = yield* sql<{
          readonly edge_id: string;
          readonly lease_generation: number;
          readonly state: string;
          readonly authority_json: string;
          readonly updated_at: string;
        }>`
          SELECT edge_id, lease_generation, state, authority_json, updated_at
          FROM phase2_parent_edges
          ORDER BY edge_id ASC
        `;
        assert.deepStrictEqual(afterSnapshot, beforeSnapshot);
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "listReviewEdges caps results at 20 with deterministic ordering and denies missing, archived, deleted, or mismatched parents",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const control = yield* ControlService.TaskControlService;
        const projectId = ProjectId.make("project-review-cap");
        const parentId = ThreadId.make("thread-review-cap-parent");
        const baseTs = "2026-12-16T12:00:00.000Z";

        const insertThread = Effect.fnUntraced(function* (input: {
          readonly threadId: ThreadId;
          readonly archivedAt?: string | null;
          readonly deletedAt?: string | null;
          readonly payloadJson?: string;
        }) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id,
              project_id,
              title,
              default_provider,
              runtime_mode,
              interaction_mode,
              active_provider_thread_id,
              created_at,
              updated_at,
              archived_at,
              deleted_at,
              payload_json
            ) VALUES (
              ${input.threadId},
              ${projectId},
              ${`Thread ${input.threadId}`},
              'codex',
              'auto-accept-edits',
              'default',
              NULL,
              ${baseTs},
              ${baseTs},
              ${input.archivedAt ?? null},
              ${input.deletedAt ?? null},
              ${input.payloadJson ?? JSON.stringify({ id: input.threadId, projectId, archivedAt: input.archivedAt ?? null, deletedAt: input.deletedAt ?? null })}
            )
          `;
        });

        yield* insertThread({ threadId: parentId });

        const authority: EffectiveAuthority = {
          explicitWorkspaceGrants: ["/repo/apps/server"],
          activeGuardPolicy: "allow",
          childCeiling: "auto-accept-edits",
          worktreeLease: "/repo/apps/server",
          leaseGeneration: LeaseGeneration.make(1),
          fullAccessNeverGrantsApproval: true,
          deniedOwnerOnlyActions: [...ALL_OWNER_ONLY_ACTIONS],
        };
        const encodedAuthority = encodeAuthority(authority);

        // Seed 25 unresolved edges with intentional timestamp ties to verify deterministic (updated_at DESC, edge_id ASC) ordering.
        const seeded: Array<{ readonly edgeId: ParentEdgeId; readonly updatedAt: string }> = [];
        for (let i = 1; i <= 25; i += 1) {
          const padded = String(i).padStart(2, "0");
          const childId = ThreadId.make(`thread-review-cap-child-${padded}`);
          const edgeId = ParentEdgeId.make(`edge-review-cap-${padded}`);
          const second = String(Math.floor((i - 1) / 3)).padStart(2, "0");
          const updatedAt = `2026-12-16T12:00:${second}.000Z`;
          const state =
            i % 3 === 0 ? "NEEDS_HUMAN_RECONCILE" : i % 2 === 0 ? "RECONCILE" : "UNKNOWN";
          yield* insertThread({ threadId: childId });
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
              ${parentId},
              ${childId},
              ${i},
              ${state},
              ${encodedAuthority},
              ${updatedAt}
            )
          `;
          seeded.push({ edgeId, updatedAt });
        }

        const expectedEdgeIds = [...seeded]
          .sort((a, b) =>
            a.updatedAt === b.updatedAt
              ? a.edgeId < b.edgeId
                ? -1
                : a.edgeId > b.edgeId
                  ? 1
                  : 0
              : a.updatedAt > b.updatedAt
                ? -1
                : 1,
          )
          .slice(0, 20)
          .map((entry) => entry.edgeId);

        const firstRead = yield* control.listReviewEdges({ threadId: parentId });
        const secondRead = yield* control.listReviewEdges({ threadId: parentId });
        assert.strictEqual(firstRead.edges.length, 20);
        assert.deepStrictEqual(
          firstRead.edges.map((edge) => edge.edgeId),
          expectedEdgeIds,
        );
        assert.deepStrictEqual(secondRead, firstRead);

        // Missing, archived, deleted, payload-mismatched, and malformed parent threads must fail closed.
        const archivedParent = ThreadId.make("thread-review-parent-archived");
        const deletedParent = ThreadId.make("thread-review-parent-deleted");
        const mismatchParent = ThreadId.make("thread-review-parent-mismatch");
        const malformedParent = ThreadId.make("thread-review-parent-malformed");
        yield* insertThread({ threadId: archivedParent, archivedAt: baseTs });
        yield* insertThread({ threadId: deletedParent, deletedAt: baseTs });
        yield* insertThread({
          threadId: mismatchParent,
          payloadJson: JSON.stringify({
            id: mismatchParent,
            projectId: ProjectId.make("project-other"),
          }),
        });
        yield* insertThread({ threadId: malformedParent, payloadJson: "{broken" });

        for (const deniedParent of [
          ThreadId.make("thread-review-parent-nonexistent"),
          archivedParent,
          deletedParent,
          mismatchParent,
          malformedParent,
        ]) {
          const err = yield* control.listReviewEdges({ threadId: deniedParent }).pipe(Effect.flip);
          assert.strictEqual(err._tag, "AuthorityDeniedError");
        }
      }).pipe(Effect.provide(makeControlLayer())),
  );
});
