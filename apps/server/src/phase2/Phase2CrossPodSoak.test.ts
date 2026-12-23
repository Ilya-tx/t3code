import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AccountEpoch,
  AccountHandleId,
  type SetAccountPinInput,
} from "@t3tools/contracts/phase2/failover";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  EffectiveAuthority,
  LeaseGeneration,
  type OwnerOnlyAction,
  ParentEdgeId,
} from "@t3tools/contracts/phase2/control";
import {
  PHASE2_JOB_MEMORY_MAX_BYTES,
  type ReadJobMemoryInput,
} from "@t3tools/contracts/phase2/automation";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Headers from "effect/http/Headers";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AutomationService from "./automation/service.ts";
import * as Phase2Layers from "./Phase2Layers.ts";
import * as Phase2WsHandlers from "./Phase2WsHandlers.ts";

const BASE_TIME = DateTime.makeUnsafe("2026-12-16T12:00:00.000Z");

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

const ACCT_CLAUDE_A = AccountHandleId.make("acct-soak-claude-a");
const ACCT_CLAUDE_B = AccountHandleId.make("acct-soak-claude-b");

const ALL_OWNER_ONLY_ACTIONS: ReadonlyArray<OwnerOnlyAction> = [
  "live_deploy_restart",
  "git_push_pr",
  "external_send",
  "destructive_host_db",
  "secrets_access",
  "disallowed_model_spawn",
];

const ALL_PHASE2_MCP_TOOLS = [
  "t3_approval_respond",
  "t3_edge_reconcile",
  "t3_session_search",
  "t3_account_failover_status",
  "t3_automation_trigger",
  "t3_automation_memory",
] as const;

const encodeAuthority = Schema.encodeSync(Schema.fromJsonString(EffectiveAuthority));

const isoAtOffset = (seconds: number) => DateTime.formatIso(DateTime.add(BASE_TIME, { seconds }));

const makeBaseAuthority = (): EffectiveAuthority => ({
  explicitWorkspaceGrants: ["/repo/apps/server"],
  activeGuardPolicy: "allow",
  childCeiling: "auto-accept-edits",
  worktreeLease: "/repo/apps/server",
  leaseGeneration: LeaseGeneration.make(1),
  fullAccessNeverGrantsApproval: true,
  deniedOwnerOnlyActions: [...ALL_OWNER_ONLY_ACTIONS],
});

const seedProject = Effect.fn("Phase2Soak.seedProject")(function* (projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  const ts = isoAtOffset(1);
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
    )
    VALUES (
      ${projectId},
      ${projectId},
      0,
      ${`/workspace/${projectId}`},
      '[]',
      '[]',
      0,
      ${ts},
      ${ts},
      NULL
    )
  `;
});

const seedThread = Effect.fn("Phase2Soak.seedThread")(function* (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly providerDriver: ProviderDriverKind;
  readonly secondOffset: number;
  readonly runtimeMode?: RuntimeMode;
}) {
  const sql = yield* SqlClient.SqlClient;
  const ts = isoAtOffset(input.secondOffset);
  const runtimeMode = input.runtimeMode ?? "full-access";
  const payloadJson = JSON.stringify({
    id: input.threadId,
    projectId: input.projectId,
    title: `Soak ${input.threadId}`,
    providerInstanceId: input.providerDriver,
    driver: input.providerDriver,
    modelSelection: {
      instanceId: input.providerDriver,
      model: "test-model",
    },
    runtimeMode,
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    createdAt: ts,
    updatedAt: ts,
    archivedAt: null,
    deletedAt: null,
  });
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id,
      project_id,
      title,
      default_provider,
      provider_instance_id,
      runtime_mode,
      interaction_mode,
      active_provider_thread_id,
      created_at,
      updated_at,
      archived_at,
      deleted_at,
      payload_json
    )
    VALUES (
      ${input.threadId},
      ${input.projectId},
      ${`Soak ${input.threadId}`},
      ${input.providerDriver},
      ${input.providerDriver},
      ${runtimeMode},
      'default',
      NULL,
      ${ts},
      ${ts},
      NULL,
      NULL,
      ${payloadJson}
    )
  `;
});

const seedParentEdge = Effect.fn("Phase2Soak.seedParentEdge")(function* (input: {
  readonly edgeId: ParentEdgeId;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
}) {
  const sql = yield* SqlClient.SqlClient;
  const ts = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO phase2_parent_edges (
      edge_id,
      parent_thread_id,
      child_thread_id,
      lease_generation,
      state,
      authority_json,
      updated_at
    )
    VALUES (
      ${input.edgeId},
      ${input.parentThreadId},
      ${input.childThreadId},
      1,
      'ACTIVE',
      ${encodeAuthority(makeBaseAuthority())},
      ${ts}
    )
  `;
});

const seedScheduledTask = Effect.fn("Phase2Soak.seedScheduledTask")(function* (input: {
  readonly taskId: ScheduledTaskId;
  readonly projectId: ProjectId;
}) {
  const sql = yield* SqlClient.SqlClient;
  const ts = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO scheduled_tasks ${sql.insert({
      task_id: input.taskId,
      title: `Soak Automation ${input.taskId}`,
      prompt: "Execute supervised soak automation",
      enabled: 1,
      schedule_json:
        '{"type":"interval","everyMs":60000,"coalesceWindowSeconds":60,"dedupeTtlSeconds":3600}',
      project_id: input.projectId,
      thread_id: null,
      workspace_strategy_json: '{"type":"root"}',
      model_selection_json: '{"instanceId":"replay","model":"replay"}',
      runtime_mode: "auto",
      interaction_mode: "default",
      created_by: "user",
      creation_source: "web",
      created_at: ts,
      updated_at: ts,
      next_run_at: null,
      last_run_at: null,
      last_run_status: "never",
      last_run_error: null,
      run_count: 0,
    })}
  `;
});

const phase2Layers = Layer.merge(Phase2Layers.layerControl, Phase2Layers.layerPreOrchestration);

const makeSharedInfraLayer = (prefix: string) =>
  Layer.mergeAll(
    SqlitePersistence.layerMemory,
    ServerConfig.layerTest("/workspace/phase2-soak", { prefix }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

const makeWsFailoverScopeTestLayer = () => {
  const instanceClaudeA = ProviderInstanceId.make(ACCT_CLAUDE_A);
  const instanceClaudeB = ProviderInstanceId.make(ACCT_CLAUDE_B);
  const sharedDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const preBuiltPreOrchestration = Phase2Layers.layerPreOrchestration.pipe(
    Layer.provideMerge(sharedDb),
  );
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "phase2-ws-scopes-",
    name: "phase2-ws-scopes",
    databaseLayer: sharedDb,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
      McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId: instanceClaudeA,
        driver: CLAUDE_DRIVER,
        model: "claude-test",
        cwd: process.cwd(),
        capabilities: ClaudeProviderCapabilities,
        turns: [],
      }),
    ]),
    settings: {
      providerInstances: {
        [instanceClaudeA]: { driver: CLAUDE_DRIVER, enabled: true },
        [instanceClaudeB]: { driver: CLAUDE_DRIVER, enabled: true },
      },
    },
  }).pipe(Layer.provideMerge(preBuiltPreOrchestration));

  return Phase2Layers.layerControl.pipe(Layer.provideMerge(base));
};

describe("Phase 2 MCP wiring, and WS scopes", () => {
  it.effect(
    "wires all Phase 2 MCP tools deferred behind tool_search and executes them against shared Phase2Layers",
    () =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const registeredNames = server.tools.map(({ tool }) => tool.name);
        for (const name of ALL_PHASE2_MCP_TOOLS) {
          assert.include(registeredNames, name);
        }

        // No Phase 2 tool may request eager Claude alwaysLoad.
        const alwaysLoaded = server.tools
          .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
          .map(({ tool }) => tool.name);
        assert.deepStrictEqual(alwaysLoaded, []);

        const exposure = McpToolExposure.make(
          () =>
            server.tools.map(({ tool }) => ({
              name: tool.name,
              description: tool.description ?? "",
              inputSchema: tool.inputSchema,
            })),
          () => Effect.void,
        );

        // No tool is eagerly listed before tool_search.
        for (const name of ALL_PHASE2_MCP_TOOLS) {
          assert.isFalse(exposure.isListed("session-soak", name, "deferred"), name);
          assert.isFalse(exposure.isListed("session-soak", name, "deferred-proxy"), name);
        }

        // Representative tool_search queries discover all Phase 2 tools within deferred-proxy budget.
        const discovered = new Set<string>();
        for (const query of [
          "approval",
          "reconcile",
          "session search",
          "failover",
          "automation trigger",
          "automation memory",
        ]) {
          const { tools: matches } = yield* exposure.search("session-soak", query, {
            mode: "deferred-proxy",
          });
          for (const match of matches) {
            discovered.add(match.name);
          }
        }
        for (const name of ALL_PHASE2_MCP_TOOLS) {
          assert.isTrue(discovered.has(name), `expected tool_search to find ${name}`);
        }

        // Execute live MCP calls against the shared Phase 2 services.
        const threadId = ThreadId.make("thread-mcp-soak");
        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-phase2-soak"),
          requestNamespace: "session-mcp-soak",
          thread: {
            threadId,
            providerSessionId: "session-mcp-soak",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };
        const mcpClient = McpSchema.McpServerClient.of({
          clientId: 1,
          clientCapabilities: {},
          clientInfo: { name: "phase2-soak", version: "1.0.0" },
          protocolVersion: "2025-06-18",
          initializePayload: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "phase2-soak", version: "1.0.0" },
          },
          getClient: Effect.die("unused"),
        });

        const failoverStatus = yield* server
          .callTool({
            name: "t3_account_failover_status",
            arguments: { providerDriver: CLAUDE_DRIVER },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
        assert.isFalse(failoverStatus.isError);
        assert.deepInclude(failoverStatus.structuredContent as Record<string, unknown>, {
          threadId,
          providerDriver: CLAUDE_DRIVER,
          state: "BOUND",
        });

        const searchResult = yield* server
          .callTool({
            name: "t3_session_search",
            arguments: { query: "nonexistent_soak_token" },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
        assert.isFalse(searchResult.isError);
        assert.deepInclude(searchResult.structuredContent as Record<string, unknown>, { hits: [] });
      }).pipe(
        Effect.provide(
          McpHttpServer.layerPhase2Toolkits.pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provideMerge(phase2Layers),
            Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
            Layer.provideMerge(makeSharedInfraLayer("t3-phase2-mcp-soak-")),
          ),
        ),
      ),
  );

  it.effect(
    "WS phase2.control.listReviewEdges enforces orchestration:read scope and returns only live unresolved children without mutating state",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const projectA = ProjectId.make("project-ws-review-a");
        const projectB = ProjectId.make("project-ws-review-b");
        const parentA = ThreadId.make("thread-ws-review-parent-a");
        const parentB = ThreadId.make("thread-ws-review-parent-b");
        const childHuman = ThreadId.make("thread-ws-review-child-human");
        const childUnknown = ThreadId.make("thread-ws-review-child-unknown");
        const childActive = ThreadId.make("thread-ws-review-child-active");
        const childOtherProject = ThreadId.make("thread-ws-review-child-other-project");
        const childOtherParent = ThreadId.make("thread-ws-review-child-other-parent");
        const archivedParent = ThreadId.make("thread-ws-review-parent-archived");

        yield* seedProject(projectA);
        yield* seedProject(projectB);
        for (const threadId of [
          parentA,
          parentB,
          childHuman,
          childUnknown,
          childActive,
          childOtherParent,
          archivedParent,
        ]) {
          yield* seedThread({
            threadId,
            projectId: projectA,
            providerDriver: CLAUDE_DRIVER,
            secondOffset: 1,
          });
        }
        yield* seedThread({
          threadId: childOtherProject,
          projectId: projectB,
          providerDriver: CLAUDE_DRIVER,
          secondOffset: 1,
        });
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET archived_at = ${isoAtOffset(2)}
          WHERE thread_id = ${archivedParent}
        `;

        const edgeHuman = ParentEdgeId.make("edge-ws-review-human");
        const edgeUnknown = ParentEdgeId.make("edge-ws-review-unknown");
        const edgeActive = ParentEdgeId.make("edge-ws-review-active");
        const edgeOtherProject = ParentEdgeId.make("edge-ws-review-other-project");
        const edgeOtherParent = ParentEdgeId.make("edge-ws-review-other-parent");
        yield* seedParentEdge({
          edgeId: edgeHuman,
          parentThreadId: parentA,
          childThreadId: childHuman,
        });
        yield* seedParentEdge({
          edgeId: edgeUnknown,
          parentThreadId: parentA,
          childThreadId: childUnknown,
        });
        yield* seedParentEdge({
          edgeId: edgeActive,
          parentThreadId: parentA,
          childThreadId: childActive,
        });
        yield* seedParentEdge({
          edgeId: edgeOtherProject,
          parentThreadId: parentA,
          childThreadId: childOtherProject,
        });
        yield* seedParentEdge({
          edgeId: edgeOtherParent,
          parentThreadId: parentB,
          childThreadId: childOtherParent,
        });
        yield* sql`
          UPDATE phase2_parent_edges
          SET state = 'NEEDS_HUMAN_RECONCILE', lease_generation = 4, updated_at = ${isoAtOffset(10)}
          WHERE edge_id = ${edgeHuman}
        `;
        yield* sql`
          UPDATE phase2_parent_edges
          SET state = 'NEEDS_HUMAN_RECONCILE', lease_generation = 2, updated_at = ${isoAtOffset(8)}
          WHERE edge_id = ${edgeUnknown}
        `;
        yield* sql`
          UPDATE phase2_parent_edges
          SET state = 'RECONCILE', lease_generation = 3, updated_at = ${isoAtOffset(12)}
          WHERE edge_id = ${edgeOtherProject}
        `;
        yield* sql`
          UPDATE phase2_parent_edges
          SET state = 'NEEDS_HUMAN_RECONCILE', lease_generation = 5, updated_at = ${isoAtOffset(14)}
          WHERE edge_id = ${edgeOtherParent}
        `;

        const phase2TagSet = new Set<string>(Phase2WsHandlers.PHASE2_WS_RPC_TAGS);
        const instrumentedGroup = WsRpcGroup.middleware(RpcInstrumentation.RpcInstrumentation);
        type InstrumentedRpc = RpcGroup.Rpcs<typeof instrumentedGroup>;
        type Phase2WsRpcTag = (typeof Phase2WsHandlers.PHASE2_WS_RPC_TAGS)[number];
        const phase2RpcGroup = RpcGroup.make(
          ...Array.from(instrumentedGroup.requests.values()).filter(
            (rpc): rpc is Extract<InstrumentedRpc, { readonly _tag: Phase2WsRpcTag }> =>
              phase2TagSet.has(rpc._tag),
          ),
        );

        const callWsListReviewEdges = (
          threadId: ThreadId,
          scopes: ReadonlyArray<typeof AuthOrchestrationReadScope>,
        ) =>
          Effect.gen(function* () {
            const responses = yield* Queue.unbounded<unknown>();
            const server = yield* RpcServer.makeNoSerialization(phase2RpcGroup, {
              disableTracing: true,
              disableFatalDefects: true,
              onFromServer: (response) => Queue.offer(responses, response),
            }).pipe(
              Effect.provide(
                Phase2WsHandlers.layer.pipe(
                  Layer.merge(RpcAuthorization.layer(scopes)),
                  Layer.merge(
                    RpcInstrumentation.makeRpcInstrumentationLayer({
                      userAgent: undefined,
                      surface: undefined,
                    }),
                  ),
                ),
              ),
            );
            yield* server.write(0, {
              _tag: "Request",
              id: RpcMessage.RequestId(`ws-review-${threadId}-${scopes.length}`),
              tag: WS_METHODS.phase2ControlListReviewEdges,
              payload: { threadId },
              headers: Headers.empty,
            });
            const response = (yield* Queue.take(responses)) as {
              readonly _tag: string;
              readonly exit?: {
                readonly _tag: string;
                readonly value?: {
                  readonly edges: ReadonlyArray<{
                    readonly edgeId: ParentEdgeId;
                    readonly childThreadId: ThreadId;
                    readonly expectedLeaseGeneration: LeaseGeneration;
                    readonly state: string;
                  }>;
                };
                readonly cause?: {
                  readonly reasons?: ReadonlyArray<{
                    readonly _tag?: string;
                    readonly error?: { readonly _tag?: string };
                  }>;
                };
              };
            };
            assert.strictEqual(response._tag, "Exit", JSON.stringify(response));
            return response.exit!;
          });

        // Missing orchestration:read scope is rejected by RPC authorization.
        const unauthorized = yield* callWsListReviewEdges(parentA, []);
        assert.strictEqual(unauthorized._tag, "Failure");
        assert.strictEqual(
          unauthorized.cause?.reasons?.[0]?.error?._tag,
          "EnvironmentAuthorizationError",
        );

        // Authorized caller receives only parentA's live same-project unresolved children.
        const authorized = yield* callWsListReviewEdges(parentA, [AuthOrchestrationReadScope]);
        assert.strictEqual(authorized._tag, "Success", JSON.stringify(authorized));
        assert.deepStrictEqual(authorized.value, {
          edges: [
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
              state: "NEEDS_HUMAN_RECONCILE",
            },
          ],
        });

        // Paused NEEDS_HUMAN_RECONCILE edge remains untouched after WS read.
        const persistedHuman = yield* sql<{
          readonly state: string;
          readonly lease_generation: number;
        }>`
          SELECT state, lease_generation
          FROM phase2_parent_edges
          WHERE edge_id = ${edgeHuman}
        `;
        assert.deepStrictEqual(persistedHuman, [
          { state: "NEEDS_HUMAN_RECONCILE", lease_generation: 4 },
        ]);

        // Archived parent thread fails closed with AuthorityDeniedError.
        const archivedDenied = yield* callWsListReviewEdges(archivedParent, [
          AuthOrchestrationReadScope,
        ]);
        assert.strictEqual(archivedDenied._tag, "Failure");
        assert.strictEqual(archivedDenied.cause?.reasons?.[0]?.error?._tag, "AuthorityDeniedError");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          phase2Layers.pipe(Layer.provideMerge(makeSharedInfraLayer("phase2-ws-review-edges-"))),
        ),
      ),
  );

  it.effect(
    "WS enforces operate scope + metadataOnly for job memory reads and dual scope for account pins",
    () =>
      TestClock.setTime(DateTime.toEpochMillis(BASE_TIME)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const projectId = ProjectId.make("project-ws-phase2-scopes");
            const threadId = ThreadId.make("thread-ws-phase2-scopes");
            const taskId = ScheduledTaskId.make("task-ws-phase2-memory");

            yield* seedProject(projectId);
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("create-ws-phase2-scopes"),
              threadId,
              projectId,
              title: "WS Phase 2 Scopes",
              modelSelection: {
                instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
                model: "claude-test",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* seedScheduledTask({ taskId, projectId });

            const automation = yield* AutomationService.AutomationTriggerService;
            const notes = "# WS Job Memory\n- internal state ✓\n";
            const expectedBytes = new TextEncoder().encode(notes).byteLength;
            yield* automation.writeJobMemory({ taskId, contentMd: notes });

            const phase2TagSet = new Set<string>(Phase2WsHandlers.PHASE2_WS_RPC_TAGS);
            const instrumentedGroup = WsRpcGroup.middleware(RpcInstrumentation.RpcInstrumentation);
            type InstrumentedRpc = RpcGroup.Rpcs<typeof instrumentedGroup>;
            type Phase2WsRpcTag = (typeof Phase2WsHandlers.PHASE2_WS_RPC_TAGS)[number];
            const phase2RpcGroup = RpcGroup.make(
              ...Array.from(instrumentedGroup.requests.values()).filter(
                (rpc): rpc is Extract<InstrumentedRpc, { readonly _tag: Phase2WsRpcTag }> =>
                  phase2TagSet.has(rpc._tag),
              ),
            );

            const callWsRaw = (
              tag: Phase2WsRpcTag,
              payload: ReadJobMemoryInput | SetAccountPinInput,
              scopes: ReadonlyArray<AuthEnvironmentScope>,
            ) =>
              Effect.gen(function* () {
                const responses = yield* Queue.unbounded<unknown>();
                const server = yield* RpcServer.makeNoSerialization(phase2RpcGroup, {
                  disableTracing: true,
                  disableFatalDefects: true,
                  onFromServer: (response) => Queue.offer(responses, response),
                }).pipe(
                  Effect.provide(
                    Phase2WsHandlers.layer.pipe(
                      Layer.merge(RpcAuthorization.layer(scopes)),
                      Layer.merge(
                        RpcInstrumentation.makeRpcInstrumentationLayer({
                          userAgent: undefined,
                          surface: undefined,
                        }),
                      ),
                    ),
                  ),
                );
                yield* server.write(0, {
                  _tag: "Request",
                  id: RpcMessage.RequestId(`ws-${tag}-${scopes.join(",")}`),
                  tag,
                  payload,
                  headers: Headers.empty,
                });
                const response = (yield* Queue.take(responses)) as {
                  readonly _tag: string;
                  readonly exit?: {
                    readonly _tag: string;
                    readonly value?: Record<string, unknown>;
                    readonly cause?: {
                      readonly reasons?: ReadonlyArray<{
                        readonly error?: {
                          readonly _tag?: string;
                          readonly requiredPermission?: string;
                        };
                      }>;
                    };
                  };
                };
                assert.strictEqual(response._tag, "Exit", JSON.stringify(response));
                return response.exit!;
              });

            // Read-only WS session is denied both full and metadataOnly job memory reads.
            for (const payload of [{ taskId }, { taskId, metadataOnly: true }]) {
              const denied = yield* callWsRaw(WS_METHODS.phase2AutomationReadJobMemory, payload, [
                AuthOrchestrationReadScope,
              ]);
              assert.strictEqual(denied._tag, "Failure");
              assert.strictEqual(
                denied.cause?.reasons?.[0]?.error?._tag,
                "EnvironmentAuthorizationError",
              );
              assert.strictEqual(
                denied.cause?.reasons?.[0]?.error?.requiredPermission,
                AuthOrchestrationOperateScope,
              );
            }

            // Operator WS session receives size-only metadata when metadataOnly:true and full notes otherwise.
            const metaResult = yield* callWsRaw(
              WS_METHODS.phase2AutomationReadJobMemory,
              { taskId, metadataOnly: true },
              [AuthOrchestrationOperateScope],
            );
            assert.strictEqual(metaResult._tag, "Success", JSON.stringify(metaResult));
            assert.deepInclude(metaResult.value!, {
              taskId,
              contentMd: "",
              byteLen: expectedBytes,
              maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
            });

            const fullResult = yield* callWsRaw(
              WS_METHODS.phase2AutomationReadJobMemory,
              { taskId },
              [AuthOrchestrationOperateScope],
            );
            assert.strictEqual(fullResult._tag, "Success", JSON.stringify(fullResult));
            assert.deepInclude(fullResult.value!, {
              taskId,
              contentMd: notes,
              byteLen: expectedBytes,
              maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
            });

            // Pinning fails when either required scope is missing and succeeds with both.
            const pinPayload = {
              threadId,
              providerDriver: CLAUDE_DRIVER,
              pinned: true,
              expectedHandleId: ACCT_CLAUDE_A,
            };
            const missingOperate = yield* callWsRaw(WS_METHODS.phase2FailoverSetPin, pinPayload, [
              AuthProvidersManageScope,
            ]);
            assert.strictEqual(missingOperate._tag, "Failure");
            assert.strictEqual(
              missingOperate.cause?.reasons?.[0]?.error?.requiredPermission,
              AuthOrchestrationOperateScope,
            );

            const missingProviders = yield* callWsRaw(WS_METHODS.phase2FailoverSetPin, pinPayload, [
              AuthOrchestrationOperateScope,
            ]);
            assert.strictEqual(missingProviders._tag, "Failure");
            assert.strictEqual(
              missingProviders.cause?.reasons?.[0]?.error?.requiredPermission,
              AuthProvidersManageScope,
            );

            const pinned = yield* callWsRaw(WS_METHODS.phase2FailoverSetPin, pinPayload, [
              AuthProvidersManageScope,
              AuthOrchestrationOperateScope,
            ]);
            assert.strictEqual(pinned._tag, "Success", JSON.stringify(pinned));
            assert.strictEqual(pinned.value?.activeHandleId, ACCT_CLAUDE_A);
            assert.strictEqual(pinned.value?.accountEpoch, AccountEpoch.make(1));
            assert.strictEqual(pinned.value?.pinned, true);
          }).pipe(Effect.scoped, Effect.provide(makeWsFailoverScopeTestLayer())),
        ),
      ),
  );
});
