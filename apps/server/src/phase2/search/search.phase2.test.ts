import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProjectId,
  ProviderDriverKind,
  SearchGrantRevokedError,
  ThreadId,
  UnknownProvenanceError,
  type ScopedSearchResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as SearchService from "./service.ts";
import * as SearchTestHooks from "./testHooks.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

const isSearchGrantRevokedError = Schema.is(SearchGrantRevokedError);
const isUnknownProvenanceError = Schema.is(UnknownProvenanceError);

const isoAtSecond = (secondOffset: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 11, 16, 12, 0, secondOffset)));

const modelForDriver = (driver: ProviderDriverKind) => {
  switch (driver) {
    case CLAUDE_DRIVER:
      return "claude-sonnet-4-5";
    case CODEX_DRIVER:
      return "codex-default";
    case ANTIGRAVITY_DRIVER:
      return "antigravity-default";
    default:
      return "default-model";
  }
};

const makeSearchTestLayer = (hooks?: SearchTestHooks.ScopedSearchTestHooks["Service"]) => {
  const serverConfigLayer = ServerConfig.layerTest("/workspace/phase2-search-test", {
    prefix: "t3-phase2-search-test-",
  }).pipe(Layer.provideMerge(NodeServices.layer));

  const baseLayer =
    hooks === undefined
      ? Layer.mergeAll(SqlitePersistence.layerMemory, serverConfigLayer)
      : Layer.mergeAll(
          SqlitePersistence.layerMemory,
          serverConfigLayer,
          Layer.succeed(
            SearchTestHooks.ScopedSearchTestHooks,
            SearchTestHooks.ScopedSearchTestHooks.of(hooks),
          ),
        );

  return SearchService.layer.pipe(Layer.provideMerge(baseLayer));
};

const seedProject = Effect.fn("Phase2SearchTest.seedProject")(function* (input: {
  readonly projectId: ProjectId;
  readonly title?: string;
  readonly workspaceRoot?: string;
  readonly secondOffset?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const timestamp = isoAtSecond(input.secondOffset ?? 1);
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
      ${input.projectId},
      ${input.title ?? input.projectId},
      0,
      ${input.workspaceRoot ?? `/workspace/${input.projectId}`},
      '[]',
      '[]',
      0,
      ${timestamp},
      ${timestamp},
      NULL
    )
  `;
});

const seedThread = Effect.fn("Phase2SearchTest.seedThread")(function* (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly providerDriver: ProviderDriverKind;
  readonly title?: string;
  readonly secondOffset?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const timestamp = isoAtSecond(input.secondOffset ?? 2);
  const title = input.title ?? `Thread ${input.threadId}`;
  const payloadJson = JSON.stringify({
    id: input.threadId,
    projectId: input.projectId,
    title,
    providerInstanceId: input.providerDriver,
    driver: input.providerDriver,
    modelSelection: {
      instanceId: input.providerDriver,
      model: modelForDriver(input.providerDriver),
    },
    runtimeMode: "full-access",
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
    createdAt: timestamp,
    updatedAt: timestamp,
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
      ${title},
      ${input.providerDriver},
      ${input.providerDriver},
      'full-access',
      'default',
      NULL,
      ${timestamp},
      ${timestamp},
      NULL,
      NULL,
      ${payloadJson}
    )
  `;
});

const seedMessage = Effect.fn("Phase2SearchTest.seedMessage")(function* (input: {
  readonly messageId: string;
  readonly threadId: ThreadId;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly secondOffset: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const timestamp = isoAtSecond(input.secondOffset);
  const payloadJson = JSON.stringify({
    id: input.messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: input.role,
    createdBy: input.role === "user" ? "user" : "agent",
    creationSource: input.role === "user" ? "web" : "provider",
    text: input.text,
    attachments: [],
    streaming: false,
    createdAt: timestamp,
    updatedAt: timestamp,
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
      ${input.role},
      0,
      ${timestamp},
      ${timestamp},
      ${payloadJson},
      ${input.text}
    )
  `;
});

const seedTurnItem = Effect.fn("Phase2SearchTest.seedTurnItem")(function* (input: {
  readonly turnItemId: string;
  readonly threadId: ThreadId;
  readonly ordinal: number;
  readonly secondOffset: number;
  readonly kind:
    | {
        readonly type: "command_execution";
        readonly command: string;
        readonly output: string;
        readonly description?: string;
      }
    | {
        readonly type: "reasoning";
        readonly text: string;
      };
}) {
  const sql = yield* SqlClient.SqlClient;
  const timestamp = isoAtSecond(input.secondOffset);
  const basePayload = {
    id: input.turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title: null,
    startedAt: timestamp,
    completedAt: timestamp,
    updatedAt: timestamp,
  };
  const payloadJson = JSON.stringify(
    input.kind.type === "command_execution"
      ? {
          ...basePayload,
          type: "command_execution",
          input: input.kind.command,
          description: input.kind.description ?? input.kind.command,
          output: input.kind.output,
          exitCode: 0,
        }
      : {
          ...basePayload,
          type: "reasoning",
          text: input.kind.text,
          streaming: false,
        },
  );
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
      ${input.kind.type},
      'completed',
      ${timestamp},
      ${payloadJson},
      0
    )
  `;
});

const assertSuppressedOrError = (
  exit: Exit.Exit<ScopedSearchResult, SearchGrantRevokedError | UnknownProvenanceError>,
  options: {
    readonly expectedErrorTags: ReadonlyArray<"SearchGrantRevokedError" | "UnknownProvenanceError">;
    readonly forbiddenSubstrings: ReadonlyArray<string>;
    readonly minGrantEpoch?: number;
    readonly exactRevokedEpoch?: number;
  },
) => {
  if (Exit.isFailure(exit)) {
    const error = Cause.squash(exit.cause);
    const isExpected =
      (options.expectedErrorTags.includes("SearchGrantRevokedError") &&
        isSearchGrantRevokedError(error)) ||
      (options.expectedErrorTags.includes("UnknownProvenanceError") &&
        isUnknownProvenanceError(error));
    assert.isTrue(
      isExpected,
      `Expected failure in [${options.expectedErrorTags.join(", ")}], got: ${String(error)}`,
    );
    if (isSearchGrantRevokedError(error)) {
      assert.isAbove(error.observedEpoch, error.expectedEpoch);
      if (options.exactRevokedEpoch !== undefined) {
        assert.strictEqual(error.observedEpoch, options.exactRevokedEpoch);
      }
    }
    const serializedError = JSON.stringify({
      message: error instanceof Error ? error.message : String(error),
      error,
    });
    for (const forbidden of options.forbiddenSubstrings) {
      assert.notInclude(serializedError, forbidden);
    }
    return;
  }

  assert.strictEqual(exit.value.verificationState, "SUPPRESS_ALL");
  assert.strictEqual(exit.value.totalCount, 0);
  assert.deepStrictEqual(exit.value.hits, []);
  if (options.minGrantEpoch !== undefined) {
    assert.isAtLeast(exit.value.grantEpoch, options.minGrantEpoch);
  }
  const serialized = JSON.stringify(exit.value);
  for (const forbidden of options.forbiddenSubstrings) {
    assert.notInclude(serialized, forbidden);
  }
};

describe("Phase 2 ScopedSearchService (Decision 2 & P-02)", () => {
  describe("D2-01: provider-neutral FTS5 indexing and incremental cursor", () => {
    it.effect(
      "indexes symbol tokens across Claude, Codex, and Antigravity messages and turn_items and advances cursor incrementally",
      () =>
        Effect.gen(function* () {
          const search = yield* SearchService.ScopedSearchService;
          const projectId = ProjectId.make("project-d2-01-internal");
          const principalId = "engineer-d2-01";
          const symbolToken = "foo_bar-baz/v2+1";

          const claudeThreadId = ThreadId.make("thread-d2-01-claude");
          const codexThreadId = ThreadId.make("thread-d2-01-codex");
          const antigravityThreadId = ThreadId.make("thread-d2-01-antigravity");
          const distractorThreadId = ThreadId.make("thread-d2-01-distractor");

          yield* seedProject({ projectId, title: "Internal Core", secondOffset: 1 });
          yield* seedThread({
            threadId: claudeThreadId,
            projectId,
            providerDriver: CLAUDE_DRIVER,
            secondOffset: 2,
          });
          yield* seedThread({
            threadId: codexThreadId,
            projectId,
            providerDriver: CODEX_DRIVER,
            secondOffset: 3,
          });
          yield* seedThread({
            threadId: antigravityThreadId,
            projectId,
            providerDriver: ANTIGRAVITY_DRIVER,
            secondOffset: 4,
          });
          yield* seedThread({
            threadId: distractorThreadId,
            projectId,
            providerDriver: CODEX_DRIVER,
            secondOffset: 5,
          });

          yield* seedMessage({
            messageId: "msg-d2-01-001-claude",
            threadId: claudeThreadId,
            role: "assistant",
            text: `Claude analyzed token ${symbolToken} in the schema parser.`,
            secondOffset: 10,
          });
          yield* seedTurnItem({
            turnItemId: "item-d2-01-001-claude",
            threadId: claudeThreadId,
            ordinal: 1,
            secondOffset: 11,
            kind: {
              type: "command_execution",
              command: `rg ${symbolToken} packages/contracts`,
              output: `Matched symbol ${symbolToken} in contracts/search.ts`,
            },
          });

          yield* seedMessage({
            messageId: "msg-d2-01-002-codex",
            threadId: codexThreadId,
            role: "assistant",
            text: `Codex verified ${symbolToken} tokenization behavior.`,
            secondOffset: 12,
          });
          yield* seedTurnItem({
            turnItemId: "item-d2-01-002-codex",
            threadId: codexThreadId,
            ordinal: 1,
            secondOffset: 13,
            kind: {
              type: "reasoning",
              text: `Confirming unicode61 tokenchars preserve ${symbolToken} verbatim.`,
            },
          });

          yield* seedMessage({
            messageId: "msg-d2-01-003-antigravity",
            threadId: antigravityThreadId,
            role: "assistant",
            text: `Antigravity indexed ${symbolToken} without blind spots.`,
            secondOffset: 14,
          });
          yield* seedTurnItem({
            turnItemId: "item-d2-01-003-antigravity",
            threadId: antigravityThreadId,
            ordinal: 1,
            secondOffset: 15,
            kind: {
              type: "command_execution",
              command: `verify ${symbolToken}`,
              output: `Antigravity sidecar check passed for ${symbolToken}.`,
            },
          });

          // Split words must not match the compound symbol when unicode61 tokenchars '_.-/+' is active.
          yield* seedMessage({
            messageId: "msg-d2-01-004-distractor",
            threadId: distractorThreadId,
            role: "assistant",
            text: "Unrelated words foo and bar and baz plus v2 and 1 in separate tokens.",
            secondOffset: 16,
          });

          const classified = yield* search.reclassifyScope({
            projectId,
            sensitivityScope: "internal_engineering",
          });
          assert.isAtLeast(classified.grantEpoch, 1);

          const granted = yield* search.grantScope({
            principalId,
            projectId,
            sensitivityScope: "internal_engineering",
          });
          assert.isNull(granted.revokedAt);
          assert.isAtLeast(granted.grantEpoch, classified.grantEpoch);

          const initialSync = yield* search.syncIncremental({});
          assert.isAtLeast(initialSync.indexedDocuments, 6);
          assert.strictEqual(initialSync.skippedUnknownProvenance, 0);

          const result = yield* search.queryScoped({
            query: symbolToken,
            principalId,
            limit: 20,
          });
          assert.strictEqual(result.verificationState, "EMIT");
          assert.strictEqual(result.grantEpoch, granted.grantEpoch);
          assert.isAtLeast(result.hits.length, 6);
          assert.strictEqual(result.totalCount, result.hits.length);

          const drivers = new Set(result.hits.map((hit) => hit.providerDriver));
          assert.isTrue(drivers.has(CLAUDE_DRIVER));
          assert.isTrue(drivers.has(CODEX_DRIVER));
          assert.isTrue(drivers.has(ANTIGRAVITY_DRIVER));

          const sourceKinds = new Set(result.hits.map((hit) => hit.sourceKind));
          assert.isTrue(sourceKinds.has("message"));
          assert.isTrue(sourceKinds.has("turn_item"));

          assert.isFalse(result.hits.some((hit) => hit.threadId === distractorThreadId));

          for (const hit of result.hits) {
            assert.strictEqual(hit.projectId, projectId);
            assert.isTrue(Number.isFinite(hit.rank));
            assert.isAbove(hit.snippet.length, 0);
            assert.isAtMost(hit.snippet.length, 240);
            assert.strictEqual(hit.provenance.projectId, projectId);
            assert.strictEqual(hit.provenance.sensitivityScope, "internal_engineering");
            assert.strictEqual(hit.provenance.provenanceState, "clean");
            assert.strictEqual(hit.provenance.grantEpoch, result.grantEpoch);
          }

          const deltaToken = "delta_cursor-token/v3+9";
          yield* seedMessage({
            messageId: "msg-d2-01-005-delta",
            threadId: antigravityThreadId,
            role: "assistant",
            text: `Incremental cursor delta containing ${deltaToken}.`,
            secondOffset: 30,
          });

          const deltaSync = yield* search.syncIncremental({});
          assert.strictEqual(deltaSync.indexedDocuments, 1);

          const steadySync = yield* search.syncIncremental({});
          assert.strictEqual(steadySync.indexedDocuments, 0);

          const deltaResult = yield* search.queryScoped({
            query: deltaToken,
            principalId,
          });
          assert.strictEqual(deltaResult.verificationState, "EMIT");
          assert.strictEqual(deltaResult.totalCount, 1);
          assert.strictEqual(deltaResult.hits.length, 1);
          assert.strictEqual(deltaResult.hits[0]?.threadId, antigravityThreadId);
          assert.strictEqual(deltaResult.hits[0]?.providerDriver, ANTIGRAVITY_DRIVER);
        }).pipe(Effect.provide(makeSearchTestLayer())),
    );
  });

  describe("D2-02: fail-closed provenance and client-confidential isolation", () => {
    it.effect("fails closed on unclassified projects with unknown provenance", () =>
      Effect.gen(function* () {
        const search = yield* SearchService.ScopedSearchService;
        const unknownProjectId = ProjectId.make("project-d2-02-unknown");
        const controlProjectId = ProjectId.make("project-d2-02-control");
        const principalId = "worker-d2-02-unknown";

        const unknownThreadId = ThreadId.make("thread-d2-02-unknown");
        const controlThreadId = ThreadId.make("thread-d2-02-control");

        yield* seedProject({ projectId: unknownProjectId, secondOffset: 1 });
        yield* seedProject({ projectId: controlProjectId, secondOffset: 2 });
        yield* seedThread({
          threadId: unknownThreadId,
          projectId: unknownProjectId,
          providerDriver: CLAUDE_DRIVER,
          secondOffset: 3,
        });
        yield* seedThread({
          threadId: controlThreadId,
          projectId: controlProjectId,
          providerDriver: CLAUDE_DRIVER,
          secondOffset: 4,
        });

        yield* seedMessage({
          messageId: "msg-d2-02-unknown-1",
          threadId: unknownThreadId,
          role: "assistant",
          text: "Sensitive unclassified payload unclassified_canary_token_401 must stay hidden.",
          secondOffset: 10,
        });
        yield* seedMessage({
          messageId: "msg-d2-02-control-1",
          threadId: controlThreadId,
          role: "assistant",
          text: "Classified engineering control payload known_control_token_401 is searchable.",
          secondOffset: 11,
        });

        yield* search.reclassifyScope({
          projectId: controlProjectId,
          sensitivityScope: "internal_engineering",
        });
        yield* search.grantScope({
          principalId,
          projectId: controlProjectId,
          sensitivityScope: "internal_engineering",
        });

        const unknownSync = yield* search.syncIncremental({ projectId: unknownProjectId });
        assert.strictEqual(unknownSync.indexedDocuments, 0);
        assert.isAtLeast(unknownSync.skippedUnknownProvenance, 1);

        const controlSync = yield* search.syncIncremental({ projectId: controlProjectId });
        assert.strictEqual(controlSync.indexedDocuments, 1);

        const controlResult = yield* search.queryScoped({
          query: "known_control_token_401",
          principalId,
        });
        assert.strictEqual(controlResult.verificationState, "EMIT");
        assert.strictEqual(controlResult.totalCount, 1);
        assert.strictEqual(controlResult.hits[0]?.projectId, controlProjectId);

        const unknownExit = yield* Effect.exit(
          search.queryScoped({
            query: "unclassified_canary_token_401",
            principalId,
            projectIds: [unknownProjectId],
          }),
        );
        assertSuppressedOrError(unknownExit, {
          expectedErrorTags: ["UnknownProvenanceError"],
          forbiddenSubstrings: [unknownThreadId, "unclassified_canary_token_401"],
        });
      }).pipe(Effect.provide(makeSearchTestLayer())),
    );

    it.effect(
      "isolates client_confidential repos from internal-only coordinators and excludes them from totalCount",
      () =>
        Effect.gen(function* () {
          const search = yield* SearchService.ScopedSearchService;
          const internalProjectId = ProjectId.make("project-d2-02-internal");
          const clientProjectId = ProjectId.make("project-d2-02-client");
          const coordinatorId = "coordinator-d2-02-internal";
          const clientAuditorId = "auditor-d2-02-client";

          const internalThreadId = ThreadId.make("thread-d2-02-internal");
          const clientThreadId = ThreadId.make("thread-d2-02-client");

          yield* seedProject({ projectId: internalProjectId, secondOffset: 1 });
          yield* seedProject({ projectId: clientProjectId, secondOffset: 2 });
          yield* seedThread({
            threadId: internalThreadId,
            projectId: internalProjectId,
            providerDriver: CODEX_DRIVER,
            secondOffset: 3,
          });
          yield* seedThread({
            threadId: clientThreadId,
            projectId: clientProjectId,
            providerDriver: ANTIGRAVITY_DRIVER,
            secondOffset: 4,
          });

          yield* seedMessage({
            messageId: "msg-d2-02-internal-1",
            threadId: internalThreadId,
            role: "assistant",
            text: "Internal architecture note referencing shared_isolation_token_402.",
            secondOffset: 10,
          });
          yield* seedMessage({
            messageId: "msg-d2-02-client-1",
            threadId: clientThreadId,
            role: "assistant",
            text: "Client deliverable referencing shared_isolation_token_402 and client_only_secret_402.",
            secondOffset: 11,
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
            principalId: coordinatorId,
            projectId: internalProjectId,
            sensitivityScope: "internal_engineering",
          });
          yield* search.grantScope({
            principalId: clientAuditorId,
            projectId: clientProjectId,
            sensitivityScope: "client_confidential",
          });

          const sync = yield* search.syncIncremental({});
          assert.isAtLeast(sync.indexedDocuments, 2);

          // Confirm the client repo is genuinely indexed for principals holding an explicit client grant.
          const authorizedClientResult = yield* search.queryScoped({
            query: "client_only_secret_402",
            principalId: clientAuditorId,
            projectIds: [clientProjectId],
          });
          assert.strictEqual(authorizedClientResult.verificationState, "EMIT");
          assert.strictEqual(authorizedClientResult.totalCount, 1);
          assert.strictEqual(authorizedClientResult.hits.length, 1);
          assert.strictEqual(authorizedClientResult.hits[0]?.projectId, clientProjectId);
          assert.strictEqual(
            authorizedClientResult.hits[0]?.provenance.sensitivityScope,
            "client_confidential",
          );

          // Coordinator with internal-only grant sees only the granted internal repo and never counts client hits.
          const coordinatorResult = yield* search.queryScoped({
            query: "shared_isolation_token_402",
            principalId: coordinatorId,
          });
          assert.strictEqual(coordinatorResult.verificationState, "EMIT");
          assert.strictEqual(coordinatorResult.totalCount, 1);
          assert.strictEqual(coordinatorResult.hits.length, 1);
          assert.strictEqual(coordinatorResult.hits[0]?.projectId, internalProjectId);
          assert.strictEqual(
            coordinatorResult.hits[0]?.provenance.sensitivityScope,
            "internal_engineering",
          );
          assert.isFalse(coordinatorResult.hits.some((hit) => hit.projectId === clientProjectId));

          // Direct target against an ungranted client repo fails closed.
          const directClientExit = yield* Effect.exit(
            search.queryScoped({
              query: "client_only_secret_402",
              principalId: coordinatorId,
              projectIds: [clientProjectId],
            }),
          );
          assertSuppressedOrError(directClientExit, {
            expectedErrorTags: ["UnknownProvenanceError", "SearchGrantRevokedError"],
            forbiddenSubstrings: [clientThreadId, "client_only_secret_402"],
          });

          // Mixed internal + client scope request without client grant never leaks client docs or counts.
          const mixedScopeExit = yield* Effect.exit(
            search.queryScoped({
              query: "shared_isolation_token_402",
              principalId: coordinatorId,
              projectIds: [internalProjectId, clientProjectId],
            }),
          );
          if (Exit.isFailure(mixedScopeExit)) {
            assertSuppressedOrError(mixedScopeExit, {
              expectedErrorTags: ["UnknownProvenanceError", "SearchGrantRevokedError"],
              forbiddenSubstrings: [clientThreadId, "client_only_secret_402"],
            });
          } else {
            const mixedResult = mixedScopeExit.value;
            assert.isFalse(mixedResult.hits.some((hit) => hit.projectId === clientProjectId));
            assert.notInclude(JSON.stringify(mixedResult), clientThreadId);
            if (mixedResult.verificationState === "SUPPRESS_ALL") {
              assert.strictEqual(mixedResult.totalCount, 0);
              assert.deepStrictEqual(mixedResult.hits, []);
            } else {
              assert.strictEqual(mixedResult.totalCount, 1);
              assert.strictEqual(mixedResult.hits.length, 1);
              assert.strictEqual(mixedResult.hits[0]?.projectId, internalProjectId);
            }
          }
        }).pipe(Effect.provide(makeSearchTestLayer())),
    );

    it.effect("always denies and excludes restricted_secret projects", () =>
      Effect.gen(function* () {
        const search = yield* SearchService.ScopedSearchService;
        const restrictedProjectId = ProjectId.make("project-d2-02-restricted");
        const internalProjectId = ProjectId.make("project-d2-02-restricted-control");
        const principalId = "principal-d2-02-restricted";

        const restrictedThreadId = ThreadId.make("thread-d2-02-restricted");
        const internalThreadId = ThreadId.make("thread-d2-02-restricted-control");

        yield* seedProject({ projectId: restrictedProjectId, secondOffset: 1 });
        yield* seedProject({ projectId: internalProjectId, secondOffset: 2 });
        yield* seedThread({
          threadId: restrictedThreadId,
          projectId: restrictedProjectId,
          providerDriver: CLAUDE_DRIVER,
          secondOffset: 3,
        });
        yield* seedThread({
          threadId: internalThreadId,
          projectId: internalProjectId,
          providerDriver: CLAUDE_DRIVER,
          secondOffset: 4,
        });

        yield* seedMessage({
          messageId: "msg-d2-02-restricted-1",
          threadId: restrictedThreadId,
          role: "assistant",
          text: "Vault document containing restricted_vault_token_403 must never be searchable.",
          secondOffset: 10,
        });
        yield* seedMessage({
          messageId: "msg-d2-02-restricted-control-1",
          threadId: internalThreadId,
          role: "assistant",
          text: "Normal internal document containing internal_control_token_403.",
          secondOffset: 11,
        });

        yield* search.reclassifyScope({
          projectId: restrictedProjectId,
          sensitivityScope: "restricted_secret",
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

        // Even an explicit grant attempt against restricted_secret must never unlock search results.
        yield* Effect.exit(
          search.grantScope({
            principalId,
            projectId: restrictedProjectId,
            sensitivityScope: "restricted_secret",
          }),
        );

        yield* search.syncIncremental({});

        const controlResult = yield* search.queryScoped({
          query: "internal_control_token_403",
          principalId,
        });
        assert.strictEqual(controlResult.verificationState, "EMIT");
        assert.strictEqual(controlResult.totalCount, 1);

        const targetedExit = yield* Effect.exit(
          search.queryScoped({
            query: "restricted_vault_token_403",
            principalId,
            projectIds: [restrictedProjectId],
          }),
        );
        assertSuppressedOrError(targetedExit, {
          expectedErrorTags: ["UnknownProvenanceError", "SearchGrantRevokedError"],
          forbiddenSubstrings: [restrictedThreadId, "restricted_vault_token_403"],
        });

        const broadExit = yield* Effect.exit(
          search.queryScoped({
            query: "restricted_vault_token_403",
            principalId,
          }),
        );
        if (Exit.isFailure(broadExit)) {
          assertSuppressedOrError(broadExit, {
            expectedErrorTags: ["UnknownProvenanceError", "SearchGrantRevokedError"],
            forbiddenSubstrings: [restrictedThreadId, "restricted_vault_token_403"],
          });
        } else {
          assert.strictEqual(broadExit.value.totalCount, 0);
          assert.deepStrictEqual(broadExit.value.hits, []);
          assert.notInclude(JSON.stringify(broadExit.value), restrictedThreadId);
        }
      }).pipe(Effect.provide(makeSearchTestLayer())),
    );
  });

  describe("D2-03: Edge Case 2 mid-query revocation, reclassification, and zero-oracle cache invalidation", () => {
    it.effect(
      "suppresses counts, ranks, doc IDs, and snippets when grant is revoked mid-query at afterFtsMatch",
      () =>
        Effect.gen(function* () {
          const enteredAfterFtsMatch = yield* Deferred.make<void, Error>();
          const releaseAfterFtsMatch = yield* Deferred.make<void>();
          const barrierArmed = yield* Ref.make(false);

          const hooks: SearchTestHooks.ScopedSearchTestHooks["Service"] = {
            afterFtsMatch: Effect.gen(function* () {
              const armed = yield* Ref.get(barrierArmed);
              if (!armed) return;
              yield* Deferred.succeed(enteredAfterFtsMatch, undefined);
              yield* Deferred.await(releaseAfterFtsMatch);
            }),
          };

          yield* Effect.gen(function* () {
            const search = yield* SearchService.ScopedSearchService;
            const projectId = ProjectId.make("project-d2-03-revoke");
            const threadId = ThreadId.make("thread-d2-03-revoke");
            const principalId = "worker-d2-03-revoke";
            const token = "mid_query_revocation_token_501";

            yield* seedProject({ projectId, secondOffset: 1 });
            yield* seedThread({
              threadId,
              projectId,
              providerDriver: ANTIGRAVITY_DRIVER,
              secondOffset: 2,
            });
            yield* seedMessage({
              messageId: "msg-d2-03-revoke-1",
              threadId,
              role: "assistant",
              text: `Classified canary body containing ${token} for zero-oracle revocation proof.`,
              secondOffset: 10,
            });

            yield* search.reclassifyScope({
              projectId,
              sensitivityScope: "internal_engineering",
            });
            const granted = yield* search.grantScope({
              principalId,
              projectId,
              sensitivityScope: "internal_engineering",
            });
            const synced = yield* search.syncIncremental({});
            assert.strictEqual(synced.indexedDocuments, 1);

            const baseline = yield* search.queryScoped({
              query: token,
              principalId,
            });
            assert.strictEqual(baseline.verificationState, "EMIT");
            assert.strictEqual(baseline.totalCount, 1);
            assert.strictEqual(baseline.hits.length, 1);

            yield* Ref.set(barrierArmed, true);
            const queryFiber = yield* search
              .queryScoped({
                query: token,
                principalId,
              })
              .pipe(
                Effect.ensuring(
                  Deferred.fail(
                    enteredAfterFtsMatch,
                    new Error(
                      "queryScoped returned before invoking ScopedSearchTestHooks.afterFtsMatch",
                    ),
                  ).pipe(Effect.ignore),
                ),
                Effect.forkChild,
              );

            yield* Effect.gen(function* () {
              yield* Deferred.await(enteredAfterFtsMatch);

              const revoked = yield* search.grantScope({
                principalId,
                projectId,
                sensitivityScope: "internal_engineering",
                revoke: true,
              });
              assert.isNotNull(revoked.revokedAt);
              assert.isAbove(revoked.grantEpoch, granted.grantEpoch);

              yield* Deferred.succeed(releaseAfterFtsMatch, undefined);

              const queryExit = yield* Fiber.await(queryFiber);
              assertSuppressedOrError(queryExit, {
                expectedErrorTags: ["SearchGrantRevokedError"],
                forbiddenSubstrings: [threadId, "Classified canary body", token],
                minGrantEpoch: granted.grantEpoch,
                exactRevokedEpoch: revoked.grantEpoch,
              });

              // Follow-up query must not return any stale pre-revocation cached response.
              yield* Ref.set(barrierArmed, false);
              const postRevokeExit = yield* Effect.exit(
                search.queryScoped({
                  query: token,
                  principalId,
                }),
              );
              assertSuppressedOrError(postRevokeExit, {
                expectedErrorTags: ["SearchGrantRevokedError", "UnknownProvenanceError"],
                forbiddenSubstrings: [threadId, "Classified canary body", token],
                minGrantEpoch: revoked.grantEpoch,
              });
            }).pipe(
              Effect.ensuring(
                Deferred.succeed(releaseAfterFtsMatch, undefined).pipe(Effect.ignore),
              ),
            );
          }).pipe(Effect.provide(makeSearchTestLayer(hooks)));
        }),
    );

    it.effect(
      "invalidates pre-warmed query cache immediately when project is reclassified to client_confidential",
      () =>
        Effect.gen(function* () {
          const search = yield* SearchService.ScopedSearchService;
          const projectId = ProjectId.make("project-d2-03-reclass");
          const threadId = ThreadId.make("thread-d2-03-reclass");
          const principalId = "worker-d2-03-reclass";
          const token = "reclassify_cache_token_502";

          yield* seedProject({ projectId, secondOffset: 1 });
          yield* seedThread({
            threadId,
            projectId,
            providerDriver: CLAUDE_DRIVER,
            secondOffset: 2,
          });
          yield* seedMessage({
            messageId: "msg-d2-03-reclass-1",
            threadId,
            role: "assistant",
            text: `Sensitive repo payload ${token} later escalated to client confidential.`,
            secondOffset: 10,
          });

          yield* search.reclassifyScope({
            projectId,
            sensitivityScope: "internal_engineering",
          });
          const granted = yield* search.grantScope({
            principalId,
            projectId,
            sensitivityScope: "internal_engineering",
          });
          const synced = yield* search.syncIncremental({});
          assert.strictEqual(synced.indexedDocuments, 1);

          // Pre-warm the query path twice so any response or snippet cache is populated.
          const warmFirst = yield* search.queryScoped({
            query: token,
            principalId,
          });
          const warmSecond = yield* search.queryScoped({
            query: token,
            principalId,
          });
          assert.strictEqual(warmFirst.verificationState, "EMIT");
          assert.strictEqual(warmFirst.totalCount, 1);
          assert.strictEqual(warmFirst.hits.length, 1);
          assert.strictEqual(warmSecond.verificationState, "EMIT");
          assert.strictEqual(warmSecond.totalCount, 1);
          assert.strictEqual(warmSecond.hits.length, 1);

          const reclassified = yield* search.reclassifyScope({
            projectId,
            sensitivityScope: "client_confidential",
          });
          assert.strictEqual(reclassified.sensitivityScope, "client_confidential");
          assert.isAbove(reclassified.grantEpoch, granted.grantEpoch);

          const postReclassifyExit = yield* Effect.exit(
            search.queryScoped({
              query: token,
              principalId,
            }),
          );
          assertSuppressedOrError(postReclassifyExit, {
            expectedErrorTags: ["SearchGrantRevokedError", "UnknownProvenanceError"],
            forbiddenSubstrings: [threadId, "Sensitive repo payload", token],
            minGrantEpoch: reclassified.grantEpoch,
          });
        }).pipe(Effect.provide(makeSearchTestLayer())),
    );
  });

  describe("D2-04: index-time secret scrubbing", () => {
    it.effect(
      "scrubs API keys, Bearer tokens, and webhook URL tokens at index time across all 3 providers",
      () =>
        Effect.gen(function* () {
          const search = yield* SearchService.ScopedSearchService;
          const projectId = ProjectId.make("project-d2-04-secrets");
          const principalId = "engineer-d2-04";

          const claudeThreadId = ThreadId.make("thread-d2-04-claude");
          const codexThreadId = ThreadId.make("thread-d2-04-codex");
          const antigravityThreadId = ThreadId.make("thread-d2-04-antigravity");

          const apiKeySecret = "sk-live-syntheticSecret987654321";
          const bearerSecret = "synth_bearer_secret_xyz";
          const webhookSecret = "synth_wh_secret_777";

          yield* seedProject({ projectId, secondOffset: 1 });
          yield* seedThread({
            threadId: claudeThreadId,
            projectId,
            providerDriver: CLAUDE_DRIVER,
            secondOffset: 2,
          });
          yield* seedThread({
            threadId: codexThreadId,
            projectId,
            providerDriver: CODEX_DRIVER,
            secondOffset: 3,
          });
          yield* seedThread({
            threadId: antigravityThreadId,
            projectId,
            providerDriver: ANTIGRAVITY_DRIVER,
            secondOffset: 4,
          });

          yield* seedMessage({
            messageId: "msg-d2-04-claude-apikey",
            threadId: claudeThreadId,
            role: "assistant",
            text: `Anchor scrub_anchor_visible_601 rotated key ${apiKeySecret} in staging.`,
            secondOffset: 10,
          });
          yield* seedMessage({
            messageId: "msg-d2-04-codex-bearer",
            threadId: codexThreadId,
            role: "assistant",
            text: `Anchor scrub_anchor_visible_602 header Authorization: Bearer ${bearerSecret} failed.`,
            secondOffset: 11,
          });
          yield* seedTurnItem({
            turnItemId: "item-d2-04-antigravity-webhook",
            threadId: antigravityThreadId,
            ordinal: 1,
            secondOffset: 12,
            kind: {
              type: "command_execution",
              command: `curl https://example.invalid/webhooks/hook_1?token=${webhookSecret}`,
              output: `Anchor scrub_anchor_visible_603 posted https://example.invalid/webhooks/hook_1?token=${webhookSecret} ok`,
            },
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

          const sync = yield* search.syncIncremental({});
          assert.isAtLeast(sync.indexedDocuments, 3);
          assert.isAtLeast(sync.scrubbedSecrets, 3);

          const forbiddenSecrets = [apiKeySecret, bearerSecret, webhookSecret];

          for (const secretQuery of forbiddenSecrets) {
            const secretResult = yield* search.queryScoped({
              query: secretQuery,
              principalId,
            });
            assert.strictEqual(secretResult.totalCount, 0);
            assert.deepStrictEqual(secretResult.hits, []);
          }

          // Benign anchors from the same documents remain searchable with all secret substrings stripped.
          for (const anchor of [
            "scrub_anchor_visible_601",
            "scrub_anchor_visible_602",
            "scrub_anchor_visible_603",
          ]) {
            const anchorResult = yield* search.queryScoped({
              query: anchor,
              principalId,
            });
            assert.strictEqual(anchorResult.verificationState, "EMIT");
            assert.isAtLeast(anchorResult.hits.length, 1);
            for (const hit of anchorResult.hits) {
              for (const secret of forbiddenSecrets) {
                assert.notInclude(hit.snippet, secret);
              }
            }
          }
        }).pipe(Effect.provide(makeSearchTestLayer())),
    );
  });

  describe("P-02: incremental sync bounded scaling", () => {
    it.effect("indexes 50 initial messages and exactly 2 appended delta messages", () =>
      Effect.gen(function* () {
        const search = yield* SearchService.ScopedSearchService;
        const projectId = ProjectId.make("project-p02-scaling");
        const principalId = "engineer-p02";
        const threadIds = [
          ThreadId.make("thread-p02-claude"),
          ThreadId.make("thread-p02-codex"),
          ThreadId.make("thread-p02-antigravity"),
        ] as const;

        yield* seedProject({ projectId, secondOffset: 1 });
        yield* seedThread({
          threadId: threadIds[0],
          projectId,
          providerDriver: CLAUDE_DRIVER,
          secondOffset: 2,
        });
        yield* seedThread({
          threadId: threadIds[1],
          projectId,
          providerDriver: CODEX_DRIVER,
          secondOffset: 3,
        });
        yield* seedThread({
          threadId: threadIds[2],
          projectId,
          providerDriver: ANTIGRAVITY_DRIVER,
          secondOffset: 4,
        });

        for (let index = 1; index <= 50; index += 1) {
          const padded = String(index).padStart(3, "0");
          const threadId = threadIds[(index - 1) % threadIds.length]!;
          yield* seedMessage({
            messageId: `msg-p02-${padded}`,
            threadId,
            role: index % 2 === 0 ? "assistant" : "user",
            text: `Batch scaling entry p02_seed_msg_${padded} across provider threads.`,
            secondOffset: 10 + index,
          });
        }

        yield* search.reclassifyScope({
          projectId,
          sensitivityScope: "internal_engineering",
        });
        yield* search.grantScope({
          principalId,
          projectId,
          sensitivityScope: "internal_engineering",
        });

        const initialSync = yield* search.syncIncremental({});
        assert.strictEqual(initialSync.indexedDocuments, 50);
        assert.strictEqual(initialSync.skippedUnknownProvenance, 0);

        const noopSync = yield* search.syncIncremental({});
        assert.strictEqual(noopSync.indexedDocuments, 0);

        yield* seedMessage({
          messageId: "msg-p02-051",
          threadId: threadIds[0],
          role: "assistant",
          text: "Appended delta entry p02_delta_alpha_701 after initial batch.",
          secondOffset: 100,
        });
        yield* seedMessage({
          messageId: "msg-p02-052",
          threadId: threadIds[2],
          role: "assistant",
          text: "Appended delta entry p02_delta_beta_702 after initial batch.",
          secondOffset: 101,
        });

        const deltaSync = yield* search.syncIncremental({});
        assert.strictEqual(deltaSync.indexedDocuments, 2);

        const alphaResult = yield* search.queryScoped({
          query: "p02_delta_alpha_701",
          principalId,
        });
        assert.strictEqual(alphaResult.verificationState, "EMIT");
        assert.strictEqual(alphaResult.totalCount, 1);

        const betaResult = yield* search.queryScoped({
          query: "p02_delta_beta_702",
          principalId,
        });
        assert.strictEqual(betaResult.verificationState, "EMIT");
        assert.strictEqual(betaResult.totalCount, 1);

        const initialRetained = yield* search.queryScoped({
          query: "p02_seed_msg_001",
          principalId,
        });
        assert.strictEqual(initialRetained.verificationState, "EMIT");
        assert.strictEqual(initialRetained.totalCount, 1);
      }).pipe(Effect.provide(makeSearchTestLayer())),
    );
  });
});
