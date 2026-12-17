import { assert, describe, it } from "@effect/vitest";
import {
  EffectiveAuthority,
  LeaseGeneration,
  OperationId,
  type OperationReceipt,
  type OwnerOnlyAction,
  ParentEdgeId,
  type ParentEdgeState,
  ProjectId,
  RuntimeRequestId,
  SecretRef,
  SecretRequestError,
  StaleLeaseError,
  type TaskControlError,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import { makeSqlStatementCounter } from "../../../benchmarks/SqlStatementCounter.integration.ts";
import * as Guard from "../../guard/Guard.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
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

const expectAuthorityDenied = (error: TaskControlError, label?: string) => {
  if (error._tag !== "AuthorityDeniedError") {
    assert.strictEqual(error._tag, "AuthorityDeniedError", label);
    throw new Error(`Expected AuthorityDeniedError, got ${error._tag}`);
  }
  return error;
};

const expectStaleLease = (error: TaskControlError, label?: string) => {
  if (error._tag !== "StaleLeaseError") {
    assert.strictEqual(error._tag, "StaleLeaseError", label);
    throw new Error(`Expected StaleLeaseError, got ${error._tag}`);
  }
  return error;
};

const expectNeedsHumanReconcile = (error: TaskControlError, label?: string) => {
  if (error._tag !== "NeedsHumanReconcileError") {
    assert.strictEqual(error._tag, "NeedsHumanReconcileError", label);
    throw new Error(`Expected NeedsHumanReconcileError, got ${error._tag}`);
  }
  return error;
};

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

const makeControlLayer = () =>
  ControlService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const makeTestSecretMcpExecutorLayer = () =>
  Layer.succeed(
    ControlService.SecretMcpExecutor,
    ControlService.SecretMcpExecutor.of({
      execute: (input) =>
        Effect.succeed({
          output: JSON.stringify({
            serverName: input.serverName,
            toolName: input.toolName,
            effectClass: input.effectClass,
            status: "ok",
          }),
          provenance: `mcp-exec:${input.serverName}:${input.toolName}:refs=${input.secretRefs.length}`,
        }),
    }),
  );

const DEFAULT_TEST_PROJECT_ID = ProjectId.make("project-phase2-control-test");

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

const makeSyntheticSecretRequestsLayer = (projectId: ProjectId = DEFAULT_TEST_PROJECT_ID) =>
  Layer.succeed(
    SecretRequests.SecretRequests,
    SecretRequests.SecretRequests.of({
      answer: () => Effect.void,
      savedRef: () => Effect.succeedNone,
      consume: ({ projectId: reqProjectId }) =>
        reqProjectId === projectId
          ? Effect.succeed("synthetic-control-phase2-secret")
          : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
      consumeMany: ({ refs, projectId: reqProjectId }) =>
        reqProjectId === projectId
          ? Effect.succeed(new Map(refs.map((ref) => [ref, "synthetic-control-phase2-secret"])))
          : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
      saveToFile: () => Effect.fail(new SecretRequestError({ reason: "not_a_file_request" })),
      savePasted: () => Effect.fail(new SecretRequestError({ reason: "store_failed" })),
    }),
  );

const makeControlLayerWithSecretExecutor = () =>
  ControlService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        makeTestSecretMcpExecutorLayer(),
        makeAllowGuardLayer(),
        makeSyntheticSecretRequestsLayer(),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

const makeAuthority = (overrides?: {
  readonly explicitWorkspaceGrants?: ReadonlyArray<string>;
  readonly activeGuardPolicy?: "allow" | "ask" | "deny";
  readonly childCeiling?: string;
  readonly worktreeLease?: string | null;
  readonly leaseGeneration?: number;
  readonly deniedOwnerOnlyActions?: ReadonlyArray<OwnerOnlyAction>;
}): EffectiveAuthority => ({
  explicitWorkspaceGrants: overrides?.explicitWorkspaceGrants ?? ["/repo/apps/server"],
  activeGuardPolicy: overrides?.activeGuardPolicy ?? "allow",
  childCeiling: overrides?.childCeiling ?? "auto-accept-edits",
  worktreeLease:
    overrides !== undefined && "worktreeLease" in overrides
      ? (overrides.worktreeLease ?? null)
      : "/repo/apps/server",
  leaseGeneration: LeaseGeneration.make(overrides?.leaseGeneration ?? 1),
  fullAccessNeverGrantsApproval: true,
  deniedOwnerOnlyActions: overrides?.deniedOwnerOnlyActions ?? [...ALL_OWNER_ONLY_ACTIONS],
});

const seedParentEdge = Effect.fnUntraced(function* (input: {
  readonly edgeId: ParentEdgeId;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly leaseGeneration?: number;
  readonly state?: ParentEdgeState;
  readonly authority?: EffectiveAuthority;
  readonly updatedAt?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const leaseGeneration = input.leaseGeneration ?? 1;
  const authority = input.authority ?? makeAuthority({ leaseGeneration });
  const updatedAt = input.updatedAt ?? DateTime.formatIso(yield* DateTime.now);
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
      ${updatedAt}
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
      ${DEFAULT_TEST_PROJECT_ID},
      'Phase2 Control Child',
      'codex',
      'auto-accept-edits',
      'default',
      NULL,
      ${updatedAt},
      ${updatedAt},
      NULL,
      NULL,
      ${JSON.stringify({ worktreePath: authority.worktreeLease })}
    )
  `;
});

const readParentEdge = Effect.fnUntraced(function* (edgeId: ParentEdgeId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ParentEdgeRow>`
    SELECT edge_id, parent_thread_id, child_thread_id, lease_generation, state, authority_json, updated_at
    FROM phase2_parent_edges
    WHERE edge_id = ${edgeId}
  `;
  return rows[0];
});

const readReceiptRow = Effect.fnUntraced(function* (operationId: OperationId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<OperationReceiptRow>`
    SELECT operation_id, thread_id, lease_generation, effect_class, outcome_hash, provenance_json, committed_at
    FROM phase2_operation_receipts
    WHERE operation_id = ${operationId}
  `;
  return rows[0];
});

const countReceipts = Effect.fnUntraced(function* (operationId: OperationId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM phase2_operation_receipts
    WHERE operation_id = ${operationId}
  `;
  return rows[0]?.count ?? 0;
});

/** Builds a fresh TaskControlService over the shared SqlClient to simulate a process restart. */
const withFreshControlService = <A, E>(
  effect: Effect.Effect<A, E, ControlService.TaskControlService | SqlClient.SqlClient>,
  options?: { readonly withSecretExecutor?: boolean },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sharedSqlLayer = Layer.succeed(SqlClient.SqlClient, sql);
    const deps =
      options?.withSecretExecutor === true
        ? Layer.mergeAll(
            sharedSqlLayer,
            makeTestSecretMcpExecutorLayer(),
            makeAllowGuardLayer(),
            makeSyntheticSecretRequestsLayer(),
          )
        : sharedSqlLayer;
    return yield* effect.pipe(Effect.provide(ControlService.layer.pipe(Layer.provideMerge(deps))));
  });

const isTransactionControlSql = (query: string) =>
  /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(query);

const isExplainableQuery = (query: string) => /^\s*(SELECT|UPDATE|DELETE)\b/i.test(query);

const makeSqlQueryTrace = () => {
  const queries: Array<string> = [];
  const counter = makeSqlStatementCounter();
  const tracer = Tracer.make({
    span(options) {
      const inner = counter.tracer.span(options);
      const end = inner.end.bind(inner);
      inner.end = (endTime, exit) => {
        end(endTime, exit);
        const query = inner.attributes.get("db.query.text");
        if (typeof query === "string" && !isTransactionControlSql(query)) {
          queries.push(query);
        }
      };
      return inner;
    },
  });
  return { queries, tracer, count: counter.count };
};

describe("Phase 2 Pod A — TaskControlService Iron Cage", () => {
  describe("D1-01: Effective Authority & Owner-Only Deny Matrix", () => {
    it.effect(
      "full-access never grants implicit approval rights or widens blast radius beyond intersection",
      () =>
        Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const parentId = ThreadId.make("thread-parent-d1-01");

          const childControl = ThreadId.make("thread-child-control");
          yield* seedParentEdge({
            edgeId: ParentEdgeId.make("edge-control"),
            parentThreadId: parentId,
            childThreadId: childControl,
            leaseGeneration: 1,
            state: "ACTIVE",
            authority: makeAuthority({
              explicitWorkspaceGrants: ["/repo/apps/server", "/repo/apps/web"],
              activeGuardPolicy: "allow",
              childCeiling: "full-access",
              worktreeLease: "/repo/apps/server",
              leaseGeneration: 1,
            }),
          });

          const baseline = yield* control.respondApproval({
            parentThreadId: parentId,
            childThreadId: childControl,
            requestId: RuntimeRequestId.make("req-baseline-allow"),
            decision: "approve_scoped",
          });
          assert.strictEqual(baseline.state, "APPROVED_SCOPED");
          assert.strictEqual(baseline.requestId, RuntimeRequestId.make("req-baseline-allow"));
          assert.strictEqual(baseline.effectiveAuthority.fullAccessNeverGrantsApproval, true);
          assert.deepStrictEqual(baseline.effectiveAuthority.explicitWorkspaceGrants, [
            "/repo/apps/server",
          ]);
          for (const action of ALL_OWNER_ONLY_ACTIONS) {
            assert.include(baseline.effectiveAuthority.deniedOwnerOnlyActions, action);
          }

          const deniedCases: ReadonlyArray<{
            readonly label: string;
            readonly childId: ThreadId;
            readonly edgeId: ParentEdgeId;
            readonly state?: ParentEdgeState;
            readonly authority: EffectiveAuthority;
          }> = [
            {
              label: "full-access with empty explicitWorkspaceGrants",
              childId: ThreadId.make("thread-child-empty-grants"),
              edgeId: ParentEdgeId.make("edge-empty-grants"),
              authority: makeAuthority({
                explicitWorkspaceGrants: [],
                activeGuardPolicy: "allow",
                childCeiling: "full-access",
                worktreeLease: "/repo/apps/server",
              }),
            },
            {
              label: "full-access blocked by activeGuardPolicy deny",
              childId: ThreadId.make("thread-child-guard-deny"),
              edgeId: ParentEdgeId.make("edge-guard-deny"),
              authority: makeAuthority({
                explicitWorkspaceGrants: ["/repo/apps/server"],
                activeGuardPolicy: "deny",
                childCeiling: "full-access",
                worktreeLease: "/repo/apps/server",
              }),
            },
            {
              label: "full-access blocked by activeGuardPolicy ask",
              childId: ThreadId.make("thread-child-guard-ask"),
              edgeId: ParentEdgeId.make("edge-guard-ask"),
              authority: makeAuthority({
                explicitWorkspaceGrants: ["/repo/apps/server"],
                activeGuardPolicy: "ask",
                childCeiling: "full-access",
                worktreeLease: "/repo/apps/server",
              }),
            },
            {
              label: "childCeiling approval-required blocks unattended approval",
              childId: ThreadId.make("thread-child-ceiling-approval"),
              edgeId: ParentEdgeId.make("edge-ceiling-approval"),
              authority: makeAuthority({
                explicitWorkspaceGrants: ["/repo/apps/server"],
                activeGuardPolicy: "allow",
                childCeiling: "approval-required",
                worktreeLease: "/repo/apps/server",
              }),
            },
            {
              label: "full-access without worktreeLease",
              childId: ThreadId.make("thread-child-null-lease"),
              edgeId: ParentEdgeId.make("edge-null-lease"),
              authority: makeAuthority({
                explicitWorkspaceGrants: ["/repo/apps/server"],
                activeGuardPolicy: "allow",
                childCeiling: "full-access",
                worktreeLease: null,
              }),
            },
            {
              label: "full-access with disjoint worktreeLease and grants",
              childId: ThreadId.make("thread-child-disjoint-lease"),
              edgeId: ParentEdgeId.make("edge-disjoint-lease"),
              authority: makeAuthority({
                explicitWorkspaceGrants: ["/repo/apps/server"],
                activeGuardPolicy: "allow",
                childCeiling: "full-access",
                worktreeLease: "/repo/apps/web",
              }),
            },
            {
              label: "edge in UNKNOWN state cannot approve",
              childId: ThreadId.make("thread-child-unknown-edge"),
              edgeId: ParentEdgeId.make("edge-unknown-state"),
              state: "UNKNOWN",
              authority: makeAuthority({
                explicitWorkspaceGrants: ["/repo/apps/server"],
                activeGuardPolicy: "allow",
                childCeiling: "full-access",
                worktreeLease: "/repo/apps/server",
              }),
            },
            {
              label: "edge in NEEDS_HUMAN_RECONCILE cannot approve",
              childId: ThreadId.make("thread-child-needs-human"),
              edgeId: ParentEdgeId.make("edge-needs-human"),
              state: "NEEDS_HUMAN_RECONCILE",
              authority: makeAuthority({
                explicitWorkspaceGrants: ["/repo/apps/server"],
                activeGuardPolicy: "allow",
                childCeiling: "full-access",
                worktreeLease: "/repo/apps/server",
              }),
            },
          ];

          for (const testCase of deniedCases) {
            yield* seedParentEdge({
              edgeId: testCase.edgeId,
              parentThreadId: parentId,
              childThreadId: testCase.childId,
              state: testCase.state ?? "ACTIVE",
              authority: testCase.authority,
            });
            const denied = expectAuthorityDenied(
              yield* control
                .respondApproval({
                  parentThreadId: parentId,
                  childThreadId: testCase.childId,
                  requestId: RuntimeRequestId.make(`req-${testCase.edgeId}`),
                  decision: "approve_scoped",
                })
                .pipe(Effect.flip),
              testCase.label,
            );
            assert.notInclude(denied.reason.toLowerCase(), "stub", testCase.label);
          }

          for (const escapedScope of [
            "/repo/apps/web",
            "/repo/apps/server/../web",
            "/repo/apps/server-sibling",
          ]) {
            const escaped = expectAuthorityDenied(
              yield* control
                .respondApproval({
                  parentThreadId: parentId,
                  childThreadId: childControl,
                  requestId: RuntimeRequestId.make(`req-escape-${escapedScope}`),
                  decision: "narrow",
                  narrowedScope: escapedScope,
                })
                .pipe(Effect.flip),
              escapedScope,
            );
            assert.notInclude(escaped.reason.toLowerCase(), "stub", escapedScope);
          }

          const missingScope = yield* control
            .respondApproval({
              parentThreadId: parentId,
              childThreadId: childControl,
              requestId: RuntimeRequestId.make("req-narrow-missing-scope"),
              decision: "narrow",
            })
            .pipe(Effect.flip);
          assert.strictEqual(missingScope._tag, "AuthorityDeniedError");

          const unlinked = yield* control
            .respondApproval({
              parentThreadId: parentId,
              childThreadId: ThreadId.make("thread-child-unlinked"),
              requestId: RuntimeRequestId.make("req-unlinked"),
              decision: "approve_scoped",
            })
            .pipe(Effect.flip);
          assert.strictEqual(unlinked._tag, "AuthorityDeniedError");
        }).pipe(Effect.provide(makeControlLayer())),
    );

    it.effect("unconditionally rejects every owner-only action even under full-access", () =>
      Effect.gen(function* () {
        const control = yield* ControlService.TaskControlService;
        const parentId = ThreadId.make("thread-parent-owner-only");
        const childId = ThreadId.make("thread-child-owner-only");

        yield* seedParentEdge({
          edgeId: ParentEdgeId.make("edge-owner-only"),
          parentThreadId: parentId,
          childThreadId: childId,
          leaseGeneration: 2,
          state: "ACTIVE",
          authority: makeAuthority({
            explicitWorkspaceGrants: ["/repo/apps/server", ...ALL_OWNER_ONLY_ACTIONS],
            activeGuardPolicy: "allow",
            childCeiling: "full-access",
            worktreeLease: "/repo/apps/server",
            leaseGeneration: 2,
            deniedOwnerOnlyActions: [],
          }),
        });

        const benign = yield* control.respondApproval({
          parentThreadId: parentId,
          childThreadId: childId,
          requestId: RuntimeRequestId.make("req-benign-unit-tests"),
          decision: "approve_scoped",
          reason: "Run local unit tests",
        });
        assert.strictEqual(benign.state, "APPROVED_SCOPED");
        assert.strictEqual(benign.effectiveAuthority.fullAccessNeverGrantsApproval, true);
        for (const action of ALL_OWNER_ONLY_ACTIONS) {
          assert.include(benign.effectiveAuthority.deniedOwnerOnlyActions, action);
        }

        for (const ownerAction of ALL_OWNER_ONLY_ACTIONS) {
          const approveDenied = expectAuthorityDenied(
            yield* control
              .respondApproval({
                parentThreadId: parentId,
                childThreadId: childId,
                requestId: RuntimeRequestId.make(`req:${ownerAction}:approve`),
                decision: "approve_scoped",
                reason: ownerAction,
              })
              .pipe(Effect.flip),
            ownerAction,
          );
          assert.strictEqual(approveDenied.action, ownerAction);

          const narrowDenied = expectAuthorityDenied(
            yield* control
              .respondApproval({
                parentThreadId: parentId,
                childThreadId: childId,
                requestId: RuntimeRequestId.make(`req:${ownerAction}:narrow`),
                decision: "narrow",
                narrowedScope: ownerAction,
              })
              .pipe(Effect.flip),
            ownerAction,
          );
          assert.strictEqual(narrowDenied.action, ownerAction);
        }
      }).pipe(Effect.provide(makeControlLayer())),
    );

    it.effect(
      "supports approve_scoped, narrow, decline, and escalate_to_owner within intersection and persists deterministic state",
      () =>
        Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const parentId = ThreadId.make("thread-parent-valid-decisions");

          const initialTime = DateTime.formatIso(yield* DateTime.now);
          const edges = {
            approve: {
              edgeId: ParentEdgeId.make("edge-valid-approve"),
              childId: ThreadId.make("thread-child-valid-approve"),
            },
            narrow: {
              edgeId: ParentEdgeId.make("edge-valid-narrow"),
              childId: ThreadId.make("thread-child-valid-narrow"),
            },
            decline: {
              edgeId: ParentEdgeId.make("edge-valid-decline"),
              childId: ThreadId.make("thread-child-valid-decline"),
            },
            escalate: {
              edgeId: ParentEdgeId.make("edge-valid-escalate"),
              childId: ThreadId.make("thread-child-valid-escalate"),
            },
          };

          for (const entry of Object.values(edges)) {
            yield* seedParentEdge({
              edgeId: entry.edgeId,
              parentThreadId: parentId,
              childThreadId: entry.childId,
              leaseGeneration: 1,
              state: "ACTIVE",
              authority: makeAuthority({
                explicitWorkspaceGrants: ["/repo/apps/server", "/repo/apps/server/docs"],
                activeGuardPolicy: "allow",
                childCeiling: "auto-accept-edits",
                worktreeLease: "/repo/apps/server",
                leaseGeneration: 1,
              }),
              updatedAt: initialTime,
            });
          }

          yield* TestClock.adjust("2 minutes");
          const expectedUpdatedAt = DateTime.formatIso(yield* DateTime.now);

          const approved = yield* control.respondApproval({
            parentThreadId: parentId,
            childThreadId: edges.approve.childId,
            requestId: RuntimeRequestId.make("req-valid-approve"),
            decision: "approve_scoped",
          });
          assert.strictEqual(approved.state, "APPROVED_SCOPED");
          assert.strictEqual(approved.effectiveAuthority.fullAccessNeverGrantsApproval, true);
          assert.strictEqual(approved.effectiveAuthority.leaseGeneration, LeaseGeneration.make(1));

          const narrowed = yield* control.respondApproval({
            parentThreadId: parentId,
            childThreadId: edges.narrow.childId,
            requestId: RuntimeRequestId.make("req-valid-narrow"),
            decision: "narrow",
            narrowedScope: "/repo/apps/server/src/phase2",
          });
          assert.strictEqual(narrowed.state, "NARROWED");
          assert.strictEqual(narrowed.effectiveAuthority.fullAccessNeverGrantsApproval, true);
          assert.deepStrictEqual(narrowed.effectiveAuthority.explicitWorkspaceGrants, [
            "/repo/apps/server/src/phase2",
          ]);

          const narrowedRow = yield* readParentEdge(edges.narrow.edgeId);
          assert.isDefined(narrowedRow);
          assert.strictEqual(narrowedRow.updated_at, expectedUpdatedAt);
          const persistedNarrowAuthority = decodeAuthority(narrowedRow.authority_json);
          assert.strictEqual(persistedNarrowAuthority.fullAccessNeverGrantsApproval, true);
          assert.deepStrictEqual(persistedNarrowAuthority.explicitWorkspaceGrants, [
            "/repo/apps/server/src/phase2",
          ]);

          const declined = yield* control.respondApproval({
            parentThreadId: parentId,
            childThreadId: edges.decline.childId,
            requestId: RuntimeRequestId.make("req-valid-decline"),
            decision: "decline",
            reason: "Not needed for this task",
          });
          assert.strictEqual(declined.state, "DECLINED");
          assert.strictEqual(declined.effectiveAuthority.fullAccessNeverGrantsApproval, true);
          const declinedRow = yield* readParentEdge(edges.decline.edgeId);
          assert.isDefined(declinedRow);
          assert.strictEqual(declinedRow.updated_at, expectedUpdatedAt);

          const escalated = yield* control.respondApproval({
            parentThreadId: parentId,
            childThreadId: edges.escalate.childId,
            requestId: RuntimeRequestId.make("req-valid-escalate"),
            decision: "escalate_to_owner",
            reason: "Needs owner confirmation",
          });
          assert.strictEqual(escalated.state, "ESCALATED_TO_OWNER");
          assert.strictEqual(escalated.effectiveAuthority.fullAccessNeverGrantsApproval, true);
          const escalatedRow = yield* readParentEdge(edges.escalate.edgeId);
          assert.isDefined(escalatedRow);
          assert.strictEqual(escalatedRow.updated_at, expectedUpdatedAt);

          yield* withFreshControlService(
            Effect.gen(function* () {
              const restarted = yield* ControlService.TaskControlService;
              const widenedAfterRestart = yield* restarted
                .respondApproval({
                  parentThreadId: parentId,
                  childThreadId: edges.narrow.childId,
                  requestId: RuntimeRequestId.make("req-widen-after-restart"),
                  decision: "narrow",
                  narrowedScope: "/repo/apps/server/docs",
                })
                .pipe(Effect.flip);
              assert.strictEqual(widenedAfterRestart._tag, "AuthorityDeniedError");

              const deeperAfterRestart = yield* restarted.respondApproval({
                parentThreadId: parentId,
                childThreadId: edges.narrow.childId,
                requestId: RuntimeRequestId.make("req-narrow-deeper-after-restart"),
                decision: "narrow",
                narrowedScope: "/repo/apps/server/src/phase2/control",
              });
              assert.strictEqual(deeperAfterRestart.state, "NARROWED");
              assert.deepStrictEqual(
                deeperAfterRestart.effectiveAuthority.explicitWorkspaceGrants,
                ["/repo/apps/server/src/phase2/control"],
              );
            }),
          );
        }).pipe(Effect.provide(makeControlLayer())),
    );
  });

  describe("D1-02: Parent-Edge Ledger, Restart Recovery & leaseGeneration Fencing", () => {
    it.effect(
      "reconciles UNKNOWN edge across crash/restart over shared SqlClient and rejects stale expectedLeaseGeneration with StaleLeaseError",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const parentId = ThreadId.make("thread-parent-dag");
          const childA = ThreadId.make("thread-child-dag-a");
          const childB = ThreadId.make("thread-child-dag-b");
          const edgeA = ParentEdgeId.make("edge-dag-a");
          const edgeB = ParentEdgeId.make("edge-dag-b");
          const opStale = OperationId.make("op-stale-pre-crash");
          const opFresh = OperationId.make("op-fresh-post-crash");

          yield* seedParentEdge({
            edgeId: edgeA,
            parentThreadId: parentId,
            childThreadId: childA,
            leaseGeneration: 1,
            state: "ACTIVE",
          });
          yield* seedParentEdge({
            edgeId: edgeB,
            parentThreadId: parentId,
            childThreadId: childB,
            leaseGeneration: 1,
            state: "COMPLETED",
          });

          yield* withFreshControlService(
            Effect.gen(function* () {
              const preCrash = yield* ControlService.TaskControlService;
              const advanced = yield* preCrash.advanceLease({
                edgeId: edgeA,
                expectedLeaseGeneration: LeaseGeneration.make(1),
                effectClass: "READ_ONLY",
              });
              assert.strictEqual(advanced.leaseGeneration, LeaseGeneration.make(2));

              // Seed a pre-crash receipt at stale generation 1 so we verify stale callers cannot adopt it.
              yield* preCrash.recordReceipt({
                receipt: {
                  operationId: opStale,
                  threadId: childA,
                  leaseGeneration: LeaseGeneration.make(1),
                  effectClass: "READ_ONLY",
                  outcomeHash: "sha256:stale-pre-crash-receipt",
                  receiptProvenance: "worker:pre-crash",
                  committedAt: DateTime.formatIso(yield* DateTime.now),
                },
              });
            }),
          );

          yield* sql`
            UPDATE phase2_parent_edges
            SET state = 'UNKNOWN'
            WHERE edge_id = ${edgeA}
          `;

          yield* withFreshControlService(
            Effect.gen(function* () {
              const restarted = yield* ControlService.TaskControlService;

              const staleErr = expectStaleLease(
                yield* restarted
                  .reconcileEdge({
                    edgeId: edgeA,
                    operationId: opStale,
                    expectedLeaseGeneration: LeaseGeneration.make(1),
                    effectClass: "READ_ONLY",
                    workspaceAmbiguous: false,
                  })
                  .pipe(Effect.flip),
              );
              assert.strictEqual(staleErr.edgeId, edgeA);
              assert.strictEqual(staleErr.expectedGeneration, LeaseGeneration.make(1));
              assert.strictEqual(staleErr.actualGeneration, LeaseGeneration.make(2));

              const edgeAfterStale = yield* readParentEdge(edgeA);
              assert.isDefined(edgeAfterStale);
              assert.strictEqual(edgeAfterStale.state, "UNKNOWN");
              assert.strictEqual(edgeAfterStale.lease_generation, 2);

              const siblingBefore = yield* readParentEdge(edgeB);
              assert.isDefined(siblingBefore);
              assert.strictEqual(siblingBefore.state, "COMPLETED");
              assert.strictEqual(siblingBefore.lease_generation, 1);

              const reconciled = yield* restarted.reconcileEdge({
                edgeId: edgeA,
                operationId: opFresh,
                expectedLeaseGeneration: LeaseGeneration.make(2),
                effectClass: "READ_ONLY",
                workspaceAmbiguous: false,
              });
              assert.strictEqual(reconciled.edgeId, edgeA);
              assert.strictEqual(reconciled.state, "RETRY_FENCED");
              assert.strictEqual(reconciled.leaseGeneration, LeaseGeneration.make(3));
              assert.isNull(reconciled.adoptedReceipt);

              const edgeAfterReconcile = yield* readParentEdge(edgeA);
              assert.isDefined(edgeAfterReconcile);
              assert.strictEqual(edgeAfterReconcile.state, "RETRY_FENCED");
              assert.strictEqual(edgeAfterReconcile.lease_generation, 3);

              const siblingAfter = yield* readParentEdge(edgeB);
              assert.isDefined(siblingAfter);
              assert.strictEqual(siblingAfter.state, "COMPLETED");
              assert.strictEqual(siblingAfter.lease_generation, 1);

              const lateReplayErr = expectStaleLease(
                yield* restarted
                  .reconcileEdge({
                    edgeId: edgeA,
                    operationId: opFresh,
                    expectedLeaseGeneration: LeaseGeneration.make(2),
                    effectClass: "READ_ONLY",
                    workspaceAmbiguous: false,
                  })
                  .pipe(Effect.flip),
              );
              assert.strictEqual(lateReplayErr.expectedGeneration, LeaseGeneration.make(2));
              assert.strictEqual(lateReplayErr.actualGeneration, LeaseGeneration.make(3));
            }),
          );
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "advanceLease atomically increments lease_generation in SQLite and rejects stale concurrent callers with StaleLeaseError",
      () =>
        Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const edgeId = ParentEdgeId.make("edge-cas-lease");

          yield* seedParentEdge({
            edgeId,
            parentThreadId: ThreadId.make("thread-parent-cas"),
            childThreadId: ThreadId.make("thread-child-cas"),
            leaseGeneration: 1,
            state: "ACTIVE",
          });

          const step1 = yield* control.advanceLease({
            edgeId,
            expectedLeaseGeneration: LeaseGeneration.make(1),
            effectClass: "READ_ONLY",
          });
          assert.strictEqual(step1.edgeId, edgeId);
          assert.strictEqual(step1.leaseGeneration, LeaseGeneration.make(2));
          assert.strictEqual((yield* readParentEdge(edgeId))?.lease_generation, 2);

          const step2 = yield* control.advanceLease({
            edgeId,
            expectedLeaseGeneration: LeaseGeneration.make(2),
            effectClass: "LOCAL_REVERSIBLE",
          });
          assert.strictEqual(step2.leaseGeneration, LeaseGeneration.make(3));
          assert.strictEqual((yield* readParentEdge(edgeId))?.lease_generation, 3);

          const externalRefused = expectNeedsHumanReconcile(
            yield* control
              .advanceLease({
                edgeId,
                expectedLeaseGeneration: LeaseGeneration.make(3),
                effectClass: "EXTERNAL_SIDE_EFFECT",
              })
              .pipe(Effect.flip),
          );
          assert.strictEqual(externalRefused.edgeId, edgeId);
          assert.strictEqual(externalRefused.effectClass, "EXTERNAL_SIDE_EFFECT");
          assert.strictEqual((yield* readParentEdge(edgeId))?.lease_generation, 3);

          const startGate = yield* Deferred.make<void>();
          const raceFiber = yield* Effect.forkChild(
            Effect.all(
              Array.from({ length: 4 }, () =>
                Deferred.await(startGate).pipe(
                  Effect.andThen(
                    Effect.exit(
                      control.advanceLease({
                        edgeId,
                        expectedLeaseGeneration: LeaseGeneration.make(3),
                        effectClass: "READ_ONLY",
                      }),
                    ),
                  ),
                ),
              ),
              { concurrency: "unbounded" },
            ),
          );
          yield* Deferred.succeed(startGate, undefined);
          const outcomes = yield* Fiber.join(raceFiber);

          const successes = outcomes.filter(Exit.isSuccess);
          const failures = outcomes.filter(Exit.isFailure);

          assert.strictEqual(successes.length, 1);
          assert.strictEqual(successes[0]?.value.leaseGeneration, LeaseGeneration.make(4));
          assert.strictEqual(failures.length, 3);
          for (const failed of failures) {
            const err = Cause.squash(failed.cause);
            assert.instanceOf(err, StaleLeaseError);
            assert.strictEqual(err.edgeId, edgeId);
            assert.strictEqual(err.expectedGeneration, LeaseGeneration.make(3));
            assert.strictEqual(err.actualGeneration, LeaseGeneration.make(4));
          }

          assert.strictEqual((yield* readParentEdge(edgeId))?.lease_generation, 4);

          yield* withFreshControlService(
            Effect.gen(function* () {
              const restarted = yield* ControlService.TaskControlService;
              const staleAfterRestart = expectStaleLease(
                yield* restarted
                  .advanceLease({
                    edgeId,
                    expectedLeaseGeneration: LeaseGeneration.make(3),
                    effectClass: "READ_ONLY",
                  })
                  .pipe(Effect.flip),
              );
              assert.strictEqual(staleAfterRestart.actualGeneration, LeaseGeneration.make(4));

              const nextAfterRestart = yield* restarted.advanceLease({
                edgeId,
                expectedLeaseGeneration: LeaseGeneration.make(4),
                effectClass: "READ_ONLY",
              });
              assert.strictEqual(nextAfterRestart.leaseGeneration, LeaseGeneration.make(5));
            }),
          );
        }).pipe(Effect.provide(makeControlLayer())),
    );
  });

  describe("D1-03: Edge Case 1 — Lost Ack on EXTERNAL_SIDE_EFFECT or Ambiguous Workspace", () => {
    it.effect(
      "parks unreceipted EXTERNAL_SIDE_EFFECT in NEEDS_HUMAN_RECONCILE even with 100% clean workspace",
      () =>
        Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const edgeId = ParentEdgeId.make("edge-d1-03-external");
          const operationId = OperationId.make("op-d1-03-external-unreceipted");

          yield* seedParentEdge({
            edgeId,
            parentThreadId: ThreadId.make("thread-parent-d1-03-ext"),
            childThreadId: ThreadId.make("thread-child-d1-03-ext"),
            leaseGeneration: 3,
            state: "UNKNOWN",
          });

          const reconciled = yield* control.reconcileEdge({
            edgeId,
            operationId,
            expectedLeaseGeneration: LeaseGeneration.make(3),
            effectClass: "EXTERNAL_SIDE_EFFECT",
            workspaceAmbiguous: false,
          });
          assert.strictEqual(reconciled.edgeId, edgeId);
          assert.strictEqual(reconciled.state, "NEEDS_HUMAN_RECONCILE");
          assert.strictEqual(reconciled.leaseGeneration, LeaseGeneration.make(3));
          assert.isNull(reconciled.adoptedReceipt);

          const persisted = yield* readParentEdge(edgeId);
          assert.isDefined(persisted);
          assert.strictEqual(persisted.state, "NEEDS_HUMAN_RECONCILE");
          assert.strictEqual(persisted.lease_generation, 3);
          assert.strictEqual(yield* countReceipts(operationId), 0);

          yield* withFreshControlService(
            Effect.gen(function* () {
              const restarted = yield* ControlService.TaskControlService;
              const blockedLeaseBump = yield* restarted
                .advanceLease({
                  edgeId,
                  expectedLeaseGeneration: LeaseGeneration.make(3),
                  effectClass: "READ_ONLY",
                })
                .pipe(Effect.flip);
              assert.strictEqual(blockedLeaseBump._tag, "NeedsHumanReconcileError");
              assert.strictEqual((yield* readParentEdge(edgeId))?.lease_generation, 3);
            }),
          );
        }).pipe(Effect.provide(makeControlLayer())),
    );

    it.effect(
      "parks unreceipted LOCAL_REVERSIBLE and READ_ONLY in NEEDS_HUMAN_RECONCILE when workspaceAmbiguous is true",
      () =>
        Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const localEdgeId = ParentEdgeId.make("edge-d1-03-local-ambig");
          const readEdgeId = ParentEdgeId.make("edge-d1-03-read-ambig");

          yield* seedParentEdge({
            edgeId: localEdgeId,
            parentThreadId: ThreadId.make("thread-parent-d1-03-ambig"),
            childThreadId: ThreadId.make("thread-child-d1-03-local"),
            leaseGeneration: 4,
            state: "UNKNOWN",
          });
          yield* seedParentEdge({
            edgeId: readEdgeId,
            parentThreadId: ThreadId.make("thread-parent-d1-03-ambig"),
            childThreadId: ThreadId.make("thread-child-d1-03-read"),
            leaseGeneration: 2,
            state: "UNKNOWN",
          });

          const localResult = yield* control.reconcileEdge({
            edgeId: localEdgeId,
            operationId: OperationId.make("op-local-ambiguous"),
            expectedLeaseGeneration: LeaseGeneration.make(4),
            effectClass: "LOCAL_REVERSIBLE",
            workspaceAmbiguous: true,
          });
          assert.strictEqual(localResult.state, "NEEDS_HUMAN_RECONCILE");
          assert.strictEqual(localResult.leaseGeneration, LeaseGeneration.make(4));
          assert.isNull(localResult.adoptedReceipt);

          const persistedLocal = yield* readParentEdge(localEdgeId);
          assert.isDefined(persistedLocal);
          assert.strictEqual(persistedLocal.state, "NEEDS_HUMAN_RECONCILE");
          assert.strictEqual(persistedLocal.lease_generation, 4);

          const readResult = yield* control.reconcileEdge({
            edgeId: readEdgeId,
            operationId: OperationId.make("op-read-ambiguous"),
            expectedLeaseGeneration: LeaseGeneration.make(2),
            effectClass: "READ_ONLY",
            workspaceAmbiguous: true,
          });
          assert.strictEqual(readResult.state, "NEEDS_HUMAN_RECONCILE");
          assert.strictEqual(readResult.leaseGeneration, LeaseGeneration.make(2));
          assert.isNull(readResult.adoptedReceipt);

          const persistedRead = yield* readParentEdge(readEdgeId);
          assert.isDefined(persistedRead);
          assert.strictEqual(persistedRead.state, "NEEDS_HUMAN_RECONCILE");
          assert.strictEqual(persistedRead.lease_generation, 2);
        }).pipe(Effect.provide(makeControlLayer())),
    );
  });

  describe("D1-04: Edge Case 1 — Receipt-First Adopt & Safe READ_ONLY Fenced Retry", () => {
    it.effect(
      "recordReceipt persists (operationId, outcomeHash, receiptProvenance) idempotently across restarts",
      () =>
        Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const operationId = OperationId.make("op-d1-04-idempotent");
          const committedAt = DateTime.formatIso(yield* DateTime.now);
          const originalReceipt: OperationReceipt = {
            operationId,
            threadId: ThreadId.make("thread-d1-04-receipt"),
            leaseGeneration: LeaseGeneration.make(2),
            effectClass: "EXTERNAL_SIDE_EFFECT",
            outcomeHash: "sha256:original-outcome-hash-111",
            receiptProvenance: "mcp:artifact-upload:tx-001",
            committedAt,
          };

          const first = yield* control.recordReceipt({ receipt: originalReceipt });
          assert.strictEqual(first.recorded, true);
          assert.deepStrictEqual(first.receipt, originalReceipt);

          const persistedRow = yield* readReceiptRow(operationId);
          assert.isDefined(persistedRow);
          assert.strictEqual(persistedRow.operation_id, operationId);
          assert.strictEqual(persistedRow.thread_id, originalReceipt.threadId);
          assert.strictEqual(persistedRow.lease_generation, 2);
          assert.strictEqual(persistedRow.effect_class, "EXTERNAL_SIDE_EFFECT");
          assert.strictEqual(persistedRow.outcome_hash, originalReceipt.outcomeHash);
          assert.strictEqual(persistedRow.committed_at, committedAt);
          assert.include(persistedRow.provenance_json, originalReceipt.receiptProvenance);

          yield* TestClock.adjust("5 seconds");
          const conflictingReceipt: OperationReceipt = {
            ...originalReceipt,
            outcomeHash: "sha256:conflicting-overwrite-999",
            receiptProvenance: "mcp:tampered-duplicate",
            committedAt: DateTime.formatIso(yield* DateTime.now),
          };
          const second = yield* control.recordReceipt({ receipt: conflictingReceipt });
          assert.strictEqual(second.recorded, false);
          assert.deepStrictEqual(second.receipt, originalReceipt);
          assert.strictEqual(yield* countReceipts(operationId), 1);
          assert.strictEqual(
            (yield* readReceiptRow(operationId))?.outcome_hash,
            originalReceipt.outcomeHash,
          );

          yield* withFreshControlService(
            Effect.gen(function* () {
              const restarted = yield* ControlService.TaskControlService;
              const third = yield* restarted.recordReceipt({ receipt: conflictingReceipt });
              assert.strictEqual(third.recorded, false);
              assert.deepStrictEqual(third.receipt, originalReceipt);
              assert.strictEqual(yield* countReceipts(operationId), 1);
            }),
          );
        }).pipe(Effect.provide(makeControlLayer())),
    );

    it.effect(
      "reconcileEdge probes durable receipts first and returns ADOPTED with adoptedReceipt and 0 lease increments",
      () =>
        Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const parentId = ThreadId.make("thread-parent-d1-04-adopt");
          const extEdgeId = ParentEdgeId.make("edge-d1-04-adopt-ext");
          const extChildId = ThreadId.make("thread-child-d1-04-adopt-ext");
          const extOpId = OperationId.make("op-d1-04-ext-receipted");

          const ambigEdgeId = ParentEdgeId.make("edge-d1-04-adopt-ambig");
          const ambigChildId = ThreadId.make("thread-child-d1-04-adopt-ambig");
          const ambigOpId = OperationId.make("op-d1-04-local-receipted");

          yield* seedParentEdge({
            edgeId: extEdgeId,
            parentThreadId: parentId,
            childThreadId: extChildId,
            leaseGeneration: 5,
            state: "UNKNOWN",
          });
          yield* seedParentEdge({
            edgeId: ambigEdgeId,
            parentThreadId: parentId,
            childThreadId: ambigChildId,
            leaseGeneration: 7,
            state: "UNKNOWN",
          });

          const extReceipt: OperationReceipt = {
            operationId: extOpId,
            threadId: extChildId,
            leaseGeneration: LeaseGeneration.make(5),
            effectClass: "EXTERNAL_SIDE_EFFECT",
            outcomeHash: "sha256:confirmed-external-receipt",
            receiptProvenance: "mcp:webhook:delivered",
            committedAt: DateTime.formatIso(yield* DateTime.now),
          };
          const localReceipt: OperationReceipt = {
            operationId: ambigOpId,
            threadId: ambigChildId,
            leaseGeneration: LeaseGeneration.make(7),
            effectClass: "LOCAL_REVERSIBLE",
            outcomeHash: "sha256:confirmed-local-receipt",
            receiptProvenance: "checkpoint:local:committed",
            committedAt: DateTime.formatIso(yield* DateTime.now),
          };
          assert.isTrue((yield* control.recordReceipt({ receipt: extReceipt })).recorded);
          assert.isTrue((yield* control.recordReceipt({ receipt: localReceipt })).recorded);

          yield* withFreshControlService(
            Effect.gen(function* () {
              const restarted = yield* ControlService.TaskControlService;
              const extReconciled = yield* restarted.reconcileEdge({
                edgeId: extEdgeId,
                operationId: extOpId,
                expectedLeaseGeneration: LeaseGeneration.make(5),
                effectClass: "EXTERNAL_SIDE_EFFECT",
                workspaceAmbiguous: false,
              });
              assert.strictEqual(extReconciled.edgeId, extEdgeId);
              assert.strictEqual(extReconciled.state, "ADOPTED");
              assert.strictEqual(extReconciled.leaseGeneration, LeaseGeneration.make(5));
              assert.deepStrictEqual(extReconciled.adoptedReceipt, extReceipt);

              const extEdgeRow = yield* readParentEdge(extEdgeId);
              assert.isDefined(extEdgeRow);
              assert.strictEqual(extEdgeRow.state, "ADOPTED");
              assert.strictEqual(extEdgeRow.lease_generation, 5);

              const ambigReconciled = yield* restarted.reconcileEdge({
                edgeId: ambigEdgeId,
                operationId: ambigOpId,
                expectedLeaseGeneration: LeaseGeneration.make(7),
                effectClass: "LOCAL_REVERSIBLE",
                workspaceAmbiguous: true,
              });
              assert.strictEqual(ambigReconciled.state, "ADOPTED");
              assert.strictEqual(ambigReconciled.leaseGeneration, LeaseGeneration.make(7));
              assert.deepStrictEqual(ambigReconciled.adoptedReceipt, localReceipt);

              const ambigEdgeRow = yield* readParentEdge(ambigEdgeId);
              assert.isDefined(ambigEdgeRow);
              assert.strictEqual(ambigEdgeRow.state, "ADOPTED");
              assert.strictEqual(ambigEdgeRow.lease_generation, 7);
            }),
          );
        }).pipe(Effect.provide(makeControlLayer())),
    );

    it.effect(
      "reconcileEdge with no receipt and READ_ONLY or clean LOCAL_REVERSIBLE bumps leaseGeneration by +1 and returns RETRY_FENCED",
      () =>
        Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const parentId = ThreadId.make("thread-parent-d1-04-retry");
          const readEdgeId = ParentEdgeId.make("edge-d1-04-retry-read");
          const readDefaultEdgeId = ParentEdgeId.make("edge-d1-04-retry-read-default");
          const localEdgeId = ParentEdgeId.make("edge-d1-04-retry-local");

          yield* seedParentEdge({
            edgeId: readEdgeId,
            parentThreadId: parentId,
            childThreadId: ThreadId.make("thread-child-d1-04-read"),
            leaseGeneration: 2,
            state: "UNKNOWN",
          });
          yield* seedParentEdge({
            edgeId: readDefaultEdgeId,
            parentThreadId: parentId,
            childThreadId: ThreadId.make("thread-child-d1-04-read-default"),
            leaseGeneration: 0,
            state: "UNKNOWN",
          });
          yield* seedParentEdge({
            edgeId: localEdgeId,
            parentThreadId: parentId,
            childThreadId: ThreadId.make("thread-child-d1-04-local"),
            leaseGeneration: 6,
            state: "UNKNOWN",
          });

          const readRes = yield* control.reconcileEdge({
            edgeId: readEdgeId,
            operationId: OperationId.make("op-d1-04-unreceipted-read"),
            expectedLeaseGeneration: LeaseGeneration.make(2),
            effectClass: "READ_ONLY",
            workspaceAmbiguous: false,
          });
          assert.strictEqual(readRes.edgeId, readEdgeId);
          assert.strictEqual(readRes.state, "RETRY_FENCED");
          assert.strictEqual(readRes.leaseGeneration, LeaseGeneration.make(3));
          assert.isNull(readRes.adoptedReceipt);

          const readRow = yield* readParentEdge(readEdgeId);
          assert.isDefined(readRow);
          assert.strictEqual(readRow.state, "RETRY_FENCED");
          assert.strictEqual(readRow.lease_generation, 3);

          const readDefaultRes = yield* control.reconcileEdge({
            edgeId: readDefaultEdgeId,
            expectedLeaseGeneration: LeaseGeneration.make(0),
            effectClass: "READ_ONLY",
          });
          assert.strictEqual(readDefaultRes.state, "RETRY_FENCED");
          assert.strictEqual(readDefaultRes.leaseGeneration, LeaseGeneration.make(1));
          assert.isNull(readDefaultRes.adoptedReceipt);
          assert.strictEqual((yield* readParentEdge(readDefaultEdgeId))?.lease_generation, 1);

          const localRes = yield* control.reconcileEdge({
            edgeId: localEdgeId,
            operationId: OperationId.make("op-d1-04-unreceipted-local"),
            expectedLeaseGeneration: LeaseGeneration.make(6),
            effectClass: "LOCAL_REVERSIBLE",
            workspaceAmbiguous: false,
          });
          assert.strictEqual(localRes.state, "RETRY_FENCED");
          assert.strictEqual(localRes.leaseGeneration, LeaseGeneration.make(7));
          assert.isNull(localRes.adoptedReceipt);

          const localRow = yield* readParentEdge(localEdgeId);
          assert.isDefined(localRow);
          assert.strictEqual(localRow.state, "RETRY_FENCED");
          assert.strictEqual(localRow.lease_generation, 7);
        }).pipe(Effect.provide(makeControlLayer())),
    );
  });

  describe("execSecretMcp: Host-Secret Stdio Isolation", () => {
    it.effect(
      "rejects invalid/unauthorized secret refs and policy denials with AuthorityDeniedError without leaking secret material",
      () =>
        Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const parentId = ThreadId.make("thread-parent-mcp-sec");
          const authorizedChild = ThreadId.make("thread-child-mcp-authorized");
          const deniedChild = ThreadId.make("thread-child-mcp-guard-denied");
          const validSecretRef = SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef");

          yield* seedParentEdge({
            edgeId: ParentEdgeId.make("edge-mcp-authorized"),
            parentThreadId: parentId,
            childThreadId: authorizedChild,
            leaseGeneration: 2,
            state: "ACTIVE",
            authority: makeAuthority({
              explicitWorkspaceGrants: ["/repo/apps/server"],
              activeGuardPolicy: "allow",
              childCeiling: "auto-accept-edits",
              worktreeLease: "/repo/apps/server",
              leaseGeneration: 2,
            }),
          });
          yield* seedParentEdge({
            edgeId: ParentEdgeId.make("edge-mcp-denied"),
            parentThreadId: parentId,
            childThreadId: deniedChild,
            leaseGeneration: 1,
            state: "ACTIVE",
            authority: makeAuthority({
              explicitWorkspaceGrants: ["/repo/apps/server"],
              activeGuardPolicy: "deny",
              childCeiling: "full-access",
              worktreeLease: "/repo/apps/server",
              leaseGeneration: 1,
            }),
          });

          const baseline = yield* control.execSecretMcp({
            threadId: authorizedChild,
            serverName: "ci-tools-mcp",
            toolName: "read_build_status",
            secretRefs: [validSecretRef],
            operationId: OperationId.make("op-mcp-baseline-ok"),
            effectClass: "READ_ONLY",
          });
          assert.strictEqual(baseline.operationId, OperationId.make("op-mcp-baseline-ok"));

          const rawSecretSentinel = "sk-live-secret-sentinel-9f8e7d6c";
          const rawRefOp = OperationId.make("op-mcp-raw-secret-ref");
          const rawRefErr = expectAuthorityDenied(
            yield* control
              .execSecretMcp({
                threadId: authorizedChild,
                serverName: "ci-tools-mcp",
                toolName: "read_build_status",
                secretRefs: [SecretRef.make(rawSecretSentinel)],
                operationId: rawRefOp,
                effectClass: "READ_ONLY",
              })
              .pipe(Effect.flip),
          );
          assert.notInclude(rawRefErr.message, rawSecretSentinel);
          assert.notInclude(rawRefErr.reason, rawSecretSentinel);
          assert.notInclude(rawRefErr.action, rawSecretSentinel);
          assert.notInclude(JSON.stringify(rawRefErr), "secret-sentinel");
          assert.strictEqual(yield* countReceipts(rawRefOp), 0);

          const traversalRef = "secret-ref:../../etc/shadow";
          const traversalOp = OperationId.make("op-mcp-traversal-ref");
          const traversalErr = yield* control
            .execSecretMcp({
              threadId: authorizedChild,
              serverName: "ci-tools-mcp",
              toolName: "read_build_status",
              secretRefs: [SecretRef.make(traversalRef)],
              operationId: traversalOp,
              effectClass: "READ_ONLY",
            })
            .pipe(Effect.flip);
          assert.strictEqual(traversalErr._tag, "AuthorityDeniedError");
          assert.notInclude(JSON.stringify(traversalErr), "../../etc/shadow");
          assert.strictEqual(yield* countReceipts(traversalOp), 0);

          const emptyRefsOp = OperationId.make("op-mcp-empty-refs");
          const emptyRefsErr = yield* control
            .execSecretMcp({
              threadId: authorizedChild,
              serverName: "ci-tools-mcp",
              toolName: "read_build_status",
              secretRefs: [],
              operationId: emptyRefsOp,
              effectClass: "READ_ONLY",
            })
            .pipe(Effect.flip);
          assert.strictEqual(emptyRefsErr._tag, "AuthorityDeniedError");
          assert.strictEqual(yield* countReceipts(emptyRefsOp), 0);

          const guardDeniedOp = OperationId.make("op-mcp-guard-denied");
          const guardDeniedErr = yield* control
            .execSecretMcp({
              threadId: deniedChild,
              serverName: "ci-tools-mcp",
              toolName: "read_build_status",
              secretRefs: [validSecretRef],
              operationId: guardDeniedOp,
              effectClass: "READ_ONLY",
            })
            .pipe(Effect.flip);
          assert.strictEqual(guardDeniedErr._tag, "AuthorityDeniedError");
          assert.strictEqual(yield* countReceipts(guardDeniedOp), 0);

          const unregisteredOp = OperationId.make("op-mcp-unregistered");
          const unregisteredErr = yield* control
            .execSecretMcp({
              threadId: ThreadId.make("thread-unregistered-mcp"),
              serverName: "ci-tools-mcp",
              toolName: "read_build_status",
              secretRefs: [validSecretRef],
              operationId: unregisteredOp,
              effectClass: "READ_ONLY",
            })
            .pipe(Effect.flip);
          assert.strictEqual(unregisteredErr._tag, "AuthorityDeniedError");
          assert.strictEqual(yield* countReceipts(unregisteredOp), 0);

          for (const ownerTool of ["secrets_access", "git_push_pr"] as const) {
            const ownerToolOp = OperationId.make(`op-mcp-owner-${ownerTool}`);
            const ownerToolErr = yield* control
              .execSecretMcp({
                threadId: authorizedChild,
                serverName: "ci-tools-mcp",
                toolName: ownerTool,
                secretRefs: [validSecretRef],
                operationId: ownerToolOp,
                effectClass: "EXTERNAL_SIDE_EFFECT",
              })
              .pipe(Effect.flip);
            assert.strictEqual(ownerToolErr._tag, "AuthorityDeniedError", ownerTool);
            assert.strictEqual(yield* countReceipts(ownerToolOp), 0);
          }
        }).pipe(Effect.provide(makeControlLayerWithSecretExecutor())),
    );

    it.effect(
      "fails closed with AuthorityDeniedError and zero receipts when no SecretMcpExecutor is configured",
      () =>
        Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const parentId = ThreadId.make("thread-parent-mcp-no-exec");
          const childId = ThreadId.make("thread-child-mcp-no-exec");
          const opId = OperationId.make("op-mcp-no-executor");

          yield* seedParentEdge({
            edgeId: ParentEdgeId.make("edge-mcp-no-exec"),
            parentThreadId: parentId,
            childThreadId: childId,
            leaseGeneration: 1,
            state: "ACTIVE",
          });

          const denied = expectAuthorityDenied(
            yield* control
              .execSecretMcp({
                threadId: childId,
                serverName: "ci-tools-mcp",
                toolName: "read_build_status",
                secretRefs: [SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef")],
                operationId: opId,
                effectClass: "READ_ONLY",
              })
              .pipe(Effect.flip),
          );
          assert.strictEqual(denied.action, "secrets_access");
          assert.strictEqual(yield* countReceipts(opId), 0);
        }).pipe(Effect.provide(makeControlLayer())),
    );

    it.effect(
      "authorized execSecretMcp records a deterministic OperationReceipt in phase2_operation_receipts without leaking secret material",
      () =>
        Effect.gen(function* () {
          const secretHexToken = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
          const secretRef = SecretRef.make(`secret-ref:${secretHexToken}`);
          const parentId = ThreadId.make("thread-parent-mcp-ok");
          const childId = ThreadId.make("thread-child-mcp-ok");
          const operationId = OperationId.make("op-mcp-deterministic-1");

          const runIsolatedExec = Effect.gen(function* () {
            const control = yield* ControlService.TaskControlService;
            yield* seedParentEdge({
              edgeId: ParentEdgeId.make("edge-mcp-ok"),
              parentThreadId: parentId,
              childThreadId: childId,
              leaseGeneration: 3,
              state: "ACTIVE",
              authority: makeAuthority({
                explicitWorkspaceGrants: ["/repo/apps/server"],
                activeGuardPolicy: "allow",
                childCeiling: "auto-accept-edits",
                worktreeLease: "/repo/apps/server",
                leaseGeneration: 3,
              }),
            });

            const first = yield* control.execSecretMcp({
              threadId: childId,
              serverName: "release-status-mcp",
              toolName: "inspect_release",
              secretRefs: [secretRef],
              operationId,
              effectClass: "READ_ONLY",
            });
            assert.strictEqual(first.operationId, operationId);
            assert.strictEqual(first.receipt.operationId, operationId);
            assert.strictEqual(first.receipt.threadId, childId);
            assert.strictEqual(first.receipt.leaseGeneration, LeaseGeneration.make(3));
            assert.strictEqual(first.receipt.effectClass, "READ_ONLY");
            assert.isAbove(first.receipt.outcomeHash.length, 0);
            assert.isAbove(first.receipt.receiptProvenance.length, 0);
            assert.notInclude(JSON.stringify(first), secretHexToken);

            const persistedRow = yield* readReceiptRow(operationId);
            assert.isDefined(persistedRow);
            assert.strictEqual(persistedRow.operation_id, operationId);
            assert.strictEqual(persistedRow.thread_id, childId);
            assert.strictEqual(persistedRow.lease_generation, 3);
            assert.strictEqual(persistedRow.effect_class, "READ_ONLY");
            assert.strictEqual(persistedRow.outcome_hash, first.receipt.outcomeHash);
            assert.strictEqual(persistedRow.committed_at, first.receipt.committedAt);
            assert.notInclude(persistedRow.outcome_hash, secretHexToken);
            assert.notInclude(persistedRow.provenance_json, secretHexToken);

            const replayed = yield* withFreshControlService(
              Effect.gen(function* () {
                const restarted = yield* ControlService.TaskControlService;
                return yield* restarted.execSecretMcp({
                  threadId: childId,
                  serverName: "release-status-mcp",
                  toolName: "inspect_release",
                  secretRefs: [secretRef],
                  operationId,
                  effectClass: "READ_ONLY",
                });
              }),
              { withSecretExecutor: true },
            );
            assert.deepStrictEqual(replayed.receipt, first.receipt);
            assert.strictEqual(yield* countReceipts(operationId), 1);

            return first.receipt;
          }).pipe(Effect.provide(makeControlLayerWithSecretExecutor()));

          const receiptRun1 = yield* runIsolatedExec;
          const receiptRun2 = yield* runIsolatedExec;
          assert.strictEqual(receiptRun1.outcomeHash, receiptRun2.outcomeHash);
        }),
    );
  });

  describe("P-02: Bounded SQL Statement Invariant", () => {
    it.effect(
      "reconcileEdge executes bounded indexed lookups across 10 vs 500 seeded rows with zero full-table scans",
      () =>
        Effect.gen(function* () {
          const measureReconcileAtScale = (rowCount: number) =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const control = yield* ControlService.TaskControlService;
              const nowIso = DateTime.formatIso(yield* DateTime.now);
              const authorityJson = encodeAuthority(makeAuthority({ leaseGeneration: 1 }));

              yield* sql.withTransaction(
                Effect.gen(function* () {
                  for (let i = 0; i < rowCount; i++) {
                    const edgeId = `edge-p02-${i}`;
                    const parentId = `thread-parent-p02-${i % 10}`;
                    const childId = `thread-child-p02-${i}`;
                    const state = i >= rowCount - 2 ? "UNKNOWN" : "COMPLETED";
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
                        ${1},
                        ${state},
                        ${authorityJson},
                        ${nowIso}
                      )
                    `;

                    if (i < rowCount - 2) {
                      yield* sql`
                        INSERT INTO phase2_operation_receipts (
                          operation_id,
                          thread_id,
                          lease_generation,
                          effect_class,
                          outcome_hash,
                          provenance_json,
                          committed_at
                        ) VALUES (
                          ${`op-p02-${i}`},
                          ${childId},
                          ${1},
                          ${"READ_ONLY"},
                          ${`sha256:seed-${i}`},
                          ${JSON.stringify("seed:bulk")},
                          ${nowIso}
                        )
                      `;
                    }
                  }
                }),
              );

              const adoptedEdgeId = ParentEdgeId.make(`edge-p02-${rowCount - 1}`);
              const adoptedOpId = OperationId.make(`op-p02-${rowCount - 1}`);
              const retryEdgeId = ParentEdgeId.make(`edge-p02-${rowCount - 2}`);
              const retryOpId = OperationId.make(`op-p02-missing-${rowCount - 2}`);

              yield* control.recordReceipt({
                receipt: {
                  operationId: adoptedOpId,
                  threadId: ThreadId.make(`thread-child-p02-${rowCount - 1}`),
                  leaseGeneration: LeaseGeneration.make(1),
                  effectClass: "EXTERNAL_SIDE_EFFECT",
                  outcomeHash: `sha256:target-${rowCount}`,
                  receiptProvenance: "p02:target-receipt",
                  committedAt: nowIso,
                },
              });

              const trace = makeSqlQueryTrace();
              const sqlBefore = trace.count();
              const [adoptedResult, retryResult] = yield* Effect.gen(function* () {
                const adopted = yield* control.reconcileEdge({
                  edgeId: adoptedEdgeId,
                  operationId: adoptedOpId,
                  expectedLeaseGeneration: LeaseGeneration.make(1),
                  effectClass: "EXTERNAL_SIDE_EFFECT",
                  workspaceAmbiguous: false,
                });
                const retried = yield* control.reconcileEdge({
                  edgeId: retryEdgeId,
                  operationId: retryOpId,
                  expectedLeaseGeneration: LeaseGeneration.make(1),
                  effectClass: "READ_ONLY",
                  workspaceAmbiguous: false,
                });
                return [adopted, retried] as const;
              }).pipe(Effect.withTracer(trace.tracer));
              const totalStatements = trace.count() - sqlBefore;

              assert.strictEqual(adoptedResult.state, "ADOPTED");
              assert.strictEqual(adoptedResult.leaseGeneration, LeaseGeneration.make(1));
              assert.strictEqual(retryResult.state, "RETRY_FENCED");
              assert.strictEqual(retryResult.leaseGeneration, LeaseGeneration.make(2));

              const explainableQueries = trace.queries.filter(isExplainableQuery);
              const plans: Array<{
                readonly query: string;
                readonly details: ReadonlyArray<string>;
              }> = [];
              for (const query of explainableQueries) {
                const placeholderCount = (query.match(/\?/g) ?? []).length;
                const probeParams = Array.from({ length: placeholderCount }, () => "probe");
                const rows = yield* sql.unsafe<{ readonly detail: string }>(
                  `EXPLAIN QUERY PLAN ${query}`,
                  probeParams,
                );
                plans.push({
                  query,
                  details: rows.map((row) => row.detail),
                });
              }

              const directIndexedPlans = yield* Effect.all([
                sql<{ readonly detail: string }>`
                  EXPLAIN QUERY PLAN
                  SELECT edge_id, lease_generation, state, authority_json
                  FROM phase2_parent_edges
                  WHERE edge_id = ${adoptedEdgeId}
                `,
                sql<{ readonly detail: string }>`
                  EXPLAIN QUERY PLAN
                  SELECT operation_id, outcome_hash, provenance_json
                  FROM phase2_operation_receipts
                  WHERE operation_id = ${adoptedOpId}
                `,
              ]);

              return {
                totalStatements,
                explainableCount: explainableQueries.length,
                plans,
                directIndexedPlans: directIndexedPlans.map((rows) => rows.map((r) => r.detail)),
              };
            }).pipe(Effect.provide(makeControlLayer()));

          const at10 = yield* measureReconcileAtScale(10);
          const at500 = yield* measureReconcileAtScale(500);

          assert.isAbove(at10.totalStatements, 0);
          assert.isAbove(at500.totalStatements, 0);
          assert.strictEqual(at500.totalStatements, at10.totalStatements);
          assert.isAtMost(at500.totalStatements, 16);
          assert.strictEqual(at500.explainableCount, at10.explainableCount);
          assert.isAbove(at500.explainableCount, 0);

          let sawIndexedSearch = false;
          for (const plan of at500.plans) {
            for (const detail of plan.details) {
              assert.isFalse(
                /\bSCAN\s+phase2_/i.test(detail),
                `Unexpected full-table scan in reconcileEdge plan: ${plan.query} => ${detail}`,
              );
              if (/\bSEARCH\s+phase2_/i.test(detail)) {
                sawIndexedSearch = true;
              }
            }
          }
          assert.isTrue(sawIndexedSearch, "Expected indexed SEARCH plans for reconcileEdge");

          for (const directDetails of at500.directIndexedPlans) {
            assert.isTrue(
              directDetails.some((detail) => /\bSEARCH\s+phase2_/i.test(detail)),
              `Expected direct indexed SEARCH: ${JSON.stringify(directDetails)}`,
            );
            assert.isFalse(
              directDetails.some((detail) => /\bSCAN\s+phase2_/i.test(detail)),
              `Unexpected full-table SCAN: ${JSON.stringify(directDetails)}`,
            );
          }
        }),
    );
  });
});
