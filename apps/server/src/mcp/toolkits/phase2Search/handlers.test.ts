import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ScopedSearchResult,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { Tool } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as SearchService from "../../../phase2/search/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as Phase2SearchHandlers from "./handlers.ts";
import { Phase2SearchToolkit } from "./tools.ts";

const ENVIRONMENT_ID = EnvironmentId.make("env-phase2-search-mcp");
const CALLER_THREAD_ID = ThreadId.make("thread-phase2-search-caller");

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const makeSearchMcpTestLayer = () => {
  const serverConfigLayer = ServerConfig.layerTest("/workspace/phase2-search-mcp-test", {
    prefix: "t3-phase2-search-mcp-",
  }).pipe(Layer.provideMerge(NodeServices.layer));

  const searchLayer = SearchService.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, serverConfigLayer)),
  );

  return McpToolAccess.HandlersLayer.layer(Phase2SearchHandlers.layer).pipe(
    Layer.provideMerge(searchLayer),
  );
};

const makeInvocationScope = (
  threadId: ThreadId = CALLER_THREAD_ID,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENVIRONMENT_ID,
  requestNamespace: "session-phase2-search",
  thread: {
    threadId,
    providerSessionId: "session-phase2-search",
    providerInstanceId: ProviderInstanceId.make("antigravity"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const makeClientInvocationScope = (sessionId: string): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENVIRONMENT_ID,
  requestNamespace: `client-${sessionId}`,
  thread: undefined,
  client: {
    sessionId,
    label: "Authorized Client",
    access: "read-only",
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const isoAt = (secondOffset: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 11, 16, 13, 0, secondOffset)));

const buildThreadPayloadJson = (
  threadId: ThreadId,
  projectId: ProjectId,
  driver: ProviderDriverKind,
  timestamp: string,
) =>
  JSON.stringify({
    id: threadId,
    projectId,
    title: `Thread ${threadId}`,
    providerInstanceId: driver,
    driver,
    modelSelection: { instanceId: driver, model: "gemini-pro-neon" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    deletedAt: null,
  });

const buildMessagePayloadJson = (
  messageId: string,
  threadId: ThreadId,
  text: string,
  timestamp: string,
) =>
  JSON.stringify({
    id: messageId,
    threadId,
    runId: null,
    nodeId: null,
    role: "assistant",
    createdBy: "agent",
    creationSource: "provider",
    text,
    attachments: [],
    streaming: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  });

const seedSearchFixtures = Effect.fn("Phase2SearchMcpTest.seedFixtures")(function* (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind;
  readonly messageId: string;
  readonly text: string;
  readonly secondOffset: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const timestamp = isoAt(input.secondOffset);
  const threadPayload = buildThreadPayloadJson(
    input.threadId,
    input.projectId,
    input.driver,
    timestamp,
  );
  const messagePayload = buildMessagePayloadJson(
    input.messageId,
    input.threadId,
    input.text,
    timestamp,
  );

  yield* sql`
    INSERT OR IGNORE INTO projection_projects (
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
      ${input.projectId},
      ${input.projectId},
      0,
      ${`/workspace/${input.projectId}`},
      '[]',
      '[]',
      0,
      ${timestamp},
      ${timestamp},
      NULL
    )
  `;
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
      ${`Thread ${input.threadId}`},
      ${input.driver},
      ${input.driver},
      'full-access',
      'default',
      NULL,
      ${timestamp},
      ${timestamp},
      NULL,
      NULL,
      ${threadPayload}
    )
  `;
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
      ${timestamp},
      ${timestamp},
      ${messagePayload},
      ${input.text}
    )
  `;
});

describe("phase2Search MCP toolkit (t3_session_search)", () => {
  it("marks t3_session_search as readonly, non-destructive, and omits principalId from parameters", () => {
    const tool = Phase2SearchToolkit.tools.t3_session_search;
    assert.strictEqual(Context.getOrUndefined(tool.annotations, Tool.Readonly), true);
    assert.strictEqual(Context.getOrUndefined(tool.annotations, Tool.Destructive), false);
    assert.strictEqual(Context.getOrUndefined(tool.annotations, Tool.Idempotent), true);
    assert.isFalse("principalId" in tool.parametersSchema.fields);
  });

  it.effect(
    "derives principalId strictly from McpInvocationContext, defaults thread scope to its projectId, and blocks client_confidential access",
    () =>
      Effect.gen(function* () {
        const search = yield* SearchService.ScopedSearchService;
        const toolkit = yield* Phase2SearchToolkit;

        const internalProjectId = ProjectId.make("project-mcp-internal");
        const clientProjectId = ProjectId.make("project-mcp-client");
        const internalThreadId = ThreadId.make("thread-mcp-internal");
        const clientThreadId = ThreadId.make("thread-mcp-client");
        const clientPrincipal = "auditor-mcp-client";

        yield* seedSearchFixtures({
          projectId: internalProjectId,
          threadId: internalThreadId,
          driver: ProviderDriverKind.make("antigravity"),
          messageId: "msg-mcp-internal-1",
          text: "McpSessionAnchor_901 rotated sk-live-mcpSecretToken999999 cleanly.",
          secondOffset: 10,
        });
        yield* seedSearchFixtures({
          projectId: clientProjectId,
          threadId: clientThreadId,
          driver: ProviderDriverKind.make("claudeAgent"),
          messageId: "msg-mcp-client-1",
          text: "ClientExclusiveMcpToken_902 must remain isolated.",
          secondOffset: 20,
        });

        yield* search.reclassifyScope({
          projectId: internalProjectId,
          sensitivityScope: "internal_engineering",
        });
        yield* search.reclassifyScope({
          projectId: clientProjectId,
          sensitivityScope: "client_confidential",
        });
        yield* search.grantScope({
          principalId: CALLER_THREAD_ID,
          projectId: internalProjectId,
          sensitivityScope: "internal_engineering",
        });
        yield* search.grantScope({
          principalId: internalThreadId,
          projectId: internalProjectId,
          sensitivityScope: "internal_engineering",
        });
        yield* search.grantScope({
          principalId: internalThreadId,
          projectId: clientProjectId,
          sensitivityScope: "client_confidential",
        });
        yield* search.grantScope({
          principalId: clientPrincipal,
          projectId: clientProjectId,
          sensitivityScope: "client_confidential",
        });

        const sync = yield* search.syncIncremental({});
        assert.strictEqual(sync.indexedDocuments, 2);
        assert.isAtLeast(sync.scrubbedSecrets, 1);

        const callSearch = (
          params: {
            readonly query: string;
            readonly projectIds?: ReadonlyArray<ProjectId>;
          },
          scope: McpInvocationContext.McpInvocationScope = makeInvocationScope(),
        ) =>
          toolkit.handle("t3_session_search", params).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((chunk) => chunk.at(-1)!),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          );

        // Default caller thread principal hits internal project and never returns raw secret.
        const internalCall = yield* callSearch({ query: "McpSessionAnchor_901" });
        assert.isFalse(internalCall.isFailure);
        const internalResult = internalCall.result as ScopedSearchResult;
        assert.strictEqual(internalResult.verificationState, "EMIT");
        assert.strictEqual(internalResult.totalCount, 1);
        assert.strictEqual(internalResult.hits[0]?.projectId, internalProjectId);
        assert.notInclude(internalResult.hits[0]?.snippet ?? "", "sk-live-mcpSecretToken999999");

        // Targeted call against an ungranted client_confidential project fails closed as OrchestratorMcpFailure.
        const deniedCall = yield* callSearch({
          query: "ClientExclusiveMcpToken_902",
          projectIds: [clientProjectId],
        });
        assert.isTrue(deniedCall.isFailure);
        assert.isTrue(isMcpFailure(deniedCall.result));
        if (isMcpFailure(deniedCall.result)) {
          assert.strictEqual(deniedCall.result.code, "capability_denied");
          assert.notInclude(deniedCall.result.message, "ClientExclusiveMcpToken_902");
          assert.notInclude(deniedCall.result.message, clientThreadId);
        }

        // Spoofing principalId on tool params cannot elevate an ungranted caller to read client_confidential.
        const spoofedParams: {
          readonly query: string;
          readonly projectIds?: ReadonlyArray<ProjectId>;
        } = {
          query: "ClientExclusiveMcpToken_902",
          projectIds: [clientProjectId],
        };
        Object.assign(spoofedParams, { principalId: clientPrincipal });
        const spoofedCall = yield* callSearch(spoofedParams);
        assert.isTrue(spoofedCall.isFailure);
        assert.isTrue(isMcpFailure(spoofedCall.result));
        if (isMcpFailure(spoofedCall.result)) {
          assert.strictEqual(spoofedCall.result.code, "capability_denied");
        }

        // Thread caller with an explicit thread row defaults to its own projectId when projectIds is omitted.
        const threadDefaultScope = makeInvocationScope(internalThreadId);
        const threadScopedNoClient = yield* callSearch(
          { query: "ClientExclusiveMcpToken_902" },
          threadDefaultScope,
        );
        assert.isFalse(threadScopedNoClient.isFailure);
        const threadScopedResult = threadScopedNoClient.result as ScopedSearchResult;
        assert.strictEqual(threadScopedResult.totalCount, 0);
        assert.deepStrictEqual(threadScopedResult.hits, []);

        // Server-authenticated client caller with client_confidential grant can query the client project.
        const clientCall = yield* callSearch(
          {
            query: "ClientExclusiveMcpToken_902",
            projectIds: [clientProjectId],
          },
          makeClientInvocationScope(clientPrincipal),
        );
        assert.isFalse(clientCall.isFailure);
        const clientResult = clientCall.result as ScopedSearchResult;
        assert.strictEqual(clientResult.verificationState, "EMIT");
        assert.strictEqual(clientResult.totalCount, 1);
        assert.strictEqual(clientResult.hits[0]?.projectId, clientProjectId);
      }).pipe(Effect.provide(makeSearchMcpTestLayer())),
  );
});
