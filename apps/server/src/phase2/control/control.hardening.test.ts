import { assert, describe, it } from "@effect/vitest";
import {
  EffectiveAuthority,
  LeaseGeneration,
  OperationId,
  type OwnerOnlyAction,
  ParentEdgeId,
  type ParentEdgeState,
  RuntimeRequestId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ControlService from "./service.ts";

const ALL_OWNER_ONLY_ACTIONS: ReadonlyArray<OwnerOnlyAction> = [
  "live_deploy_restart",
  "git_push_pr",
  "external_send",
  "destructive_host_db",
  "secrets_access",
  "unauthorized_gpt_astra_spawn",
];

const encodeAuthority = Schema.encodeSync(Schema.fromJsonString(EffectiveAuthority));

const makeControlLayer = () =>
  ControlService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const seedEdge = Effect.fnUntraced(function* (input: {
  readonly edgeId: ParentEdgeId;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly leaseGeneration?: number;
  readonly state?: ParentEdgeState;
  readonly childCeiling?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const leaseGeneration = input.leaseGeneration ?? 1;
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
      ${DateTime.formatIso(yield* DateTime.now)}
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
          ["pacman -Syu", "destructive_host_db"],
          ["cryptsetup luksOpen /dev/nvme0n1p2 root", "destructive_host_db"],
          ["spawn gpt-5 worker", "unauthorized_gpt_astra_spawn"],
          ["launch astra subagent", "unauthorized_gpt_astra_spawn"],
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
      }).pipe(Effect.provide(makeControlLayer())),
  );
});
