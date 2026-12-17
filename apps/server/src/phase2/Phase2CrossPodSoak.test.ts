import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AccountEpoch,
  AccountHandleId,
  type AdapterFenceBoundary,
  type AdapterFenceToken,
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSessionId,
  AutomationEventId,
  CommandId,
  EffectiveAuthority,
  EnvironmentId,
  type IngestAutomationEventInput,
  LeaseGeneration,
  OperationId,
  type OwnerOnlyAction,
  ParentEdgeId,
  PHASE2_JOB_MEMORY_MAX_BYTES,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ReadJobMemoryInput,
  RunId,
  type RuntimeMode,
  RuntimeRequestId,
  ScheduledTaskId,
  SecretRef,
  SecretRequestError,
  type SwitchHumanAccountInput,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { McpSchema, McpServer } from "effect/ai";
import { Command } from "effect/cli";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { Headers } from "effect/http";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { threadCommand, ThreadToolSessionConnector } from "../cli/thread.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as Guard from "../guard/Guard.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as AutomationService from "./automation/service.ts";
import { AutomationTestHooks } from "./automation/testHooks.ts";
import * as ControlService from "./control/service.ts";
import * as FailoverService from "./failover/service.ts";
import * as FailoverTestHooks from "./failover/testHooks.ts";
import * as Phase2Layers from "./Phase2Layers.ts";
import * as Phase2WsHandlers from "./Phase2WsHandlers.ts";
import * as SearchService from "./search/service.ts";
import * as SearchTestHooks from "./search/testHooks.ts";

const BASE_TIME = DateTime.makeUnsafe("2026-12-16T12:00:00.000Z");

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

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

const ALL_FENCE_BOUNDARIES: ReadonlyArray<AdapterFenceBoundary> = [
  "event_sink",
  "projection_writer",
  "mcp_mutation",
  "tool_write_bridge",
  "descendant_ingress",
];

const ALL_PHASE2_MCP_TOOLS = [
  "t3_approval_respond",
  "t3_edge_reconcile",
  "t3_mcp_exec",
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

const seedMessage = Effect.fn("Phase2Soak.seedMessage")(function* (input: {
  readonly messageId: string;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly secondOffset: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const ts = isoAtOffset(input.secondOffset);
  const payloadJson = JSON.stringify({
    id: input.messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: "assistant",
    createdBy: "agent",
    creationSource: "provider",
    text: input.text,
    attachments: [],
    streaming: false,
    createdAt: ts,
    updatedAt: ts,
  });
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id,
      thread_id,
      run_id,
      node_id,
      role,
      streaming,
      created_at,
      updated_at,
      payload_json,
      search_text
    )
    VALUES (
      ${input.messageId},
      ${input.threadId},
      NULL,
      NULL,
      'assistant',
      0,
      ${ts},
      ${ts},
      ${payloadJson},
      ${input.text}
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

const makeScopedSecretGuard = (allowed: {
  readonly threadId: ThreadId;
  readonly server: string;
  readonly tool: string;
}) => {
  const service = Guard.Guard.of({
    active: Effect.succeed(true),
    instructions: () => Effect.succeed(""),
    check: () =>
      Effect.succeed({
        verdict: "deny",
        ruleId: "soak-guard-default-deny",
        reason: "Direct guard check is denied by default in soak test.",
      }),
    answered: () =>
      Effect.succeed({
        verdict: "deny",
        ruleId: "soak-guard-default-deny",
        reason: "Guard answered fallback is denied by default in soak test.",
      }),
    checkMcp: ({ threadId, server, tool }) =>
      Effect.succeed(
        threadId === allowed.threadId && server === allowed.server && tool === allowed.tool
          ? { verdict: "allow" }
          : {
              verdict: "deny",
              ruleId: "soak-mcp-target-deny",
              reason: `Guard denied MCP target ${server}/${tool} for thread ${threadId}.`,
            },
      ),
  });
  return Layer.succeed(Guard.Guard, service);
};

const makeInMemorySecretRequests = (
  entries: ReadonlyArray<{
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
    readonly value: string;
  }>,
) => {
  const store = new Map<SecretRef, { readonly projectId: ProjectId; readonly value: string }>(
    entries.map((entry) => [entry.ref, { projectId: entry.projectId, value: entry.value }]),
  );
  let consumeCount = 0;
  const layer = Layer.succeed(
    SecretRequests.SecretRequests,
    SecretRequests.SecretRequests.of({
      answer: () => Effect.void,
      savedRef: () => Effect.succeedNone,
      consume: ({ ref, projectId }) =>
        Effect.suspend(() => {
          const entry = store.get(ref);
          if (entry === undefined || entry.projectId !== projectId || entry.value.length === 0) {
            return Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }));
          }
          store.delete(ref);
          consumeCount += 1;
          return Effect.succeed(entry.value);
        }),
      saveToFile: () => Effect.fail(new SecretRequestError({ reason: "not_a_file_request" })),
      savePasted: () => Effect.fail(new SecretRequestError({ reason: "store_failed" })),
    }),
  );
  return {
    layer,
    hasRef: (ref: SecretRef) => store.has(ref),
    consumeCount: () => consumeCount,
  };
};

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
    Layer.provide(
      Layer.succeed(
        FailoverTestHooks.AccountFailoverTestHooks,
        FailoverTestHooks.AccountFailoverTestHooks.of({
          accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
        }),
      ),
    ),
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

describe("Phase 2 Wave 2A — Cross-Pod Chaos Soak, MCP Wiring & CLI Parity", () => {
  it.effect(
    "interleaves D1 control, D2 mid-query grant revocation, D3 5-boundary failover fencing, and D4 duplicate flood + disable over shared SQLite and persists cleanly across restart",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        const sql = yield* SqlClient.SqlClient;
        const serverConfig = yield* ServerConfig.ServerConfig;

        const projectId = ProjectId.make("project-soak-internal");
        const foreignProjectId = ProjectId.make("project-soak-foreign");
        const parentThreadId = ThreadId.make("thread-soak-parent");
        const childThreadId = ThreadId.make("thread-soak-child");
        const antigravityThreadId = ThreadId.make("thread-soak-antigravity");
        const edgeId = ParentEdgeId.make("edge-soak-1");
        const taskId = ScheduledTaskId.make("task-soak-auto");
        const opId = OperationId.make("op-soak-secret-1");
        const run1 = RunId.make("run-soak-1");
        const run2 = RunId.make("run-soak-2");
        const secretRef = SecretRef.make("secret-ref:a1b2c3d4e5f60718293a4b5c6d7e8f90");
        const foreignSecretRef = SecretRef.make("secret-ref:0f1e2d3c4b5a69788796a5b4c3d2e1f0");
        const unconfiguredExecutorRef = SecretRef.make(
          "secret-ref:1234567890abcdef1234567890abcdef",
        );
        const scopedSecretValue = "soak-scoped-deployment-secret-9042";
        const principalId = "principal-soak-coordinator";
        const queryToken = "soak_chaos-v2/token+1";
        const rawSecretToken = "sk-live-soaksecret1234567890abcdef";

        yield* seedProject(projectId);
        yield* seedThread({
          threadId: parentThreadId,
          projectId,
          providerDriver: CLAUDE_DRIVER,
          secondOffset: 2,
        });
        yield* seedThread({
          threadId: childThreadId,
          projectId,
          providerDriver: CODEX_DRIVER,
          secondOffset: 3,
          runtimeMode: "auto-accept-edits",
        });
        yield* seedThread({
          threadId: antigravityThreadId,
          projectId,
          providerDriver: ANTIGRAVITY_DRIVER,
          secondOffset: 4,
          runtimeMode: "auto-accept-edits",
        });
        yield* seedMessage({
          messageId: "msg-soak-claude",
          threadId: parentThreadId,
          text: `Claude saw ${queryToken} with leaked credential ${rawSecretToken}`,
          secondOffset: 5,
        });
        yield* seedMessage({
          messageId: "msg-soak-codex",
          threadId: childThreadId,
          text: `Codex verified ${queryToken} on worker pool`,
          secondOffset: 6,
        });
        yield* seedMessage({
          messageId: "msg-soak-antigravity",
          threadId: antigravityThreadId,
          text: `Antigravity cross-checked ${queryToken} cleanly`,
          secondOffset: 7,
        });
        yield* seedParentEdge({ edgeId, parentThreadId, childThreadId });
        yield* seedScheduledTask({ taskId, projectId });

        const ftsMatchedGate = yield* Deferred.make<void>();
        const allowReverifyGate = yield* Deferred.make<void>();
        let pauseNextQuery = false;

        const drainedTokens: Array<AdapterFenceToken> = [];
        const enqueuedEvents: Array<IngestAutomationEventInput> = [];

        const accountPool = new Map<ProviderDriverKind, ReadonlyArray<AccountHandleId>>([
          [CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]],
        ]);
        const scopedGuard = makeScopedSecretGuard({
          threadId: childThreadId,
          server: "vault-stdio",
          tool: "read_deployment_tag",
        });
        const secretRequests = makeInMemorySecretRequests([
          { ref: secretRef, projectId, value: scopedSecretValue },
          { ref: foreignSecretRef, projectId: foreignProjectId, value: "foreign-project-secret" },
          {
            ref: unconfiguredExecutorRef,
            projectId,
            value: "unconfigured-executor-secret",
          },
        ]);
        let secretExecCount = 0;

        const buildPhase2Layer = (includeMidQueryBarrier: boolean) =>
          Phase2Layers.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(SqlClient.SqlClient, sql),
                Layer.succeed(ServerConfig.ServerConfig, serverConfig),
                scopedGuard,
                secretRequests.layer,
                Layer.succeed(
                  ControlService.SecretMcpExecutor,
                  ControlService.SecretMcpExecutor.of({
                    execute: (input) =>
                      Effect.sync(() => {
                        assert.strictEqual(input.projectId, projectId);
                        assert.strictEqual(input.resolvedSecrets.get(secretRef), scopedSecretValue);
                        secretExecCount += 1;
                        return {
                          output: JSON.stringify({
                            serverName: input.serverName,
                            toolName: input.toolName,
                            status: "ok",
                          }),
                          provenance: `mcp-exec:${input.serverName}:${input.toolName}:refs=${input.secretRefs.length}`,
                        };
                      }),
                  }),
                ),
                Layer.succeed(
                  FailoverTestHooks.AccountFailoverTestHooks,
                  FailoverTestHooks.AccountFailoverTestHooks.of({
                    accountPool,
                    onEpochDrain: (token) =>
                      Effect.sync(() => {
                        drainedTokens.push(token);
                      }),
                  }),
                ),
                Layer.succeed(
                  AutomationTestHooks,
                  AutomationTestHooks.of({
                    onEnqueueSupervisedTask: (input) =>
                      Effect.sync(() => {
                        enqueuedEvents.push(input);
                      }),
                  }),
                ),
                ...(includeMidQueryBarrier
                  ? [
                      Layer.succeed(
                        SearchTestHooks.ScopedSearchTestHooks,
                        SearchTestHooks.ScopedSearchTestHooks.of({
                          afterFtsMatch: Effect.suspend(() => {
                            if (!pauseNextQuery) return Effect.void;
                            pauseNextQuery = false;
                            return Deferred.succeed(ftsMatchedGate, undefined).pipe(
                              Effect.andThen(Deferred.await(allowReverifyGate)),
                            );
                          }),
                        }),
                      ),
                    ]
                  : []),
              ),
            ),
          );

        const persistedOutcomeHash = yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const search = yield* SearchService.ScopedSearchService;
          const failover = yield* FailoverService.AccountFailoverService;
          const fenceGuard = yield* FailoverService.AdapterFenceGuard;
          const automation = yield* AutomationService.AutomationTriggerService;

          // Baseline D2: classify project, grant scope, sync incrementally across all 3 providers.
          yield* search.reclassifyScope({
            projectId,
            sensitivityScope: "internal_engineering",
          });
          yield* search.grantScope({
            principalId,
            projectId,
            sensitivityScope: "internal_engineering",
          });
          const synced = yield* search.syncIncremental({});
          assert.isAtLeast(synced.indexedDocuments, 3);
          assert.isAtLeast(synced.scrubbedSecrets, 1);

          const baselineSearch = yield* search.queryScoped({
            query: queryToken,
            principalId,
          });
          assert.strictEqual(baselineSearch.verificationState, "EMIT");
          assert.strictEqual(baselineSearch.totalCount, 3);
          assert.deepStrictEqual(baselineSearch.hits.map((hit) => hit.providerDriver).toSorted(), [
            ANTIGRAVITY_DRIVER,
            CLAUDE_DRIVER,
            CODEX_DRIVER,
          ]);
          for (const hit of baselineSearch.hits) {
            assert.notInclude(hit.snippet, rawSecretToken);
          }

          // Baseline D3: bind Account A at epoch 1.
          const bound = yield* failover.switchHumanAccount({
            threadId: parentThreadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: run1,
          });
          assert.strictEqual(bound.accountEpoch, AccountEpoch.make(1));

          const staleToken: AdapterFenceToken = {
            threadId: parentThreadId,
            runId: run1,
            accountEpoch: AccountEpoch.make(1),
          };
          for (const boundary of ALL_FENCE_BOUNDARIES) {
            yield* fenceGuard.assertActive(staleToken, boundary);
          }

          // Suspend a D2 query between FTS match and final re-verification.
          pauseNextQuery = true;
          const pausedQueryFiber = yield* search
            .queryScoped({
              query: `${queryToken} pool`,
              principalId,
            })
            .pipe(Effect.result, Effect.forkScoped);

          yield* Deferred.await(ftsMatchedGate);

          const resetsAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 30 }));
          const duplicateEventId = AutomationEventId.make("evt-soak-dup-1");
          const occurredAt = DateTime.formatIso(yield* DateTime.now);

          // Interleave ALL 4 engines concurrently against the single shared SQLite connection.
          const [d1Summary, d3Summary, d2Revoked, d4Summary] = yield* Effect.all(
            [
              // D1: approval narrow, owner-only denial, secret MCP receipt, reconcile adopt + lease bump.
              Effect.gen(function* () {
                const narrowed = yield* control.respondApproval({
                  parentThreadId,
                  childThreadId,
                  requestId: RuntimeRequestId.make("req-soak-narrow"),
                  decision: "narrow",
                  narrowedScope: "/repo/apps/server/src",
                });
                assert.strictEqual(narrowed.state, "NARROWED");

                const deniedOwnerOnly = yield* control
                  .respondApproval({
                    parentThreadId,
                    childThreadId,
                    requestId: RuntimeRequestId.make("req-soak-owner"),
                    decision: "approve_scoped",
                    reason: "git push origin main and live deploy",
                  })
                  .pipe(Effect.flip);
                assert.strictEqual(deniedOwnerOnly._tag, "AuthorityDeniedError");

                const deniedTarget = yield* control
                  .execSecretMcp({
                    threadId: childThreadId,
                    serverName: "vault-stdio",
                    toolName: "unexpected_tool",
                    secretRefs: [secretRef],
                    operationId: OperationId.make("op-soak-secret-wrong-tool"),
                    effectClass: "EXTERNAL_SIDE_EFFECT",
                  })
                  .pipe(Effect.flip);
                assert.strictEqual(deniedTarget._tag, "AuthorityDeniedError");
                assert.isTrue(secretRequests.hasRef(secretRef));
                assert.strictEqual(secretExecCount, 0);

                const deniedMissingEdge = yield* control
                  .execSecretMcp({
                    threadId: antigravityThreadId,
                    serverName: "vault-stdio",
                    toolName: "read_deployment_tag",
                    secretRefs: [secretRef],
                    operationId: OperationId.make("op-soak-secret-no-edge"),
                    effectClass: "EXTERNAL_SIDE_EFFECT",
                  })
                  .pipe(Effect.flip);
                assert.strictEqual(deniedMissingEdge._tag, "AuthorityDeniedError");
                assert.isTrue(secretRequests.hasRef(secretRef));
                assert.strictEqual(secretExecCount, 0);

                const deniedForeignSecret = yield* control
                  .execSecretMcp({
                    threadId: childThreadId,
                    serverName: "vault-stdio",
                    toolName: "read_deployment_tag",
                    secretRefs: [foreignSecretRef],
                    operationId: OperationId.make("op-soak-secret-foreign-project"),
                    effectClass: "EXTERNAL_SIDE_EFFECT",
                  })
                  .pipe(Effect.flip);
                assert.strictEqual(deniedForeignSecret._tag, "AuthorityDeniedError");
                assert.isTrue(secretRequests.hasRef(foreignSecretRef));
                assert.strictEqual(secretExecCount, 0);

                const execResult = yield* control.execSecretMcp({
                  threadId: childThreadId,
                  serverName: "vault-stdio",
                  toolName: "read_deployment_tag",
                  secretRefs: [secretRef],
                  operationId: opId,
                  effectClass: "EXTERNAL_SIDE_EFFECT",
                });
                assert.isFalse(secretRequests.hasRef(secretRef));
                assert.strictEqual(secretRequests.consumeCount(), 1);
                assert.strictEqual(secretExecCount, 1);
                assert.notInclude(JSON.stringify(execResult), scopedSecretValue);

                const adopted = yield* control.reconcileEdge({
                  edgeId,
                  operationId: opId,
                  expectedLeaseGeneration: LeaseGeneration.make(1),
                  effectClass: "EXTERNAL_SIDE_EFFECT",
                });
                assert.strictEqual(adopted.state, "ADOPTED");
                assert.strictEqual(adopted.adoptedReceipt?.operationId, opId);

                const retried = yield* control.reconcileEdge({
                  edgeId,
                  expectedLeaseGeneration: LeaseGeneration.make(1),
                  effectClass: "READ_ONLY",
                });
                assert.strictEqual(retried.state, "RETRY_FENCED");
                assert.strictEqual(retried.leaseGeneration, LeaseGeneration.make(2));

                const staleLease = yield* control
                  .reconcileEdge({
                    edgeId,
                    expectedLeaseGeneration: LeaseGeneration.make(1),
                    effectClass: "READ_ONLY",
                  })
                  .pipe(Effect.flip);
                assert.strictEqual(staleLease._tag, "StaleLeaseError");

                return execResult.receipt.outcomeHash;
              }),

              // D3: failover A -> B and assert stale epoch-1 fencing across ALL 5 boundaries.
              Effect.gen(function* () {
                const rotated = yield* failover.failoverBetweenTurns({
                  threadId: parentThreadId,
                  runId: run2,
                  providerDriver: CLAUDE_DRIVER,
                  failedHandleId: ACCT_CLAUDE_A,
                  expectedEpoch: AccountEpoch.make(1),
                  resetsAt,
                });
                assert.strictEqual(rotated.state, "ROTATED");
                assert.strictEqual(rotated.activeHandleId, ACCT_CLAUDE_B);
                assert.strictEqual(rotated.accountEpoch, AccountEpoch.make(2));
                assert.strictEqual(drainedTokens.length, 1);
                assert.strictEqual(drainedTokens[0]?.accountEpoch, AccountEpoch.make(1));

                for (const boundary of ALL_FENCE_BOUNDARIES) {
                  const fenced = yield* fenceGuard
                    .assertActive(staleToken, boundary)
                    .pipe(Effect.flip);
                  assert.strictEqual(fenced._tag, "StaleAccountFencedError");
                  assert.strictEqual(fenced.boundary, boundary);
                  assert.strictEqual(fenced.tokenEpoch, AccountEpoch.make(1));
                  assert.strictEqual(fenced.activeEpoch, AccountEpoch.make(2));
                  assert.strictEqual(fenced.handleId, ACCT_CLAUDE_B);
                }

                const activeToken: AdapterFenceToken = {
                  threadId: parentThreadId,
                  runId: run2,
                  accountEpoch: AccountEpoch.make(2),
                };
                for (const boundary of ALL_FENCE_BOUNDARIES) {
                  yield* fenceGuard.assertActive(activeToken, boundary);
                }
                return rotated;
              }),

              // D2: revoke grant while query is suspended between FTS match and re-verify.
              search.grantScope({
                principalId,
                projectId,
                sensitivityScope: "internal_engineering",
                revoke: true,
              }),

              // D4: concurrent duplicate event storm + bounded job memory + one-click disable.
              Effect.gen(function* () {
                const burst = yield* Effect.all(
                  Array.from({ length: 8 }, () =>
                    automation.ingestEvent({
                      taskId,
                      eventId: duplicateEventId,
                      source: "ci.webhook",
                      occurredAt,
                      payloadSummary: "concurrent build failure",
                    }),
                  ),
                  { concurrency: "unbounded" },
                );
                const enqueuedCount = burst.filter(
                  (entry) => entry.outcome === "ENQUEUED_SUPERVISED_TASK",
                ).length;
                const dedupedCount = burst.filter((entry) => entry.outcome === "DEDUPED").length;
                assert.strictEqual(enqueuedCount, 1);
                assert.strictEqual(dedupedCount, 7);
                assert.strictEqual(enqueuedEvents.length, 1);

                const savedMemory = yield* automation.writeJobMemory({
                  taskId,
                  contentMd: "# Soak state\n- lastEvent: evt-soak-dup-1\n",
                });
                assert.strictEqual(
                  savedMemory.contentMd,
                  "# Soak state\n- lastEvent: evt-soak-dup-1\n",
                );

                const tooLarge = yield* automation
                  .writeJobMemory({
                    taskId,
                    contentMd: "x".repeat(PHASE2_JOB_MEMORY_MAX_BYTES + 1),
                  })
                  .pipe(Effect.flip);
                assert.strictEqual(tooLarge._tag, "JobMemoryLimitError");

                const disabled = yield* automation.disableAutomation({
                  taskId,
                  reason: "soak stop",
                });
                assert.strictEqual(disabled.enabled, false);
                assert.isAtLeast(disabled.cancelledPendingCount, 1);

                const rejectedAfterDisable = yield* automation
                  .ingestEvent({
                    taskId,
                    eventId: AutomationEventId.make("evt-soak-after-disable"),
                    source: "ci.webhook",
                    occurredAt,
                  })
                  .pipe(Effect.flip);
                assert.strictEqual(rejectedAfterDisable._tag, "AutomationDisabledError");

                return disabled;
              }),
            ],
            { concurrency: "unbounded" },
          );

          assert.isNotNull(d2Revoked.revokedAt);
          assert.strictEqual(d3Summary.accountEpoch, AccountEpoch.make(2));
          assert.strictEqual(d4Summary.enabled, false);

          // Unblock the suspended D2 query; re-verification must detect the epoch bump and suppress all output.
          yield* Deferred.succeed(allowReverifyGate, undefined);
          const pausedOutcome = yield* Fiber.join(pausedQueryFiber);
          assert.strictEqual(pausedOutcome._tag, "Failure");
          if (pausedOutcome._tag === "Failure") {
            assert.strictEqual(pausedOutcome.failure._tag, "SearchGrantRevokedError");
            if (pausedOutcome.failure._tag === "SearchGrantRevokedError") {
              assert.isAbove(
                pausedOutcome.failure.observedEpoch,
                pausedOutcome.failure.expectedEpoch,
              );
            }
          }

          // Post-revocation repeat of the previously cached baseline query must also fail closed with zero leaks.
          const postRevoke = yield* search.queryScoped({
            query: queryToken,
            principalId,
          });
          assert.strictEqual(postRevoke.verificationState, "SUPPRESS_ALL");
          assert.strictEqual(postRevoke.totalCount, 0);
          assert.deepStrictEqual(postRevoke.hits, []);

          return d1Summary;
        }).pipe(Effect.provide(buildPhase2Layer(true)));

        // Advance TestClock past Account A's 30-minute cooldown, then re-instantiate ALL 4 Phase 2
        // services from scratch over the exact same SQLite database to prove clean persistence across restart.
        yield* TestClock.adjust("31 minutes");

        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const search = yield* SearchService.ScopedSearchService;
          const failover = yield* FailoverService.AccountFailoverService;
          const fenceGuard = yield* FailoverService.AdapterFenceGuard;
          const automation = yield* AutomationService.AutomationTriggerService;

          // D1 persistence: leaseGeneration remains 2 and secret receipt remains idempotent.
          const staleRestartLease = yield* control
            .reconcileEdge({
              edgeId,
              expectedLeaseGeneration: LeaseGeneration.make(1),
              effectClass: "READ_ONLY",
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleRestartLease._tag, "StaleLeaseError");
          const replaySecret = yield* control.execSecretMcp({
            threadId: childThreadId,
            serverName: "vault-stdio",
            toolName: "read_deployment_tag",
            secretRefs: [secretRef],
            operationId: opId,
            effectClass: "EXTERNAL_SIDE_EFFECT",
          });
          assert.strictEqual(replaySecret.receipt.outcomeHash, persistedOutcomeHash);
          assert.isFalse(secretRequests.hasRef(secretRef));
          assert.strictEqual(secretRequests.consumeCount(), 1);
          assert.strictEqual(secretExecCount, 1);

          const deniedSpentSecret = yield* control
            .execSecretMcp({
              threadId: childThreadId,
              serverName: "vault-stdio",
              toolName: "read_deployment_tag",
              secretRefs: [secretRef],
              operationId: OperationId.make("op-soak-secret-spent"),
              effectClass: "EXTERNAL_SIDE_EFFECT",
            })
            .pipe(Effect.flip);
          assert.strictEqual(deniedSpentSecret._tag, "AuthorityDeniedError");
          assert.strictEqual(secretExecCount, 1);

          // D2 persistence: revoked principal stays suppressed after fresh service instantiation.
          const restartSearch = yield* search.queryScoped({
            query: queryToken,
            principalId,
          });
          assert.strictEqual(restartSearch.verificationState, "SUPPRESS_ALL");
          assert.strictEqual(restartSearch.totalCount, 0);
          assert.deepStrictEqual(restartSearch.hits, []);

          // D3 persistence: active account B at epoch 2, cooldown expired after 31m, epoch 1 still fenced.
          const status = yield* failover.getStatus({
            threadId: parentThreadId,
            providerDriver: CLAUDE_DRIVER,
          });
          assert.strictEqual(status.activeHandleId, ACCT_CLAUDE_B);
          assert.strictEqual(status.accountEpoch, AccountEpoch.make(2));
          assert.strictEqual(status.humanFloorEpoch, AccountEpoch.make(1));
          assert.deepStrictEqual(status.cooldowns, []);

          const staleToken: AdapterFenceToken = {
            threadId: parentThreadId,
            runId: run1,
            accountEpoch: AccountEpoch.make(1),
          };
          for (const boundary of ALL_FENCE_BOUNDARIES) {
            const fenced = yield* fenceGuard.assertActive(staleToken, boundary).pipe(Effect.flip);
            assert.strictEqual(fenced._tag, "StaleAccountFencedError");
          }

          // D4 persistence: job memory survives restart and disabled automation refuses new events.
          const persistedMemory = yield* automation.readJobMemory({ taskId });
          assert.strictEqual(
            persistedMemory.contentMd,
            "# Soak state\n- lastEvent: evt-soak-dup-1\n",
          );
          const stillDisabled = yield* automation
            .ingestEvent({
              taskId,
              eventId: AutomationEventId.make("evt-soak-post-restart"),
              source: "ci.webhook",
              occurredAt: DateTime.formatIso(yield* DateTime.now),
            })
            .pipe(Effect.flip);
          assert.strictEqual(stillDisabled._tag, "AutomationDisabledError");
        }).pipe(Effect.provide(buildPhase2Layer(false)));

        // Without an explicitly provided SecretMcpExecutor, host secret execution stays disabled and fails closed.
        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const deniedWithoutExecutor = yield* control
            .execSecretMcp({
              threadId: childThreadId,
              serverName: "vault-stdio",
              toolName: "read_deployment_tag",
              secretRefs: [unconfiguredExecutorRef],
              operationId: OperationId.make("op-soak-no-executor"),
              effectClass: "EXTERNAL_SIDE_EFFECT",
            })
            .pipe(Effect.flip);
          assert.strictEqual(deniedWithoutExecutor._tag, "AuthorityDeniedError");
          assert.isTrue(secretRequests.hasRef(unconfiguredExecutorRef));
        }).pipe(
          Effect.provide(
            Phase2Layers.layerControl.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(SqlClient.SqlClient, sql),
                  scopedGuard,
                  secretRequests.layer,
                ),
              ),
            ),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(makeSharedInfraLayer("t3-phase2-soak-"))),
  );

  it.effect(
    "wires all 7 Phase 2 MCP tools deferred behind tool_search and executes them against shared Phase2Layers",
    () =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const registeredNames = server.tools.map(({ tool }) => tool.name);
        for (const name of ALL_PHASE2_MCP_TOOLS) {
          assert.include(registeredNames, name);
        }

        // None of the 7 Phase 2 tools may request eager Claude alwaysLoad.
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

        // None of the 7 tools are eagerly listed before tool_search.
        for (const name of ALL_PHASE2_MCP_TOOLS) {
          assert.isFalse(exposure.isListed("session-soak", name, "deferred"), name);
          assert.isFalse(exposure.isListed("session-soak", name, "deferred-proxy"), name);
        }

        // Representative tool_search queries discover all 7 Phase 2 tools within deferred-proxy budget.
        const discovered = new Set<string>();
        for (const query of [
          "approval",
          "reconcile",
          "secret mcp",
          "session search",
          "failover",
          "automation trigger",
          "automation memory",
        ]) {
          const matches = yield* exposure.search("session-soak", query, {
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
        assert.deepInclude(searchResult.structuredContent as Record<string, unknown>, {
          verificationState: "SUPPRESS_ALL",
          totalCount: 0,
        });
      }).pipe(
        Effect.provide(
          McpHttpServer.layerPhase2Toolkits.pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provideMerge(Phase2Layers.layer),
            Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
            Layer.provideMerge(makeSharedInfraLayer("t3-phase2-mcp-soak-")),
          ),
        ),
      ),
  );

  it.effect(
    "exposes t3 thread search CLI parity delegating to t3_session_search for JSON and SUPPRESS_ALL text modes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-search-cli-" });
        yield* persistServerRuntimeState({
          path: path.join(baseDir, "userdata", "server-runtime.json"),
          state: yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port: 3_773,
          }),
        });

        const projectId = ProjectId.make("project-cli-search");
        const receivedCalls: Array<{
          readonly tool: string;
          readonly args: Record<string, unknown>;
        }> = [];

        const runSearch = (args: ReadonlyArray<string>, searchResponse: Record<string, unknown>) =>
          Command.runWith(threadCommand, { version: "0.0.0" })([
            "search",
            ...args,
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provideService(ThreadToolSessionConnector, () =>
              Effect.succeed({
                call: (tool, toolArgs) => {
                  receivedCalls.push({ tool, args: toolArgs });
                  if (tool === "t3_project_list") {
                    return Effect.succeed({
                      structuredContent: {
                        projects: [{ id: projectId, title: "CLI Search", workspaceRoot: baseDir }],
                        nextCursor: null,
                      },
                    });
                  }
                  if (tool === "t3_session_search") {
                    return Effect.succeed({ structuredContent: searchResponse });
                  }
                  return Effect.die(`unexpected tool call: ${tool}`);
                },
              }),
            ),
          );

        yield* runSearch(["ERR_POOL_EXHAUSTED", "--project", projectId, "--limit", "5", "--json"], {
          grantEpoch: 3,
          verificationState: "EMIT",
          totalCount: 1,
          hits: [
            {
              threadId: "thread-cli-hit-1",
              projectId,
              providerDriver: "codex",
              sourceKind: "subagent",
              snippet: "ERR_POOL_EXHAUSTED in worker pool",
              rank: -1.25,
              createdAt: "2026-12-16T12:00:00.000Z",
              provenance: {
                projectId,
                sensitivityScope: "internal_engineering",
                provenanceState: "clean",
                grantEpoch: 3,
              },
            },
          ],
        });

        const jsonPayload = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
          readonly verificationState: string;
          readonly totalCount: number;
          readonly hits: ReadonlyArray<{ readonly threadId: string }>;
        };
        assert.strictEqual(jsonPayload.verificationState, "EMIT");
        assert.strictEqual(jsonPayload.totalCount, 1);
        assert.strictEqual(jsonPayload.hits[0]?.threadId, "thread-cli-hit-1");

        const searchCall = receivedCalls.find((entry) => entry.tool === "t3_session_search");
        assert.deepStrictEqual(searchCall?.args, {
          query: "ERR_POOL_EXHAUSTED",
          projectIds: [projectId],
          limit: 5,
        });

        yield* runSearch(["revoked_secret_query"], {
          grantEpoch: 4,
          verificationState: "SUPPRESS_ALL",
          totalCount: 0,
          hits: [],
        });

        const suppressedLine = String((yield* TestConsole.logLines).at(-1));
        assert.include(suppressedLine.toLowerCase(), "suppressed");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            NetService.layer,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
          ),
        ),
      ),
  );

  it.effect(
    "WS phase2.search.queryScoped binds principalId to authenticated sessionId and blocks caller spoofing",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const projectId = ProjectId.make("project-ws-search-iso");
        const threadId = ThreadId.make("thread-ws-search-iso");
        const grantedSessionId = AuthSessionId.make("session-granted-a");
        const attackerSessionId = AuthSessionId.make("session-attacker-b");
        const grantedPrincipal = `ws-session:${grantedSessionId}`;

        yield* seedProject(projectId);
        yield* seedThread({
          threadId,
          projectId,
          providerDriver: ProviderDriverKind.make("claudeAgent"),
          secondOffset: 1,
        });
        yield* seedMessage({
          messageId: "msg-ws-confidential-1",
          threadId,
          text: "CONFIDENTIAL_WS_CANARY_TOKEN_9911 isolated snippet",
          secondOffset: 2,
        });

        const search = yield* SearchService.ScopedSearchService;
        yield* search.reclassifyScope({
          projectId,
          sensitivityScope: "client_confidential",
        });
        yield* search.syncIncremental({ projectId });
        yield* search.grantScope({
          principalId: grantedPrincipal,
          projectId,
          sensitivityScope: "client_confidential",
        });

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

        const callWsSearchRaw = (
          sessionId: AuthSessionId,
          claimedPrincipalId: string,
          projectIds?: ReadonlyArray<ProjectId>,
        ) =>
          Effect.gen(function* () {
            const responses = yield* Queue.unbounded<unknown>();
            const server = yield* RpcServer.makeNoSerialization(phase2RpcGroup, {
              disableTracing: true,
              disableFatalDefects: true,
              onFromServer: (response) => Queue.offer(responses, response),
            }).pipe(
              Effect.provide(
                Phase2WsHandlers.layer({ sessionId }).pipe(
                  Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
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
              id: RpcMessage.RequestId(`ws-search-${sessionId}`),
              tag: WS_METHODS.phase2SearchQueryScoped,
              payload: {
                principalId: claimedPrincipalId,
                query: "CONFIDENTIAL_WS_CANARY_TOKEN_9911",
                ...(projectIds === undefined ? {} : { projectIds }),
                limit: 10,
              },
              headers: Headers.empty,
            });
            const response = (yield* Queue.take(responses)) as {
              readonly _tag: string;
              readonly exit?: {
                readonly _tag: string;
                readonly value?: {
                  readonly verificationState: string;
                  readonly totalCount: number;
                  readonly hits: ReadonlyArray<{ readonly threadId: string }>;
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

        // Attacker session spoofing grantedSessionId's principalId with explicit projectIds gets uniform denial.
        const spoofedExplicit = yield* callWsSearchRaw(attackerSessionId, grantedPrincipal, [
          projectId,
        ]);
        assert.strictEqual(spoofedExplicit._tag, "Failure");
        assert.strictEqual(
          spoofedExplicit.cause?.reasons?.[0]?.error?._tag,
          "UnknownProvenanceError",
        );

        // Attacker session spoofing grantedSessionId's principalId with omitted projectIds gets SUPPRESS_ALL.
        const spoofedAll = yield* callWsSearchRaw(attackerSessionId, grantedPrincipal);
        assert.strictEqual(spoofedAll._tag, "Success", JSON.stringify(spoofedAll));
        assert.strictEqual(spoofedAll.value?.verificationState, "SUPPRESS_ALL");
        assert.strictEqual(spoofedAll.value?.totalCount, 0);
        assert.strictEqual(spoofedAll.value?.hits.length, 0);

        // Granted session succeeds regardless of what principalId it passes in the payload.
        const legitimate = yield* callWsSearchRaw(grantedSessionId, "ignored-client-claim", [
          projectId,
        ]);
        assert.strictEqual(legitimate._tag, "Success", JSON.stringify(legitimate));
        assert.strictEqual(legitimate.value?.verificationState, "EMIT");
        assert.strictEqual(legitimate.value?.totalCount, 1);
        assert.strictEqual(legitimate.value?.hits[0]?.threadId, threadId);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Phase2Layers.layer.pipe(
            Layer.provideMerge(makeSharedInfraLayer("phase2-ws-search-iso-")),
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
        const sessionId = AuthSessionId.make("session-ws-review-1");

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
          SET state = 'UNKNOWN', lease_generation = 2, updated_at = ${isoAtOffset(8)}
          WHERE edge_id = ${edgeUnknown}
        `;
        yield* sql`
          UPDATE phase2_parent_edges
          SET state = 'RECONCILE', lease_generation = 3, updated_at = ${isoAtOffset(12)}
          WHERE edge_id = ${edgeOtherProject}
        `;
        yield* sql`
          UPDATE phase2_parent_edges
          SET state = 'UNKNOWN', lease_generation = 5, updated_at = ${isoAtOffset(14)}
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
                Phase2WsHandlers.layer({ sessionId }).pipe(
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
              state: "UNKNOWN",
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
          Phase2Layers.layer.pipe(
            Layer.provideMerge(makeSharedInfraLayer("phase2-ws-review-edges-")),
          ),
        ),
      ),
  );

  it.effect(
    "WS enforces operate scope + metadataOnly for job memory reads and dual scope for failover account switches",
    () =>
      TestClock.setTime(DateTime.toEpochMillis(BASE_TIME)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const projectId = ProjectId.make("project-ws-phase2-scopes");
            const threadId = ThreadId.make("thread-ws-phase2-scopes");
            const taskId = ScheduledTaskId.make("task-ws-phase2-memory");
            const sessionId = AuthSessionId.make("session-ws-phase2-scopes");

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
              payload: ReadJobMemoryInput | SwitchHumanAccountInput,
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
                    Phase2WsHandlers.layer({ sessionId }).pipe(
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

            // Switching human account fails when either required scope is missing and succeeds with both.
            const switchPayload = {
              threadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(0),
              expectedHandleId: ACCT_CLAUDE_A,
            };
            const missingOperate = yield* callWsRaw(
              WS_METHODS.phase2FailoverSwitchHumanAccount,
              switchPayload,
              [AuthProvidersManageScope],
            );
            assert.strictEqual(missingOperate._tag, "Failure");
            assert.strictEqual(
              missingOperate.cause?.reasons?.[0]?.error?.requiredPermission,
              AuthOrchestrationOperateScope,
            );

            const missingProviders = yield* callWsRaw(
              WS_METHODS.phase2FailoverSwitchHumanAccount,
              switchPayload,
              [AuthOrchestrationOperateScope],
            );
            assert.strictEqual(missingProviders._tag, "Failure");
            assert.strictEqual(
              missingProviders.cause?.reasons?.[0]?.error?.requiredPermission,
              AuthProvidersManageScope,
            );

            const switched = yield* callWsRaw(
              WS_METHODS.phase2FailoverSwitchHumanAccount,
              switchPayload,
              [AuthProvidersManageScope, AuthOrchestrationOperateScope],
            );
            assert.strictEqual(switched._tag, "Success", JSON.stringify(switched));
            assert.strictEqual(switched.value?.activeHandleId, ACCT_CLAUDE_A);
            assert.strictEqual(switched.value?.accountEpoch, AccountEpoch.make(1));
            assert.strictEqual(switched.value?.humanFloorEpoch, AccountEpoch.make(1));
          }).pipe(Effect.scoped, Effect.provide(makeWsFailoverScopeTestLayer())),
        ),
      ),
  );
});
