// oxlint-disable effecttsgo/node-builtin-import -- Tests verify the on-disk search-v2.sqlite watermark and sidecar tables directly.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  UnknownProvenanceError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { scrubSecrets } from "./SecretScrubber.ts";
import * as SearchService from "./service.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

const isUnknownProvenanceError = Schema.is(UnknownProvenanceError);

const isoAt = (secondOffset: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 11, 16, 14, 0, secondOffset)));

const makeHardeningLayer = () => {
  const serverConfigLayer = ServerConfig.layerTest("/workspace/phase2-search-hardening", {
    prefix: "t3-phase2-search-hardening-",
  }).pipe(Layer.provideMerge(NodeServices.layer));

  return SearchService.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, serverConfigLayer)),
  );
};

const seedProject = Effect.fn("Phase2SearchHardeningTest.seedProject")(function* (
  projectId: ProjectId,
  secondOffset = 1,
) {
  const sql = yield* SqlClient.SqlClient;
  const ts = isoAt(secondOffset);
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

const seedThread = Effect.fn("Phase2SearchHardeningTest.seedThread")(function* (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly driver: ProviderDriverKind;
  readonly secondOffset?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const ts = isoAt(input.secondOffset ?? 2);
  const payloadJson = JSON.stringify({
    id: input.threadId,
    projectId: input.projectId,
    title: `Thread ${input.threadId}`,
    providerInstanceId: input.driver,
    driver: input.driver,
    modelSelection: { instanceId: input.driver, model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId },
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
      ${`Thread ${input.threadId}`},
      ${input.driver},
      ${input.driver},
      'full-access',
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

const seedMessage = Effect.fn("Phase2SearchHardeningTest.seedMessage")(function* (input: {
  readonly messageId: string;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly secondOffset: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const ts = isoAt(input.secondOffset);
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

const seedDynamicToolTurnItem = Effect.fn("Phase2SearchHardeningTest.seedDynamicToolTurnItem")(
  function* (input: {
    readonly turnItemId: string;
    readonly threadId: ThreadId;
    readonly ordinal: number;
    readonly secondOffset: number;
    readonly status?: string;
    readonly toolName: string;
    readonly toolInput: unknown;
    readonly toolOutput: unknown;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const ts = isoAt(input.secondOffset);
    const status = input.status ?? "completed";
    const payloadJson = JSON.stringify({
      id: input.turnItemId,
      threadId: input.threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal,
      type: "dynamic_tool",
      status,
      title: input.toolName,
      toolName: input.toolName,
      input: input.toolInput,
      output: input.toolOutput,
      startedAt: ts,
      completedAt: ts,
      updatedAt: ts,
    });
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
        payload_json,
        inline_work_output
      )
      VALUES (
        ${input.turnItemId},
        ${input.threadId},
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        ${input.ordinal},
        'dynamic_tool',
        ${status},
        ${ts},
        ${payloadJson},
        0
      )
    `;
  },
);

describe("Phase 2 ScopedSearchService hardening regressions", () => {
  it("scrubs JWTs, DPoP headers, lowercase bearer, sk_live_/sk_test_, ASIA, glpat-, and JSON-escaped webhook tokens", () => {
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.sig_abcDEF123456";
    const dpop = "Authorization: DPoP dpopProofToken_987654";
    const lowerBearer = "bearer lower_bearer_secret_456";
    const stripeLive = "sk_live_51syntheticStripeKey999";
    const stripeTest = "sk_test_51syntheticTestKey888";
    const awsTemp = "ASIAIOSFODNN7EXAMPLE";
    const gitlabPat = "glpat-syntheticGitLabToken12";
    const jsonWebhook = String.raw`{"hook":"https:\/\/example.invalid\/api\/hooks\/chan_1\/wh_secret_tok_555"}`;
    const jsonV1Webhook = String.raw`{"hook":"https:\/\/example.invalid\/v1\/hooks\/0123456789abcdef\/chan_1\/wh_v1_tok_666"}`;

    const sample = [
      jwt,
      dpop,
      lowerBearer,
      stripeLive,
      stripeTest,
      awsTemp,
      gitlabPat,
      jsonWebhook,
      jsonV1Webhook,
    ].join("\n");

    const scrubbed = scrubSecrets(sample);
    assert.isAtLeast(scrubbed.scrubbedCount, 9);
    for (const secret of [
      jwt,
      "dpopProofToken_987654",
      "lower_bearer_secret_456",
      stripeLive,
      stripeTest,
      awsTemp,
      gitlabPat,
      "wh_secret_tok_555",
      "wh_v1_tok_666",
    ]) {
      assert.notInclude(scrubbed.scrubbedText, secret);
    }
    assert.include(scrubbed.scrubbedText, "Authorization: DPoP [redacted]");
    assert.include(scrubbed.scrubbedText, "bearer [redacted]");
    assert.include(scrubbed.scrubbedText, String.raw`\/api\/hooks\/chan_1\/[redacted]`);
  });

  it.effect(
    "handles NUL bytes and control characters in queryScoped without FTS5 syntax errors",
    () =>
      Effect.gen(function* () {
        const search = yield* SearchService.ScopedSearchService;
        const projectId = ProjectId.make("project-hardening-nul");
        const threadId = ThreadId.make("thread-hardening-nul");
        const principalId = "principal-hardening-nul";

        yield* seedProject(projectId);
        yield* seedThread({ threadId, projectId, driver: ANTIGRAVITY_DRIVER });
        yield* seedMessage({
          messageId: "msg-nul-1",
          threadId,
          text: "ControlCharSafe_ab_anchor survives NUL sanitization.",
          secondOffset: 10,
        });

        yield* search.reclassifyScope({
          projectId,
          sensitivityScope: "internal_engineering",
        });
        yield* search.grantScope({
          principalId,
          projectId,
          sensitivityScope: "internal_engineering",
        });

        const nulOnly = yield* search.queryScoped({
          query: "\u0000\u0007\u001b",
          principalId,
        });
        assert.strictEqual(nulOnly.verificationState, "SUPPRESS_ALL");
        assert.strictEqual(nulOnly.totalCount, 0);
        assert.deepStrictEqual(nulOnly.hits, []);

        const embeddedNul = yield* search.queryScoped({
          query: "ControlCharSafe_\u0000ab_anchor",
          principalId,
        });
        assert.strictEqual(embeddedNul.verificationState, "EMIT");
        assert.strictEqual(embeddedNul.totalCount, 1);
        assert.strictEqual(embeddedNul.hits[0]?.threadId, threadId);
      }).pipe(Effect.provide(makeHardeningLayer())),
  );

  it.effect(
    "indexes structured dynamic_tool object/array payloads across providers and excludes waiting status",
    () =>
      Effect.gen(function* () {
        const search = yield* SearchService.ScopedSearchService;
        const projectId = ProjectId.make("project-hardening-dynamic-tool");
        const principalId = "principal-hardening-dynamic-tool";
        const claudeThreadId = ThreadId.make("thread-dyn-claude");
        const codexThreadId = ThreadId.make("thread-dyn-codex");
        const agyThreadId = ThreadId.make("thread-dyn-agy");

        yield* seedProject(projectId);
        yield* seedThread({ threadId: claudeThreadId, projectId, driver: CLAUDE_DRIVER });
        yield* seedThread({ threadId: codexThreadId, projectId, driver: CODEX_DRIVER });
        yield* seedThread({ threadId: agyThreadId, projectId, driver: ANTIGRAVITY_DRIVER });

        yield* seedDynamicToolTurnItem({
          turnItemId: "item-dyn-claude",
          threadId: claudeThreadId,
          ordinal: 1,
          secondOffset: 10,
          toolName: "mcp_search",
          toolInput: { query: "dyn_structured_claude_901", nested: ["arr_tok_1"] },
          toolOutput: [{ type: "text", text: "Result ok Authorization: DPoP dpop_dyn_secret_1" }],
        });
        yield* seedDynamicToolTurnItem({
          turnItemId: "item-dyn-codex",
          threadId: codexThreadId,
          ordinal: 1,
          secondOffset: 11,
          toolName: "apply_patch",
          toolInput: { files: ["src/dyn_structured_codex_902.ts"] },
          toolOutput: { ok: true, key: "glpat-dynCodexSecret12345" },
        });
        yield* seedDynamicToolTurnItem({
          turnItemId: "item-dyn-agy",
          threadId: agyThreadId,
          ordinal: 1,
          secondOffset: 12,
          toolName: "browser_eval",
          toolInput: ["dyn_structured_agy_903", { mode: "headless" }],
          toolOutput: { status: 200 },
        });
        yield* seedDynamicToolTurnItem({
          turnItemId: "item-dyn-waiting",
          threadId: agyThreadId,
          ordinal: 2,
          secondOffset: 13,
          status: "waiting",
          toolName: "pending_gate",
          toolInput: { token: "dyn_waiting_excluded_904" },
          toolOutput: null,
        });

        yield* search.reclassifyScope({
          projectId,
          sensitivityScope: "internal_engineering",
        });
        yield* search.grantScope({
          principalId,
          projectId,
          sensitivityScope: "internal_engineering",
        });

        const claudeRes = yield* search.queryScoped({
          query: "dyn_structured_claude_901",
          principalId,
        });
        assert.strictEqual(claudeRes.totalCount, 1);
        assert.strictEqual(claudeRes.hits[0]?.providerDriver, CLAUDE_DRIVER);
        assert.notInclude(claudeRes.hits[0]?.snippet ?? "", "dpop_dyn_secret_1");

        const codexRes = yield* search.queryScoped({
          query: "src/dyn_structured_codex_902.ts",
          principalId,
        });
        assert.strictEqual(codexRes.totalCount, 1);
        assert.strictEqual(codexRes.hits[0]?.providerDriver, CODEX_DRIVER);
        assert.notInclude(codexRes.hits[0]?.snippet ?? "", "glpat-dynCodexSecret12345");

        const agyRes = yield* search.queryScoped({
          query: "dyn_structured_agy_903",
          principalId,
        });
        assert.strictEqual(agyRes.totalCount, 1);
        assert.strictEqual(agyRes.hits[0]?.providerDriver, ANTIGRAVITY_DRIVER);

        const waitingRes = yield* search.queryScoped({
          query: "dyn_waiting_excluded_904",
          principalId,
        });
        assert.strictEqual(waitingRes.totalCount, 0);
        assert.deepStrictEqual(waitingRes.hits, []);
      }).pipe(Effect.provide(makeHardeningLayer())),
  );

  it.effect(
    "persists watermark cursors, skips historical rescans, and purges soft-deleted and moved threads",
    () =>
      Effect.gen(function* () {
        const search = yield* SearchService.ScopedSearchService;
        const sql = yield* SqlClient.SqlClient;
        const config = yield* ServerConfig.ServerConfig;

        const internalProjectId = ProjectId.make("project-hardening-wm-internal");
        const unknownProjectId = ProjectId.make("project-hardening-wm-unknown");
        const principalId = "principal-hardening-wm";
        const threadKeep = ThreadId.make("thread-wm-keep");
        const threadDelete = ThreadId.make("thread-wm-delete");
        const threadMove = ThreadId.make("thread-wm-move");

        yield* seedProject(internalProjectId, 1);
        yield* seedProject(unknownProjectId, 2);
        yield* seedThread({
          threadId: threadKeep,
          projectId: internalProjectId,
          driver: CODEX_DRIVER,
        });
        yield* seedThread({
          threadId: threadDelete,
          projectId: internalProjectId,
          driver: CLAUDE_DRIVER,
        });
        yield* seedThread({
          threadId: threadMove,
          projectId: internalProjectId,
          driver: ANTIGRAVITY_DRIVER,
        });

        yield* seedMessage({
          messageId: "msg-wm-keep",
          threadId: threadKeep,
          text: "wm_keep_token_801 steady baseline",
          secondOffset: 10,
        });
        yield* seedMessage({
          messageId: "msg-wm-delete",
          threadId: threadDelete,
          text: "wm_deleted_token_802 will be soft deleted",
          secondOffset: 11,
        });
        yield* seedMessage({
          messageId: "msg-wm-move",
          threadId: threadMove,
          text: "wm_moved_token_803 will move to unknown",
          secondOffset: 12,
        });

        yield* search.reclassifyScope({
          projectId: internalProjectId,
          sensitivityScope: "internal_engineering",
        });
        yield* search.grantScope({
          principalId,
          projectId: internalProjectId,
          sensitivityScope: "internal_engineering",
        });

        const firstSync = yield* search.syncIncremental({});
        assert.strictEqual(firstSync.indexedDocuments, 3);

        // Verify watermark rows exist in search-v2.sqlite.
        const sidecarDb = new NodeSqlite.DatabaseSync(
          NodePath.join(config.stateDir, "search-v2.sqlite"),
        );
        try {
          const wmRows = sidecarDb
            .prepare(
              "SELECT source_key AS sourceKey FROM phase2_search_cursors WHERE source_key LIKE 'watermark:%' ORDER BY source_key ASC",
            )
            .all() as unknown as ReadonlyArray<{ readonly sourceKey: string }>;
          assert.deepStrictEqual(
            wmRows.map((row) => row.sourceKey),
            ["watermark:messages", "watermark:threads", "watermark:turn_items"],
          );
        } finally {
          sidecarDb.close();
        }

        // Mutating an already-watermarked row WITHOUT bumping updated_at must NOT cause a rescan.
        yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET search_text = 'wm_unbumped_historical_rescan_canary_899'
          WHERE message_id = 'msg-wm-keep'
        `;
        const noRescanSync = yield* search.syncIncremental({});
        assert.strictEqual(noRescanSync.indexedDocuments, 0);

        const canaryMissing = yield* search.queryScoped({
          query: "wm_unbumped_historical_rescan_canary_899",
          principalId,
        });
        assert.strictEqual(canaryMissing.totalCount, 0);

        // Soft-delete threadDelete and move threadMove to an unclassified project.
        const deleteTs = isoAt(50);
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = ${deleteTs}, updated_at = ${deleteTs}
          WHERE thread_id = ${threadDelete}
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET project_id = ${unknownProjectId}, updated_at = ${deleteTs}
          WHERE thread_id = ${threadMove}
        `;

        const purgeSync = yield* search.syncIncremental({});
        assert.strictEqual(purgeSync.indexedDocuments, 0);

        const deletedRes = yield* search.queryScoped({
          query: "wm_deleted_token_802",
          principalId,
        });
        assert.strictEqual(deletedRes.totalCount, 0);

        const movedRes = yield* search.queryScoped({
          query: "wm_moved_token_803",
          principalId,
        });
        assert.strictEqual(movedRes.totalCount, 0);
      }).pipe(Effect.provide(makeHardeningLayer())),
  );

  it.effect(
    "returns uniform UnknownProvenanceError denial on targeted projectIds and post-filter totalCount when stale hits are dropped",
    () =>
      Effect.gen(function* () {
        const search = yield* SearchService.ScopedSearchService;
        const sql = yield* SqlClient.SqlClient;
        const principalId = "principal-hardening-oracle";

        const internalProj = ProjectId.make("project-hardening-oracle-internal");
        const ungrantedClientProj = ProjectId.make("project-hardening-oracle-client");
        const restrictedProj = ProjectId.make("project-hardening-oracle-restricted");
        const nonexistentProj = ProjectId.make("project-hardening-oracle-missing");

        const internalThreadKeep = ThreadId.make("thread-oracle-keep");
        const internalThreadStale = ThreadId.make("thread-oracle-stale");

        yield* seedProject(internalProj, 1);
        yield* seedProject(ungrantedClientProj, 2);
        yield* seedProject(restrictedProj, 3);
        yield* seedThread({
          threadId: internalThreadKeep,
          projectId: internalProj,
          driver: CLAUDE_DRIVER,
        });
        yield* seedThread({
          threadId: internalThreadStale,
          projectId: internalProj,
          driver: CODEX_DRIVER,
        });

        yield* seedMessage({
          messageId: "msg-oracle-keep",
          threadId: internalThreadKeep,
          text: "post_filter_shared_950 live document",
          secondOffset: 10,
        });
        yield* seedMessage({
          messageId: "msg-oracle-stale",
          threadId: internalThreadStale,
          text: "post_filter_shared_950 stale deleted without updated_at bump",
          secondOffset: 11,
        });

        yield* search.reclassifyScope({
          projectId: internalProj,
          sensitivityScope: "internal_engineering",
        });
        yield* search.reclassifyScope({
          projectId: ungrantedClientProj,
          sensitivityScope: "client_confidential",
        });
        yield* search.reclassifyScope({
          projectId: restrictedProj,
          sensitivityScope: "restricted_secret",
        });
        yield* search.grantScope({
          principalId,
          projectId: internalProj,
          sensitivityScope: "internal_engineering",
        });

        const synced = yield* search.syncIncremental({});
        assert.strictEqual(synced.indexedDocuments, 2);

        // Soft-delete internalThreadStale with an earlier timestamp so sidecar still returns it and PRE_RANK_FILTER drops it.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = ${isoAt(1)}
          WHERE thread_id = ${internalThreadStale}
        `;

        const filteredRes = yield* search.queryScoped({
          query: "post_filter_shared_950",
          principalId,
          limit: 10,
        });
        assert.strictEqual(filteredRes.verificationState, "EMIT");
        assert.strictEqual(filteredRes.hits.length, 1);
        assert.strictEqual(filteredRes.totalCount, 1);
        assert.strictEqual(filteredRes.hits[0]?.threadId, internalThreadKeep);

        // Uniform fail-closed denial across ungranted client_confidential, restricted_secret, and nonexistent projects.
        const states: Array<string> = [];
        for (const targetProj of [ungrantedClientProj, restrictedProj, nonexistentProj]) {
          const exit = yield* Effect.exit(
            search.queryScoped({
              query: "anything",
              principalId,
              projectIds: [targetProj],
            }),
          );
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            const err = Cause.squash(exit.cause);
            assert.isTrue(isUnknownProvenanceError(err));
            if (isUnknownProvenanceError(err)) {
              states.push(err.provenanceState);
            }
          }
        }
        assert.deepStrictEqual(states, ["unknown", "unknown", "unknown"]);
      }).pipe(Effect.provide(makeHardeningLayer())),
  );
});
