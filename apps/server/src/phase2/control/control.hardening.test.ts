import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  EffectiveAuthority,
  LeaseGeneration,
  OperationId,
  type OperationReceipt,
  type OwnerOnlyAction,
  ParentEdgeId,
  type ParentEdgeState,
} from "@t3tools/contracts/phase2/control";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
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

const DEFAULT_HARDENING_PROJECT_ID = ProjectId.make("project-harden-control");

const seedReceipt = Effect.fnUntraced(function* (receipt: OperationReceipt) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO phase2_operation_receipts ${sql.insert({
      operation_id: receipt.operationId,
      thread_id: receipt.threadId,
      lease_generation: receipt.leaseGeneration,
      effect_class: receipt.effectClass,
      outcome_hash: receipt.outcomeHash,
      provenance_json: JSON.stringify(receipt.receiptProvenance),
      committed_at: receipt.committedAt,
    })}
  `;
});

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
        yield* seedReceipt({
          operationId: foreignOp,
          threadId: foreignThreadId,
          leaseGeneration: LeaseGeneration.make(2),
          effectClass: "EXTERNAL_SIDE_EFFECT",
          outcomeHash: "sha256:foreign-receipt",
          receiptProvenance: "mcp:foreign",
          committedAt: DateTime.formatIso(yield* DateTime.now),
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
        yield* seedReceipt({
          operationId: staleGenOp,
          threadId: childId,
          leaseGeneration: LeaseGeneration.make(1),
          effectClass: "READ_ONLY",
          outcomeHash: "sha256:stale-gen-receipt",
          receiptProvenance: "mcp:stale",
          committedAt: DateTime.formatIso(yield* DateTime.now),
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

        // Before worktree materialization, approval fails closed.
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

        // Once materialized, approve_scoped binds cleanly to the child's worktree.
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
            const overriddenBase = Layer.mergeAll(base, gitStubLayer, threadLaunchStubLayer);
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
    "resolving edge authority always intersects with live ancestor edges, rejects inactive ancestors, and bounds cycles",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const sql = yield* SqlClient.SqlClient;
        const grandparentId = ThreadId.make("thread-chain-gp");
        const parentId = ThreadId.make("thread-chain-p");
        const grandchildId = ThreadId.make("thread-chain-gc");
        const newChildId = ThreadId.make("thread-chain-gc-new");

        yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-chain-gp-p"),
          parentThreadId: grandparentId,
          childThreadId: parentId,
          explicitWorkspaceGrants: ["/repo"],
          worktreeLease: "/repo",
          childCeiling: "auto",
          activeGuardPolicy: "allow",
        });
        yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-chain-p-gc"),
          parentThreadId: parentId,
          childThreadId: grandchildId,
          explicitWorkspaceGrants: ["/repo"],
          worktreeLease: "/repo",
          childCeiling: "auto",
          activeGuardPolicy: "allow",
        });

        // Narrowing A->B after B->C is registered must immediately constrain B->C.
        yield* control.respondApproval({
          parentThreadId: grandparentId,
          childThreadId: parentId,
          requestId: RuntimeRequestId.make("req-chain-narrow-parent"),
          decision: "narrow",
          narrowedScope: "/repo/safe",
        });
        const escapeErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: grandchildId,
            requestId: RuntimeRequestId.make("req-chain-gc-escape"),
            decision: "narrow",
            narrowedScope: "/repo/outside-safe",
          })
          .pipe(Effect.flip);
        assert.strictEqual(escapeErr._tag, "AuthorityDeniedError");

        const insideOk = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: grandchildId,
          requestId: RuntimeRequestId.make("req-chain-gc-inside"),
          decision: "narrow",
          narrowedScope: "/repo/safe/sub",
        });
        assert.deepStrictEqual(insideOk.effectiveAuthority.explicitWorkspaceGrants, [
          "/repo/safe/sub",
        ]);

        // Parking A->B in NEEDS_HUMAN_RECONCILE must block both B->C approval and new B->D registration.
        const parked = yield* control.reconcileEdge({
          edgeId: ParentEdgeId.make("edge-chain-gp-p"),
          expectedLeaseGeneration: LeaseGeneration.make(1),
          effectClass: "EXTERNAL_SIDE_EFFECT",
        });
        assert.strictEqual(parked.state, "NEEDS_HUMAN_RECONCILE");

        const inactiveApproveErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: grandchildId,
            requestId: RuntimeRequestId.make("req-chain-inactive-approve"),
            decision: "approve_scoped",
          })
          .pipe(Effect.flip);
        assert.strictEqual(inactiveApproveErr._tag, "AuthorityDeniedError");

        const inactiveRegisterErr = yield* control
          .registerParentEdge({
            edgeId: ParentEdgeId.make("edge-chain-p-new"),
            parentThreadId: parentId,
            childThreadId: newChildId,
            explicitWorkspaceGrants: ["/repo/safe"],
            worktreeLease: "/repo",
            childCeiling: "auto",
            activeGuardPolicy: "allow",
          })
          .pipe(Effect.flip);
        assert.strictEqual(inactiveRegisterErr._tag, "AuthorityDeniedError");

        // A cycle in stored parent edges fails closed instead of recursing forever.
        const cycA = ThreadId.make("thread-chain-cyc-a");
        const cycB = ThreadId.make("thread-chain-cyc-b");
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const cycAuthority = encodeAuthority({
          explicitWorkspaceGrants: ["/repo"],
          activeGuardPolicy: "allow",
          childCeiling: "auto",
          worktreeLease: "/repo",
          leaseGeneration: LeaseGeneration.make(1),
          fullAccessNeverGrantsApproval: true,
          deniedOwnerOnlyActions: [...ALL_OWNER_ONLY_ACTIONS],
        });
        yield* sql`
          INSERT INTO phase2_parent_edges (
            edge_id, parent_thread_id, child_thread_id, lease_generation, state, authority_json, updated_at
          ) VALUES
            ('edge-cyc-ab', ${cycA}, ${cycB}, 1, 'ACTIVE', ${cycAuthority}, ${nowIso}),
            ('edge-cyc-ba', ${cycB}, ${cycA}, 1, 'ACTIVE', ${cycAuthority}, ${nowIso})
        `;
        const cycleErr = yield* control
          .respondApproval({
            parentThreadId: cycA,
            childThreadId: cycB,
            requestId: RuntimeRequestId.make("req-chain-cycle"),
            decision: "approve_scoped",
          })
          .pipe(Effect.flip);
        assert.strictEqual(cycleErr._tag, "AuthorityDeniedError");
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "allows decline and escalate_to_owner with a parked grandparent while still refusing scoped approval",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const grandparentId = ThreadId.make("thread-parked-gp");
        const parentId = ThreadId.make("thread-parked-p");
        const childId = ThreadId.make("thread-parked-c");

        yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-parked-gp-p"),
          parentThreadId: grandparentId,
          childThreadId: parentId,
          explicitWorkspaceGrants: ["/repo"],
          worktreeLease: "/repo",
          childCeiling: "auto",
          activeGuardPolicy: "allow",
        });
        yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-parked-p-c"),
          parentThreadId: parentId,
          childThreadId: childId,
          explicitWorkspaceGrants: ["/repo"],
          worktreeLease: "/repo",
          childCeiling: "auto",
          activeGuardPolicy: "allow",
        });

        const parked = yield* control.reconcileEdge({
          edgeId: ParentEdgeId.make("edge-parked-gp-p"),
          expectedLeaseGeneration: LeaseGeneration.make(1),
          effectClass: "EXTERNAL_SIDE_EFFECT",
        });
        assert.strictEqual(parked.state, "NEEDS_HUMAN_RECONCILE");

        const declined = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: childId,
          requestId: RuntimeRequestId.make("req-parked-gp-decline"),
          decision: "decline",
        });
        assert.strictEqual(declined.state, "DECLINED");

        const escalated = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: childId,
          requestId: RuntimeRequestId.make("req-parked-gp-escalate"),
          decision: "escalate_to_owner",
        });
        assert.strictEqual(escalated.state, "ESCALATED_TO_OWNER");

        const approveErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: RuntimeRequestId.make("req-parked-gp-approve"),
            decision: "approve_scoped",
          })
          .pipe(Effect.flip);
        assert.strictEqual(approveErr._tag, "AuthorityDeniedError");

        const narrowErr = yield* control
          .respondApproval({
            parentThreadId: parentId,
            childThreadId: childId,
            requestId: RuntimeRequestId.make("req-parked-gp-narrow"),
            decision: "narrow",
            narrowedScope: "/repo/sub",
          })
          .pipe(Effect.flip);
        assert.strictEqual(narrowErr._tag, "AuthorityDeniedError");
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "refuses a thread as its own parent, and two-step and three-step loops of parents",
    () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;

        // Two-step loop: A -> B followed by B -> A.
        const a = ThreadId.make("thread-loop-2-a");
        const b = ThreadId.make("thread-loop-2-b");
        yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-loop-2-ab"),
          parentThreadId: a,
          childThreadId: b,
          explicitWorkspaceGrants: ["/repo"],
          worktreeLease: "/repo",
          childCeiling: "auto",
          activeGuardPolicy: "allow",
        });
        const twoStepErr = yield* control
          .registerParentEdge({
            edgeId: ParentEdgeId.make("edge-loop-2-ba"),
            parentThreadId: b,
            childThreadId: a,
            explicitWorkspaceGrants: ["/repo"],
            worktreeLease: "/repo",
            childCeiling: "auto",
            activeGuardPolicy: "allow",
          })
          .pipe(Effect.flip);
        assert.strictEqual(twoStepErr._tag, "AuthorityDeniedError");

        // Three-step loop: X -> Y -> Z followed by Z -> X.
        const x = ThreadId.make("thread-loop-3-x");
        const y = ThreadId.make("thread-loop-3-y");
        const z = ThreadId.make("thread-loop-3-z");
        yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-loop-3-xy"),
          parentThreadId: x,
          childThreadId: y,
          explicitWorkspaceGrants: ["/repo"],
          worktreeLease: "/repo",
          childCeiling: "auto",
          activeGuardPolicy: "allow",
        });
        yield* control.registerParentEdge({
          edgeId: ParentEdgeId.make("edge-loop-3-yz"),
          parentThreadId: y,
          childThreadId: z,
          explicitWorkspaceGrants: ["/repo"],
          worktreeLease: "/repo",
          childCeiling: "auto",
          activeGuardPolicy: "allow",
        });
        const threeStepErr = yield* control
          .registerParentEdge({
            edgeId: ParentEdgeId.make("edge-loop-3-zx"),
            parentThreadId: z,
            childThreadId: x,
            explicitWorkspaceGrants: ["/repo"],
            worktreeLease: "/repo",
            childCeiling: "auto",
            activeGuardPolicy: "allow",
          })
          .pipe(Effect.flip);
        assert.strictEqual(threeStepErr._tag, "AuthorityDeniedError");

        const own = ThreadId.make("thread-loop-1");
        const ownErr = yield* control
          .registerParentEdge({
            edgeId: ParentEdgeId.make("edge-loop-1"),
            parentThreadId: own,
            childThreadId: own,
            explicitWorkspaceGrants: ["/repo"],
            worktreeLease: "/repo",
            childCeiling: "auto",
            activeGuardPolicy: "allow",
          })
          .pipe(Effect.flip);
        assert.strictEqual(ownErr._tag, "AuthorityDeniedError");
      }).pipe(Effect.provide(makeControlLayer())),
  );

  it.effect(
    "persists lease CAS and narrowed authority before live dispatch, keeps narrowed grants on dispatch failure, and never widens back concurrent narrows",
    () =>
      Effect.gen(function* () {
        const approveEntered = yield* Deferred.make<void>();
        const releaseApprove = yield* Deferred.make<void>();
        const broadNarrowEntered = yield* Deferred.make<void>();
        const releaseBroadNarrow = yield* Deferred.make<void>();
        const dispatchedRequestIds: Array<RuntimeRequestId> = [];

        const reqApprove = RuntimeRequestId.make("req-race-approve");
        const reqNarrowFirst = RuntimeRequestId.make("req-race-narrow-1");
        const reqBroadNarrow = RuntimeRequestId.make("req-race-broad-narrow");
        const reqDeeperNarrow = RuntimeRequestId.make("req-race-deeper-narrow");
        const reqFailedDispatch = RuntimeRequestId.make("req-race-failed-dispatch");
        const reqParkedBeforeDispatch = RuntimeRequestId.make("req-race-parked");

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
                  if (command.type === "runtime-request.respond") {
                    dispatchedRequestIds.push(command.requestId);
                    if (command.requestId === reqFailedDispatch) {
                      return yield* new Orchestrator.OrchestratorDispatchError({
                        commandId: command.commandId,
                        commandType: command.type,
                        cause: "simulated dispatch failure",
                      });
                    }
                  }
                  const res = yield* real.dispatch(command);
                  if (command.type === "runtime-request.respond") {
                    if (command.requestId === reqApprove) {
                      yield* Deferred.succeed(approveEntered, undefined);
                      yield* Deferred.await(releaseApprove);
                    } else if (command.requestId === reqBroadNarrow) {
                      yield* Deferred.succeed(broadNarrowEntered, undefined);
                      yield* Deferred.await(releaseBroadNarrow);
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
            reqFailedDispatch,
            reqParkedBeforeDispatch,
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

          // 1) Concurrent approve_scoped suspended mid-dispatch must NOT overwrite a concurrent narrow.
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
          assert.deepStrictEqual((yield* readStoredGrants()).explicitWorkspaceGrants, [
            "/repo/apps/server/src",
          ]);

          // 2) Concurrent broader narrow suspended mid-dispatch must NOT overwrite a concurrent deeper narrow.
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
          yield* Fiber.join(broadNarrowFiber);
          assert.deepStrictEqual((yield* readStoredGrants()).explicitWorkspaceGrants, [
            "/repo/apps/server/src/phase2",
          ]);

          // 3) Narrowed authority is persisted before live dispatch and stays persisted if dispatch fails.
          const dispatchFailErr = yield* control
            .respondApproval({
              parentThreadId: parentId,
              childThreadId: childId,
              requestId: reqFailedDispatch,
              decision: "narrow",
              narrowedScope: "/repo/apps/server/src/phase2/control",
            })
            .pipe(Effect.flip);
          assert.strictEqual(dispatchFailErr._tag, "AuthorityDeniedError");
          assert.deepStrictEqual((yield* readStoredGrants()).explicitWorkspaceGrants, [
            "/repo/apps/server/src/phase2/control",
          ]);

          // 4) An inactive edge fails in TX 1 before dispatching any live approval.
          yield* control.reconcileEdge({
            edgeId,
            expectedLeaseGeneration: LeaseGeneration.make(1),
            effectClass: "EXTERNAL_SIDE_EFFECT",
          });
          const parkedErr = yield* control
            .respondApproval({
              parentThreadId: parentId,
              childThreadId: childId,
              requestId: reqParkedBeforeDispatch,
              decision: "approve_scoped",
            })
            .pipe(Effect.flip);
          assert.strictEqual(parkedErr._tag, "AuthorityDeniedError");
          assert.isFalse(dispatchedRequestIds.includes(reqParkedBeforeDispatch));
        }).pipe(Effect.scoped, Effect.provide(fullLayer));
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
