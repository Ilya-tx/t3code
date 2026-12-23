import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { searchOffline } from "./offline.ts";
import * as SessionSearch from "./service.ts";

const AT = "2026-12-01T10:00:00.000Z";
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");

const layer = SessionSearch.layer.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest("/workspace/session-search", { prefix: "t3-session-search-" }),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

const seedThread = Effect.fnUntraced(function* (
  id: string,
  options: {
    readonly project?: ProjectId;
    readonly archived?: boolean;
    readonly parent?: string;
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
    thread_id: id,
    project_id: options.project ?? projectA,
    title: `Title of ${id}`,
    default_provider: "codex",
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_at: AT,
    updated_at: AT,
    archived_at: options.archived ? AT : null,
    payload_json: JSON.stringify({
      lineage: {
        parentThreadId: options.parent ?? null,
        relationshipToParent: options.parent === undefined ? null : "subagent",
      },
    }),
  })}`;
});

const seedMessage = Effect.fnUntraced(function* (
  id: string,
  threadId: string,
  text: string,
  streaming = 0,
  runId: string | null = null,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_messages ${sql.insert({
    message_id: id,
    thread_id: threadId,
    run_id: runId,
    role: "assistant",
    streaming,
    created_at: AT,
    updated_at: AT,
    payload_json: JSON.stringify({ id, text }),
  })}`;
});

const seedItem = Effect.fnUntraced(function* (
  id: string,
  threadId: string,
  type: string,
  payload: Record<string, unknown>,
  status = "completed",
  runId: string | null = null,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert({
    turn_item_id: id,
    thread_id: threadId,
    run_id: runId,
    ordinal: 1,
    type,
    status,
    updated_at: AT,
    payload_json: JSON.stringify({ id, type, ...payload }),
  })}`;
});

/** What the event store records when a stored message, turn item, or run changes. */
const seedEvent = Effect.fnUntraced(function* (
  eventType: string,
  id: string,
  version: number,
  extra: Record<string, unknown> = {},
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_events ${sql.insert({
    event_id: `event-${id}-${version}`,
    aggregate_kind: "thread",
    stream_id: "events",
    stream_version: version,
    event_type: eventType,
    occurred_at: AT,
    actor_kind: "agent",
    payload_json: JSON.stringify({ id, ...extra }),
    metadata_json: "{}",
    application_event_version: 2,
  })}`;
});

const threadsFor = Effect.fnUntraced(function* (query: string, projectIds?: ProjectId[]) {
  const sessions = yield* SessionSearch.SessionSearch;
  const { hits } = yield* sessions.search({
    query,
    ...(projectIds === undefined ? {} : { projectIds }),
  });
  return hits.map((hit) => `${hit.threadId}:${hit.kind}`).toSorted();
});

describe("SessionSearch", () => {
  it.effect("finds what upstream search leaves out, and nothing private or deleted", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionSearch.SessionSearch;
      yield* seedThread("archived", { archived: true });
      yield* seedThread("child", { parent: "archived" });
      yield* seedThread("other", { project: projectB });
      yield* seedThread("deleted");
      yield* seedMessage("m1", "archived", "we chose parser.config in apps/server/src/http.ts");
      yield* seedMessage("m2", "other", "parser then config, apart");
      yield* seedMessage("m3", "deleted", "zebra");
      yield* seedItem("i1", "child", "command_execution", {
        input: "deploy --API_KEY=hunter2hunter2 zebra",
        output: "walrus",
      });
      yield* seedItem("i2", "child", "dynamic_tool", {
        toolName: "mcp__t3-code__request_secret",
        input: { value: "walrus" },
      });
      yield* seedItem("i3", "child", "secret_request", { label: "walrus" });
      yield* seedItem("i4", "archived", "subagent", {
        prompt: "count the pelicans",
        result: "nine",
      });

      assert.deepStrictEqual((yield* sessions.search({ query: "zebra" })).indexing, {
        done: 0,
        total: 7,
      });
      yield* sessions.sync;
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${AT}
        WHERE thread_id = 'deleted'`;

      assert.deepStrictEqual(yield* threadsFor("parser.config"), ["archived:message"]);
      assert.deepStrictEqual(yield* threadsFor("server/src/http.ts"), ["archived:message"]);
      assert.deepStrictEqual(yield* threadsFor("config pars"), [
        "archived:message",
        "other:message",
      ]);
      assert.deepStrictEqual(yield* threadsFor("config pars", [projectB]), ["other:message"]);
      assert.deepStrictEqual(yield* threadsFor("pelican nin"), []);
      assert.deepStrictEqual(yield* threadsFor("pelicans nin"), ["archived:subagent"]);
      assert.deepStrictEqual(yield* threadsFor("walrus"), []);
      assert.deepStrictEqual(yield* threadsFor("hunter2hunter2"), []);
      assert.deepStrictEqual(yield* threadsFor('"* AND ('), []);

      const { hits, indexing } = yield* sessions.search({ query: "zebra" });
      assert.isUndefined(indexing);
      assert.deepStrictEqual(
        hits.map(({ threadId, title, archived, snippet }) => ({
          threadId: String(threadId),
          title,
          archived,
          snippet,
        })),
        [
          {
            threadId: "child",
            title: "Title of child",
            archived: false,
            snippet: "deploy --API_KEY=[redacted] zebra",
          },
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("picks up edits and finished rows, and rebuilds after rows were renumbered", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionSearch.SessionSearch;
      yield* seedThread("t");
      yield* seedThread("u");
      yield* seedEvent("message.updated", "before", 1);
      yield* seedMessage("m1", "t", "first draft");
      yield* seedMessage("m2", "u", "half a rep", 1);
      yield* seedItem("i1", "t", "command_execution", { input: "sleepy" }, "running");
      yield* sessions.sync;
      assert.deepStrictEqual(yield* threadsFor("half"), []);
      assert.deepStrictEqual(yield* threadsFor("sleepy"), []);

      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json = '{"id":"m1","text":"final wording"}' WHERE message_id = 'm1'`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET streaming = 0
        WHERE message_id = 'm2'`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed'`;
      yield* seedEvent("message.updated", "m1", 2);
      yield* seedEvent("message.updated", "m2", 3);
      yield* seedEvent("turn-item.updated", "i1", 4);
      yield* sessions.sync;
      assert.deepStrictEqual(yield* threadsFor("draft"), []);
      assert.deepStrictEqual(yield* threadsFor("wording"), ["t:message"]);
      assert.deepStrictEqual(yield* threadsFor("half"), ["u:message"]);
      assert.deepStrictEqual(yield* threadsFor("sleepy"), ["t:command"]);

      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'm1'`;
      yield* sql`VACUUM`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET rowid = rowid - 1`;
      yield* sessions.sync;
      assert.deepStrictEqual(yield* threadsFor("wording"), []);
      assert.deepStrictEqual(yield* threadsFor("half"), ["u:message"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the index when the newest chat is deleted, and reads what takes its place", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionSearch.SessionSearch;
      yield* seedThread("t");
      yield* seedThread("newest");
      yield* seedEvent("message.updated", "before", 1);
      yield* seedMessage("m1", "t", "kept");
      yield* seedMessage("m2", "newest", "gone");
      yield* sessions.sync;

      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'm2'`;
      // An index that started over would read this again and lose it.
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = '{}'
        WHERE message_id = 'm1'`;
      yield* sessions.sync;
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json = '{"id":"m1","text":"kept"}' WHERE message_id = 'm1'`;
      assert.deepStrictEqual(yield* threadsFor("kept"), ["t:message"]);

      yield* seedMessage("m3", "t", "replacement");
      yield* seedEvent("message.updated", "m3", 2);
      yield* sessions.sync;
      assert.deepStrictEqual(yield* threadsFor("replacement"), ["t:message"]);
      assert.deepStrictEqual(yield* threadsFor("gone"), []);

      yield* sql`DELETE FROM orchestration_events`;
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json = '{"id":"m1","text":"older copy"}' WHERE message_id = 'm1'`;
      yield* sql`INSERT INTO orchestration_events (sequence, event_id, aggregate_kind, stream_id,
        stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json,
        application_event_version) VALUES (1, 'old', 'thread', 'events', 1, 'message.updated',
        ${AT}, 'agent', '{"id":"before"}', '{}', 2)`;
      yield* sessions.sync;
      assert.deepStrictEqual(yield* threadsFor("older"), ["t:message"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("starts over when rows are renumbered after the newest chat was deleted", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionSearch.SessionSearch;
      yield* seedThread("a");
      yield* seedThread("b");
      yield* seedThread("newest");
      yield* seedEvent("message.updated", "before", 1);
      yield* seedMessage("m1", "a", "apple");
      yield* seedMessage("m2", "b", "banana");
      yield* seedMessage("m3", "newest", "gone");
      yield* sessions.sync;
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'm3'`;
      yield* sessions.sync;

      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'm1'`;
      yield* sql`VACUUM`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET rowid = rowid - 1`;
      yield* sessions.sync;
      assert.deepStrictEqual(yield* threadsFor("apple"), []);
      assert.deepStrictEqual(yield* threadsFor("banana"), ["b:message"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("resumes an interrupted build where it stopped", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* seedThread("t");
      yield* seedEvent("message.updated", "before", 1);
      yield* Effect.forEach(
        Array.from({ length: 250 }, (_, n) => n),
        (n) => seedMessage(`m${n}`, "t", `word${n}`),
      );
      const index = yield* Layer.build(
        NodeSqliteClient.layer({ filename: `${stateDir}/search-v3.sqlite` }),
      ).pipe(Effect.map((services) => Context.get(services, SqlClient.SqlClient)));
      const sessions = yield* SessionSearch.SessionSearch;
      // The second batch fails, as a stopped server would leave it.
      yield* index`CREATE TRIGGER stop BEFORE INSERT ON position WHEN new.messageRow > 200
        BEGIN SELECT RAISE(ABORT, 'stopped'); END`;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(sessions.sync)));
      assert.deepStrictEqual((yield* sessions.search({ query: "word3" })).indexing, {
        done: 200,
        total: 250,
      });
      yield* index`DROP TRIGGER stop`;
      // A build that started over would read this again and lose it.
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = '{}'
        WHERE message_id = 'm3'`;
      yield* sessions.sync;
      assert.deepStrictEqual(yield* index`SELECT COUNT(*) AS n FROM docs`, [{ n: 250 }]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("drops a stale rowid hit when another thread reuses that row before sync", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionSearch.SessionSearch;
      yield* seedThread("thread-a", { project: projectA });
      yield* seedThread("thread-b", { project: projectB });
      yield* seedMessage("m1", "thread-a", "alpha");
      yield* seedMessage("m2", "thread-b", "zebra");
      yield* seedEvent("message.updated", "m2", 1);
      yield* sessions.sync;

      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'm2'`;
      yield* seedMessage("m3", "thread-a", "private project-a text");

      assert.deepStrictEqual(yield* threadsFor("zebra", [projectB]), []);
      assert.deepStrictEqual(yield* threadsFor("zebra"), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "redacts a quoted secret cut by the document length limit and rebuilds older indexes once",
    () =>
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const sessions = yield* SessionSearch.SessionSearch;
        yield* seedThread("t1");
        const prefix = "a ".repeat(2035);
        yield* seedMessage("m1", "t1", `${prefix}{"api_key":"hunter2leaked99999999999999999999"}`);
        yield* seedEvent("message.updated", "m1", 1);
        yield* sessions.sync;
        assert.deepStrictEqual(yield* threadsFor("hunter2leaked"), []);

        const index = yield* Layer.build(
          NodeSqliteClient.layer({ filename: `${stateDir}/search-v3.sqlite` }),
        ).pipe(Effect.map((services) => Context.get(services, SqlClient.SqlClient)));
        yield* index`PRAGMA user_version = 0`;
        yield* index`INSERT INTO body (rowid, text) VALUES (999, 'staleunscrubbed')`;
        yield* sessions.sync;
        assert.deepStrictEqual(
          yield* index`SELECT rowid FROM body WHERE body MATCH 'staleunscrubbed'`,
          [],
        );
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("excludes rolled-back runs and drops already-indexed rows after a rollback", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const sessions = yield* SessionSearch.SessionSearch;
      yield* seedThread("t1");
      yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
        run_id: "run-done",
        thread_id: "t1",
        ordinal: 1,
        status: "completed",
        provider: "codex",
        provider_instance_id: "codex",
        requested_at: AT,
        completed_at: AT,
        payload_json: JSON.stringify({ id: "run-done", status: "completed" }),
      })}`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
        run_id: "run-old-rb",
        thread_id: "t1",
        ordinal: 2,
        status: "rolled_back",
        provider: "codex",
        provider_instance_id: "codex",
        requested_at: AT,
        completed_at: AT,
        payload_json: JSON.stringify({ id: "run-old-rb", status: "rolled_back" }),
      })}`;
      yield* seedMessage("m1", "t1", "indexedbeforeunwind", 0, "run-done");
      yield* seedItem(
        "i1",
        "t1",
        "command_execution",
        { input: "cmdbeforeunwind" },
        "completed",
        "run-done",
      );
      yield* seedMessage("m2", "t1", "alreadyrewoundmsg", 0, "run-old-rb");
      yield* seedItem(
        "i2",
        "t1",
        "command_execution",
        { input: "alreadyrewoundcmd" },
        "completed",
        "run-old-rb",
      );
      yield* seedEvent("message.updated", "m1", 1);
      yield* sessions.sync;

      assert.deepStrictEqual(yield* threadsFor("indexedbeforeunwind"), ["t1:message"]);
      assert.deepStrictEqual(yield* threadsFor("cmdbeforeunwind"), ["t1:command"]);
      assert.deepStrictEqual(yield* threadsFor("alreadyrewoundmsg"), []);
      assert.deepStrictEqual(yield* threadsFor("alreadyrewoundcmd"), []);

      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back' WHERE run_id = 'run-done'`;
      yield* seedEvent("run.updated", "run-done", 2, { status: "rolled_back" });
      yield* sessions.sync;

      assert.deepStrictEqual(yield* threadsFor("indexedbeforeunwind"), []);
      assert.deepStrictEqual(yield* threadsFor("cmdbeforeunwind"), []);
      const index = yield* Layer.build(
        NodeSqliteClient.layer({ filename: `${stateDir}/search-v3.sqlite` }),
      ).pipe(Effect.map((services) => Context.get(services, SqlClient.SqlClient)));
      assert.deepStrictEqual(yield* index`SELECT id FROM docs`, []);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("does not rebuild a built index when the event log is empty", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const sessions = yield* SessionSearch.SessionSearch;
      yield* seedThread("t1");
      yield* seedMessage("m1", "t1", "alpha");
      yield* sessions.sync;

      const index = yield* Layer.build(
        NodeSqliteClient.layer({ filename: `${stateDir}/search-v3.sqlite` }),
      ).pipe(Effect.map((services) => Context.get(services, SqlClient.SqlClient)));
      yield* index`CREATE TABLE wipe_count (n INTEGER)`;
      yield* index`INSERT INTO wipe_count VALUES (0)`;
      yield* index`CREATE TRIGGER count_wipes AFTER DELETE ON docs BEGIN UPDATE wipe_count SET n = n + 1; END`;

      yield* sessions.sync;
      yield* sessions.sync;
      assert.deepStrictEqual(yield* index`SELECT n FROM wipe_count`, [{ n: 0 }]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("matches the deepest containing project root when searching offline by path", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const dbLayer = SqlitePersistence.layerFromPath(config.dbPath).pipe(
        Layer.provide(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionSearch.SessionSearch;
        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${projectA}, 'Outer', '/repo/myproj', '[]', ${AT}, ${AT}),
                 (${projectB}, 'Inner', '/repo/myproj/nested', '[]', ${AT}, ${AT})`;
        yield* seedThread("t-outer", { project: projectA });
        yield* seedThread("t-inner", { project: projectB });
        yield* seedMessage("m1", "t-outer", "needleword");
        yield* seedMessage("m2", "t-inner", "needleword");
        yield* seedEvent("message.updated", "m2", 1);
        yield* sessions.sync;
      }).pipe(
        Effect.provide(
          SessionSearch.layer.pipe(
            Layer.provideMerge(ServerConfig.layer(config)),
            Layer.provideMerge(dbLayer),
          ),
        ),
      );
      const outer = yield* searchOffline(config, { query: "needleword" }, ["/repo/myproj/src"]);
      assert.deepStrictEqual(
        outer.hits.map((hit) => hit.threadId),
        ["t-outer"],
      );
      const inner = yield* searchOffline(config, { query: "needleword" }, [
        "/repo/myproj/nested/pkg",
      ]);
      assert.deepStrictEqual(
        inner.hits.map((hit) => hit.threadId),
        ["t-inner"],
      );
      const sibling = yield* searchOffline(config, { query: "needleword" }, ["/repo/myproj-other"]);
      assert.deepStrictEqual(sibling.hits, []);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest("/workspace/offline-search", { prefix: "t3-offline-search-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});
