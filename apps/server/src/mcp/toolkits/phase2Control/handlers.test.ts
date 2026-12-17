import { assert, describe, it } from "@effect/vitest";
import {
  EffectiveAuthority,
  EnvironmentId,
  LeaseGeneration,
  OperationId,
  type OwnerOnlyAction,
  ParentEdgeId,
  ProjectId,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type RunId,
  type RuntimeMode,
  RuntimeRequestId,
  SecretRef,
  SecretRequestError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Guard from "../../../guard/Guard.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ControlService from "../../../phase2/control/service.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as Phase2ControlHandlers from "./handlers.ts";
import { Phase2ControlToolkit } from "./tools.ts";

const ALL_OWNER_ONLY_ACTIONS: ReadonlyArray<OwnerOnlyAction> = [
  "live_deploy_restart",
  "git_push_pr",
  "external_send",
  "destructive_host_db",
  "secrets_access",
  "disallowed_model_spawn",
];

const encodeAuthority = Schema.encodeSync(Schema.fromJsonString(EffectiveAuthority));

const parentThreadId = ThreadId.make("thread-mcp-parent");
const childThreadId = ThreadId.make("thread-mcp-child");
const edgeId = ParentEdgeId.make("edge-mcp-handler-1");
const defaultProjectId = ProjectId.make("project-mcp-handler-1");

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

const makeStaticSecretRequestsLayer = (projectId: ProjectId = defaultProjectId) =>
  Layer.succeed(
    SecretRequests.SecretRequests,
    SecretRequests.SecretRequests.of({
      answer: () => Effect.void,
      savedRef: () => Effect.succeedNone,
      consume: ({ projectId: reqProjectId }) =>
        reqProjectId === projectId
          ? Effect.succeed("synthetic-mcp-handler-secret")
          : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
      consumeMany: ({ refs, projectId: reqProjectId }) =>
        reqProjectId === projectId
          ? Effect.succeed(new Map(refs.map((ref) => [ref, "synthetic-mcp-handler-secret"])))
          : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
      saveToFile: () => Effect.fail(new SecretRequestError({ reason: "not_a_file_request" })),
      savePasted: () => Effect.fail(new SecretRequestError({ reason: "store_failed" })),
    }),
  );

const makeTestLayer = (options?: {
  readonly callerThreadId?: ThreadId;
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly client?: McpInvocationContext.McpClientCaller;
  readonly runtimeModeCeiling?: RuntimeMode;
  readonly activeRunId?: RunId | null;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly linkOrigin?: {
    readonly sessionId: string;
    readonly label: string;
    readonly access?:
      | "read-only"
      | "approval-required"
      | "auto-accept-edits"
      | "auto"
      | "full-access";
  };
  readonly withSecretExecutor?: boolean;
}) => {
  const invocationLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("env-phase2-control"),
    requestNamespace: "provider:phase2-control",
    thread: {
      threadId: options?.callerThreadId ?? parentThreadId,
      providerSessionId: "provider:phase2-control",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: options?.client,
    ...(options?.runtimeModeCeiling === undefined
      ? {}
      : { runtimeModeCeiling: options.runtimeModeCeiling }),
    capabilities: options?.capabilities ?? new Set(["orchestration" as const]),
    issuedAt: 0,
  });

  const activeRunId = options?.activeRunId;
  const needsCustomThreadShell =
    activeRunId !== undefined ||
    options?.runtimeMode !== undefined ||
    options?.interactionMode !== undefined ||
    options?.linkOrigin !== undefined;
  const threadLayer = !needsCustomThreadShell
    ? McpToolAccessTestkit.liveThreadsLayer
    : Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.map(ThreadManagement.ThreadManagementService, (real) =>
          ThreadManagement.ThreadManagementService.of({
            ...real,
            getThreadShell: (id) =>
              Effect.succeed({
                ...McpToolAccessTestkit.liveThreadShell(id, {
                  ...(activeRunId === undefined ? {} : { activeRunId }),
                  ...(options?.runtimeMode === undefined
                    ? {}
                    : { runtimeMode: options.runtimeMode }),
                  ...(options?.interactionMode === undefined
                    ? {}
                    : { interactionMode: options.interactionMode }),
                }),
                ...(options?.linkOrigin === undefined ? {} : { linkOrigin: options.linkOrigin }),
              }),
          }),
        ),
      ).pipe(Layer.provide(McpToolAccessTestkit.liveThreadsLayer));

  const secretExecutorLayer =
    options?.withSecretExecutor === false
      ? Layer.empty
      : Layer.succeed(
          ControlService.SecretMcpExecutor,
          ControlService.SecretMcpExecutor.of({
            execute: (input) =>
              Effect.succeed({
                output: JSON.stringify({
                  serverName: input.serverName,
                  toolName: input.toolName,
                  status: "ok",
                }),
                provenance: `mcp-exec:${input.serverName}:${input.toolName}:refs=${input.secretRefs.length}`,
              }),
          }),
        );

  const controlLayer = ControlService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(secretExecutorLayer, makeAllowGuardLayer(), makeStaticSecretRequestsLayer()),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

  const handlerLayer = McpToolAccess.HandlersLayer.layer(Phase2ControlHandlers.layer).pipe(
    Layer.provideMerge(Layer.mergeAll(invocationLayer, threadLayer, controlLayer)),
  );

  return handlerLayer;
};

const seedEdge = Effect.fnUntraced(function* (overrides?: {
  readonly edgeId?: ParentEdgeId;
  readonly state?: string;
  readonly leaseGeneration?: number;
  readonly childCeiling?: string;
  readonly activeGuardPolicy?: "allow" | "ask" | "deny";
  readonly projectId?: ProjectId;
  readonly runtimeMode?: string;
  readonly interactionMode?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const leaseGeneration = overrides?.leaseGeneration ?? 1;
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const authority: EffectiveAuthority = {
    explicitWorkspaceGrants: ["/repo/apps/server"],
    activeGuardPolicy: overrides?.activeGuardPolicy ?? "allow",
    childCeiling: overrides?.childCeiling ?? "auto-accept-edits",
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
      ${overrides?.edgeId ?? edgeId},
      ${parentThreadId},
      ${childThreadId},
      ${leaseGeneration},
      ${overrides?.state ?? "ACTIVE"},
      ${encodeAuthority(authority)},
      ${nowIso}
    )
  `;
  yield* sql`
    INSERT OR REPLACE INTO orchestration_v2_projection_threads (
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
      ${childThreadId},
      ${overrides?.projectId ?? defaultProjectId},
      'Phase2 Handler Child',
      'codex',
      ${overrides?.runtimeMode ?? "auto-accept-edits"},
      ${overrides?.interactionMode ?? "default"},
      NULL,
      ${nowIso},
      ${nowIso},
      NULL,
      NULL,
      ${JSON.stringify({ worktreePath: "/repo/apps/server" })}
    )
  `;
});

const callTool = <Name extends keyof typeof Phase2ControlToolkit.tools>(
  name: Name,
  params: (typeof Phase2ControlToolkit.tools)[Name]["parametersSchema"]["Encoded"],
) =>
  Phase2ControlToolkit.pipe(
    Effect.flatMap((toolkit) => toolkit.handle(name, params as never)),
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((parts) => parts.at(-1)),
  );

describe("Phase2ControlToolkit handlers", () => {
  it.effect(
    "t3_approval_respond defaults parentThreadId from caller scope and enforces owner-only and spoofing checks",
    () =>
      Effect.gen(function* () {
        yield* seedEdge();

        const approved = yield* callTool("t3_approval_respond", {
          childThreadId,
          requestId: RuntimeRequestId.make("req-mcp-approve-1"),
          decision: "approve_scoped",
          reason: "Run unit tests",
        });
        assert.isDefined(approved);
        assert.isFalse(approved.isFailure);
        assert.deepStrictEqual(
          (approved.result as { readonly state: string }).state,
          "APPROVED_SCOPED",
        );

        const ownerDenied = yield* callTool("t3_approval_respond", {
          childThreadId,
          requestId: RuntimeRequestId.make("req-mcp-owner-1"),
          decision: "approve_scoped",
          reason: "git_push_pr",
        });
        assert.isDefined(ownerDenied);
        assert.isTrue(ownerDenied.isFailure);
        assert.strictEqual(
          (ownerDenied.result as { readonly _tag: string })._tag,
          "AuthorityDeniedError",
        );

        const spoofDenied = yield* callTool("t3_approval_respond", {
          parentThreadId: ThreadId.make("thread-other-parent"),
          childThreadId,
          requestId: RuntimeRequestId.make("req-mcp-spoof-1"),
          decision: "approve_scoped",
        });
        assert.isDefined(spoofDenied);
        assert.isTrue(spoofDenied.isFailure);
        assert.strictEqual(
          (spoofDenied.result as { readonly _tag: string })._tag,
          "AuthorityDeniedError",
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "t3_edge_reconcile adopts confirmed receipts and bumps leaseGeneration for unreceipted READ_ONLY",
    () =>
      Effect.gen(function* () {
        yield* seedEdge({ state: "UNKNOWN", leaseGeneration: 2 });
        const control = yield* ControlService.TaskControlService;
        const opAdopted = OperationId.make("op-mcp-reconcile-adopted");
        const opMissing = OperationId.make("op-mcp-reconcile-missing");

        yield* control.recordReceipt({
          receipt: {
            operationId: opAdopted,
            threadId: childThreadId,
            leaseGeneration: LeaseGeneration.make(2),
            effectClass: "EXTERNAL_SIDE_EFFECT",
            outcomeHash: "sha256:mcp-adopted-outcome",
            receiptProvenance: "mcp:confirmed",
            committedAt: DateTime.formatIso(yield* DateTime.now),
          },
        });

        const adopted = yield* callTool("t3_edge_reconcile", {
          edgeId,
          expectedLeaseGeneration: LeaseGeneration.make(2),
          effectClass: "EXTERNAL_SIDE_EFFECT",
          operationId: opAdopted,
          workspaceAmbiguous: false,
        });
        assert.isDefined(adopted);
        assert.isFalse(adopted.isFailure);
        assert.deepStrictEqual(adopted.result, {
          edgeId,
          state: "ADOPTED",
          leaseGeneration: LeaseGeneration.make(2),
          adoptedReceipt: {
            operationId: opAdopted,
            threadId: childThreadId,
            leaseGeneration: LeaseGeneration.make(2),
            effectClass: "EXTERNAL_SIDE_EFFECT",
            outcomeHash: "sha256:mcp-adopted-outcome",
            receiptProvenance: "mcp:confirmed",
            committedAt: (
              adopted.result as { readonly adoptedReceipt: { readonly committedAt: string } }
            ).adoptedReceipt.committedAt,
          },
        });

        const retryFenced = yield* callTool("t3_edge_reconcile", {
          edgeId,
          expectedLeaseGeneration: LeaseGeneration.make(2),
          effectClass: "READ_ONLY",
          operationId: opMissing,
          workspaceAmbiguous: false,
        });
        assert.isDefined(retryFenced);
        assert.isFalse(retryFenced.isFailure);
        assert.deepStrictEqual(retryFenced.result, {
          edgeId,
          state: "RETRY_FENCED",
          leaseGeneration: LeaseGeneration.make(3),
          adoptedReceipt: null,
        });
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "t3_mcp_exec rejects invalid secretRefs without leaking them and records idempotent receipts for valid refs",
    () =>
      Effect.gen(function* () {
        yield* seedEdge({ leaseGeneration: 1 });
        const secretHex = "fedcba9876543210fedcba9876543210";
        const validRef = SecretRef.make(`secret-ref:${secretHex}`);
        const opOk = OperationId.make("op-mcp-exec-ok");

        const executed = yield* callTool("t3_mcp_exec", {
          threadId: childThreadId,
          serverName: "ci-tools-mcp",
          toolName: "read_build_status",
          secretRefs: [validRef],
          operationId: opOk,
          effectClass: "READ_ONLY",
        });
        assert.isDefined(executed);
        assert.isFalse(executed.isFailure);
        assert.notInclude(JSON.stringify(executed.result), secretHex);

        const rawSecret = "sk-raw-secret-never-echo";
        const rejected = yield* callTool("t3_mcp_exec", {
          threadId: childThreadId,
          serverName: "ci-tools-mcp",
          toolName: "read_build_status",
          secretRefs: [SecretRef.make(rawSecret)],
          operationId: OperationId.make("op-mcp-exec-bad"),
          effectClass: "READ_ONLY",
        });
        assert.isDefined(rejected);
        assert.isTrue(rejected.isFailure);
        assert.strictEqual(
          (rejected.result as { readonly _tag: string })._tag,
          "AuthorityDeniedError",
        );
        assert.notInclude(JSON.stringify(rejected.result), rawSecret);
      }).pipe(Effect.provide(makeTestLayer({ callerThreadId: childThreadId }))),
  );

  it.effect(
    "t3_mcp_exec fails closed with zero receipts when no SecretMcpExecutor is configured",
    () =>
      Effect.gen(function* () {
        yield* seedEdge({ leaseGeneration: 1 });
        const sql = yield* SqlClient.SqlClient;
        const opNoExec = OperationId.make("op-mcp-no-executor");

        const denied = yield* callTool("t3_mcp_exec", {
          threadId: childThreadId,
          serverName: "ci-tools-mcp",
          toolName: "read_build_status",
          secretRefs: [SecretRef.make("secret-ref:fedcba9876543210fedcba9876543210")],
          operationId: opNoExec,
          effectClass: "READ_ONLY",
        });
        assert.isDefined(denied);
        assert.isTrue(denied.isFailure);
        assert.strictEqual(
          (denied.result as { readonly _tag: string })._tag,
          "AuthorityDeniedError",
        );
        assert.strictEqual((denied.result as { readonly action: string }).action, "secrets_access");

        const rows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM phase2_operation_receipts
          WHERE operation_id = ${opNoExec}
        `;
        assert.strictEqual(rows[0]?.count ?? 0, 0);
      }).pipe(
        Effect.provide(makeTestLayer({ callerThreadId: childThreadId, withSecretExecutor: false })),
      ),
  );

  it.effect("t3_mcp_exec rejects cross-thread spoofing when caller is not input.threadId", () =>
    Effect.gen(function* () {
      yield* seedEdge({ leaseGeneration: 1 });
      const sql = yield* SqlClient.SqlClient;
      const validRef = SecretRef.make("secret-ref:fedcba9876543210fedcba9876543210");
      const opSpoof = OperationId.make("op-mcp-exec-spoof");

      const spoofed = yield* callTool("t3_mcp_exec", {
        threadId: childThreadId,
        serverName: "ci-tools-mcp",
        toolName: "read_build_status",
        secretRefs: [validRef],
        operationId: opSpoof,
        effectClass: "READ_ONLY",
      });
      assert.isDefined(spoofed);
      assert.isTrue(spoofed.isFailure);
      assert.strictEqual(
        (spoofed.result as { readonly _tag: string })._tag,
        "AuthorityDeniedError",
      );

      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM phase2_operation_receipts
        WHERE operation_id = ${opSpoof}
      `;
      assert.strictEqual(rows[0]?.count ?? 0, 0);
    }).pipe(Effect.provide(makeTestLayer({ callerThreadId: parentThreadId }))),
  );

  it.effect(
    "t3_edge_reconcile rejects cross-thread spoofing when caller does not own the edge",
    () =>
      Effect.gen(function* () {
        yield* seedEdge({ state: "UNKNOWN", leaseGeneration: 2 });
        const sql = yield* SqlClient.SqlClient;

        const spoofed = yield* callTool("t3_edge_reconcile", {
          edgeId,
          expectedLeaseGeneration: LeaseGeneration.make(2),
          effectClass: "READ_ONLY",
          operationId: OperationId.make("op-reconcile-spoof"),
          workspaceAmbiguous: false,
        });
        assert.isDefined(spoofed);
        assert.isTrue(spoofed.isFailure);
        assert.strictEqual(
          (spoofed.result as { readonly _tag: string })._tag,
          "AuthorityDeniedError",
        );

        const edgeRows = yield* sql<{ readonly state: string; readonly lease_generation: number }>`
          SELECT state, lease_generation
          FROM phase2_parent_edges
          WHERE edge_id = ${edgeId}
        `;
        assert.strictEqual(edgeRows[0]?.state, "UNKNOWN");
        assert.strictEqual(edgeRows[0]?.lease_generation, 2);
      }).pipe(Effect.provide(makeTestLayer({ callerThreadId: childThreadId }))),
  );

  it.effect(
    "enforces orchestration capability, read-only client refusal, and live-caller gate across Phase 2 control tools",
    () =>
      Effect.gen(function* () {
        const missingCap = yield* Effect.gen(function* () {
          yield* seedEdge({ state: "UNKNOWN", leaseGeneration: 1 });
          return yield* callTool("t3_edge_reconcile", {
            edgeId,
            expectedLeaseGeneration: LeaseGeneration.make(1),
            effectClass: "READ_ONLY",
          });
        }).pipe(Effect.provide(makeTestLayer({ capabilities: new Set() })));
        assert.isDefined(missingCap);
        assert.isTrue(missingCap.isFailure);
        assert.strictEqual(
          (missingCap.result as { readonly code: string }).code,
          "capability_denied",
        );

        const readOnlyClient = yield* Effect.gen(function* () {
          yield* seedEdge({ state: "ACTIVE", leaseGeneration: 1 });
          return yield* callTool("t3_approval_respond", {
            childThreadId,
            requestId: RuntimeRequestId.make("req-ro-client"),
            decision: "approve_scoped",
          });
        }).pipe(
          Effect.provide(
            makeTestLayer({
              client: { sessionId: "sess-ro", label: "ro-client", access: "read-only" },
            }),
          ),
        );
        assert.isDefined(readOnlyClient);
        assert.isTrue(readOnlyClient.isFailure);
        assert.strictEqual(
          (readOnlyClient.result as { readonly code: string }).code,
          "capability_denied",
        );

        const inactiveCaller = yield* Effect.gen(function* () {
          yield* seedEdge({ state: "ACTIVE", leaseGeneration: 1 });
          return yield* callTool("t3_mcp_exec", {
            serverName: "ci-tools-mcp",
            toolName: "read_build_status",
            secretRefs: [SecretRef.make("secret-ref:fedcba9876543210fedcba9876543210")],
            operationId: OperationId.make("op-inactive-caller"),
            effectClass: "READ_ONLY",
          });
        }).pipe(
          Effect.provide(makeTestLayer({ callerThreadId: childThreadId, activeRunId: null })),
        );
        assert.isDefined(inactiveCaller);
        assert.isTrue(inactiveCaller.isFailure);
        assert.strictEqual(
          (inactiveCaller.result as { readonly code: string }).code,
          "parent_not_active",
        );
      }),
  );

  it.effect(
    "t3_mcp_exec rejects linked callers, approval-required/plan modes, and approval-required ceiling",
    () =>
      Effect.gen(function* () {
        const validRef = SecretRef.make("secret-ref:fedcba9876543210fedcba9876543210");
        const cases: ReadonlyArray<{
          readonly label: string;
          readonly options: Parameters<typeof makeTestLayer>[0];
        }> = [
          {
            label: "linked client caller",
            options: {
              callerThreadId: childThreadId,
              client: {
                sessionId: "sess-linked",
                label: "remote-peer",
                access: "full-access",
                linked: true,
              },
            },
          },
          {
            label: "thread with linkOrigin even under full-access link",
            options: {
              callerThreadId: childThreadId,
              linkOrigin: {
                sessionId: "sess-link-origin",
                label: "remote-peer",
                access: "full-access",
              },
            },
          },
          {
            label: "approval-required runtime mode",
            options: {
              callerThreadId: childThreadId,
              runtimeMode: "approval-required",
            },
          },
          {
            label: "plan interaction mode",
            options: {
              callerThreadId: childThreadId,
              interactionMode: "plan",
            },
          },
          {
            label: "approval-required runtimeModeCeiling",
            options: {
              callerThreadId: childThreadId,
              runtimeModeCeiling: "approval-required",
            },
          },
        ];

        for (const [index, testCase] of cases.entries()) {
          const denied = yield* Effect.gen(function* () {
            yield* seedEdge({ state: "ACTIVE", leaseGeneration: 1 });
            return yield* callTool("t3_mcp_exec", {
              serverName: "ci-tools-mcp",
              toolName: "read_build_status",
              secretRefs: [validRef],
              operationId: OperationId.make(`op-linked-or-mode-${index}`),
              effectClass: "READ_ONLY",
            });
          }).pipe(Effect.provide(makeTestLayer(testCase.options)));
          assert.isDefined(denied, testCase.label);
          assert.isTrue(denied.isFailure, testCase.label);
          assert.strictEqual(
            (denied.result as { readonly code: string }).code,
            "capability_denied",
            testCase.label,
          );
        }
      }),
  );
});
