import {
  SessionSearchError,
  type SessionSearchHit,
  type SessionSearchInput,
  type SessionSearchResult,
} from "@t3tools/contracts/phase2/search";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ServerLifecycleEvents from "../../serverLifecycleEvents.ts";
import { scrubSecrets } from "./SecretScrubber.ts";
import { sessionSnippet } from "./snippet.ts";

const DEFAULT_LIMIT = 20;
const MAX_DOC_CHARS = 4_096;
const INDEX_VERSION = 2;
const ROWS_PER_BATCH = 200;
const EVENTS_PER_BATCH = 200;
const PAUSE_BETWEEN_BATCHES = "25 millis";
const POLL_INTERVAL = "10 seconds";
/** Scrubbing runs on the event loop, so it yields after about this much text. */
const SCRUB_SLICE_CHARS = 32_768;

export class SessionSearch extends Context.Service<
  SessionSearch,
  {
    readonly search: (
      input: SessionSearchInput,
    ) => Effect.Effect<SessionSearchResult, SessionSearchError>;
    /** Indexes everything not indexed yet. The server runs it in the background. */
    readonly sync: Effect.Effect<void, SessionSearchError>;
  }
>()("t3/phase2/search/service/SessionSearch") {}

interface SourceRow {
  readonly id: number;
  readonly threadId: string;
  readonly kind: SessionSearchHit["kind"];
  readonly createdAt: string;
  readonly text: string | null;
}

interface Position {
  readonly messageRow: number;
  readonly messageId: string | null;
  readonly itemRow: number;
  readonly itemId: string | null;
  readonly event: number;
  /** SQLite's own counter, which a VACUUM moves and deleted rows do not. */
  readonly schema: number;
  /** 1 once the first full pass finished. */
  readonly built: number;
}

type Heads = Pick<Position, "messageRow" | "itemRow" | "event" | "schema">;

const START: Position = {
  messageRow: 0,
  messageId: null,
  itemRow: 0,
  itemId: null,
  event: 0,
  schema: 0,
  built: 0,
};

const notRolledBack = (table: string) =>
  `NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs AS runs
    WHERE runs.run_id = ${table}.run_id AND runs.status = 'rolled_back')`;

// Document ids are main-database rowids, doubled so messages are even and turn items odd.
const messageSource = `
  SELECT rowid * 2 AS id, thread_id AS threadId, 'message' AS kind, created_at AS createdAt,
    CASE WHEN streaming = 0 AND json_valid(payload_json) AND ${notRolledBack("orchestration_v2_projection_messages")}
      THEN substr(COALESCE(search_text, json_extract(payload_json, '$.text')), 1, ${MAX_DOC_CHARS})
    END AS text
  FROM orchestration_v2_projection_messages`;

// Only what someone typed or asked for. Outputs, diffs, reasoning and secret prompts stay out.
const itemSource = `
  SELECT rowid * 2 + 1 AS id, thread_id AS threadId, updated_at AS createdAt,
    CASE type
      WHEN 'command_execution' THEN 'command' WHEN 'dynamic_tool' THEN 'tool'
      WHEN 'file_change' THEN 'file' WHEN 'proposed_plan' THEN 'plan' ELSE type
    END AS kind,
    CASE WHEN status NOT IN ('pending', 'running', 'waiting') AND json_valid(payload_json)
      AND ${notRolledBack("orchestration_v2_projection_turn_items")}
      THEN substr(CASE type
        WHEN 'command_execution' THEN
          concat_ws(char(10), payload_json ->> '$.description', payload_json ->> '$.input')
        WHEN 'dynamic_tool' THEN
          CASE WHEN payload_json ->> '$.toolName' NOT LIKE '%request_secret' THEN
            concat_ws(char(10), payload_json ->> '$.toolName', payload_json ->> '$.input')
          END
        WHEN 'file_change' THEN payload_json ->> '$.fileName'
        WHEN 'error' THEN payload_json ->> '$.failure.message'
        WHEN 'proposed_plan' THEN payload_json ->> '$.markdown'
        WHEN 'subagent' THEN concat_ws(char(10), payload_json ->> '$.title',
          payload_json ->> '$.prompt', payload_json ->> '$.result')
      END, 1, ${MAX_DOC_CHARS})
    END AS text
  FROM orchestration_v2_projection_turn_items`;
const INDEXED_ITEM_TYPES =
  "('command_execution', 'dynamic_tool', 'file_change', 'error', 'proposed_plan', 'subagent')";

/** Lists reach SQLite as one parameter, read with json_each. */
const toJson = (value: unknown) => JSON.stringify(value);

/** FTS5 tokenizes each quoted term as it did the text, so `foo.bar` and paths match as phrases. */
const matchExpression = (query: string) =>
  `${query
    .replaceAll("\0", " ")
    .trim()
    .split(/\s+/)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(" ")}*`;

const removeOldIndex = Effect.fn("SessionSearch.removeOldIndex")(function* (
  fs: FileSystem.FileSystem,
  stateDir: string,
) {
  const filename = `${stateDir}/search-v2.sqlite`;
  if (!(yield* fs.exists(filename))) return;
  const ours = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'phase2_search_doc_meta'`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })));
  if (ours.length === 0) return;
  yield* Effect.forEach(["", "-wal", "-shm"], (suffix) =>
    fs.remove(`${filename}${suffix}`, { force: true }),
  );
});

const openIndex = Effect.fn("SessionSearch.openIndex")(function* (stateDir: string | undefined) {
  const services = yield* Layer.build(
    NodeSqliteClient.layer({
      filename: stateDir === undefined ? ":memory:" : `${stateDir}/search-v3.sqlite`,
      writerWorker: true,
    }),
  );
  const index = Context.get(services, SqlClient.SqlClient);
  yield* index`PRAGMA journal_mode = WAL`;
  yield* index`PRAGMA synchronous = NORMAL`;
  yield* index`PRAGMA journal_size_limit = 4194304`;
  yield* index`CREATE TABLE IF NOT EXISTS position (
    messageRow INTEGER, messageId TEXT, itemRow INTEGER, itemId TEXT, event INTEGER,
    schema INTEGER, built INTEGER
  )`;
  yield* index`CREATE TABLE IF NOT EXISTS threads (n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE)`;
  yield* index`CREATE TABLE IF NOT EXISTS docs (id INTEGER PRIMARY KEY, thread INTEGER NOT NULL)`;
  yield* index`CREATE VIRTUAL TABLE IF NOT EXISTS body USING fts5(
    text, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
  )`;
  return index;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const lifecycle = yield* Effect.serviceOption(ServerLifecycleEvents.ServerLifecycleEvents);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const stateDir = Option.getOrUndefined(config)?.stateDir;
  // The index is rebuildable, so failing to open it must not stop the server.
  const opened = yield* openIndex(stateDir).pipe(Effect.exit);

  const readPosition = Effect.fnUntraced(function* (index: SqlClient.SqlClient) {
    const [position = START] = yield* index<Position>`SELECT * FROM position`;
    return position;
  });

  /** Which rows sit at a position. A VACUUM can give rowids to other rows. */
  const rowsAt = (position: Position) =>
    sql<Pick<Position, "messageId" | "itemId">>`
      SELECT
        (SELECT message_id FROM orchestration_v2_projection_messages
          WHERE rowid = ${position.messageRow}) AS messageId,
        (SELECT turn_item_id FROM orchestration_v2_projection_turn_items
          WHERE rowid = ${position.itemRow}) AS itemId
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map(([rows]) => ({
        messageId: rows?.messageId ?? null,
        itemId: rows?.itemId ?? null,
      })),
    );

  const readHeads = sql<Heads>`
    SELECT
      (SELECT COALESCE(MAX(rowid), 0) FROM orchestration_v2_projection_messages) AS messageRow,
      (SELECT COALESCE(MAX(rowid), 0) FROM orchestration_v2_projection_turn_items) AS itemRow,
      (SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events) AS event,
      (SELECT schema_version FROM pragma_schema_version) AS schema
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map(([heads = START]) => heads),
  );

  const store = Effect.fnUntraced(function* (
    index: SqlClient.SqlClient,
    rows: ReadonlyArray<SourceRow>,
    position: Position,
  ) {
    const docs: Array<{ id: number; threadId: string; text: string }> = [];
    let sliceChars = 0;
    for (const row of rows) {
      if (row.text === null || row.text === "") continue;
      docs.push({ id: row.id, threadId: row.threadId, text: scrubSecrets(row.text) });
      sliceChars += row.text.length;
      if (sliceChars >= SCRUB_SLICE_CHARS) {
        sliceChars = 0;
        yield* Effect.yieldNow;
      }
    }
    const ids = toJson(rows.map((row) => row.id));
    const json = toJson(docs);
    yield* index.withTransaction(
      Effect.gen(function* () {
        // Deleting an id the index never held would still leave a tombstone.
        yield* index`DELETE FROM body WHERE rowid IN (
          SELECT docs.id FROM json_each(${ids}) AS row JOIN docs ON docs.id = row.value)`;
        yield* index`DELETE FROM docs WHERE id IN (SELECT value FROM json_each(${ids}))`;
        yield* index`INSERT OR IGNORE INTO threads (id)
          SELECT DISTINCT value ->> 'threadId' FROM json_each(${json})`;
        yield* index`INSERT INTO docs (id, thread)
          SELECT value ->> 'id', threads.n FROM json_each(${json})
          JOIN threads ON threads.id = value ->> 'threadId'`;
        yield* index`INSERT INTO body (rowid, text)
          SELECT value ->> 'id', value ->> 'text' FROM json_each(${json})`;
        yield* index`DELETE FROM position`;
        yield* index`INSERT INTO position ${index.insert({ ...position })}`;
      }),
    );
  });

  /** Rows that changed after they were indexed, or that were still live when passed over. */
  const syncChanged = Effect.fnUntraced(function* (
    index: SqlClient.SqlClient,
    from: Position,
    heads: Heads,
    pause: Effect.Effect<void>,
  ) {
    let position = from;
    while (position.event < heads.event) {
      const events = yield* sql<{
        readonly sequence: number;
        readonly type: string;
        readonly id: string;
      }>`
        SELECT sequence, event_type AS type, payload_json ->> '$.id' AS id FROM orchestration_events
        WHERE sequence > ${position.event} AND sequence <= ${heads.event}
          AND application_event_version = 2
          AND (
            event_type IN ('message.updated', 'turn-item.updated')
            OR (event_type = 'run.updated' AND payload_json ->> '$.status' = 'rolled_back')
          )
        ORDER BY sequence LIMIT ${EVENTS_PER_BATCH}
      `.pipe(NodeSqliteClient.readOnly);
      const ids = toJson([
        ...new Set(events.filter((event) => event.type !== "run.updated").map((event) => event.id)),
      ]);
      const rolledBackRuns = toJson([
        ...new Set(events.filter((event) => event.type === "run.updated").map((event) => event.id)),
      ]);
      const rows = yield* sql<SourceRow>`
        SELECT * FROM (${sql.literal(messageSource)}
          WHERE (
            message_id IN (SELECT value FROM json_each(${ids}))
            OR run_id IN (SELECT value FROM json_each(${rolledBackRuns}))
          )
            AND rowid <= ${position.messageRow})
        UNION ALL
        SELECT id, threadId, kind, createdAt, text FROM (${sql.literal(itemSource)}
          WHERE (
            turn_item_id IN (SELECT value FROM json_each(${ids}))
            OR run_id IN (SELECT value FROM json_each(${rolledBackRuns}))
          )
            AND rowid <= ${position.itemRow}
            AND type IN ${sql.literal(INDEXED_ITEM_TYPES)})
      `.pipe(NodeSqliteClient.readOnly);
      const last = events.length < EVENTS_PER_BATCH ? undefined : events.at(-1);
      position = Object.assign({}, position, { event: last?.sequence ?? heads.event });
      yield* store(index, rows, position);
      yield* pause;
    }
    return position;
  });

  const syncNew = Effect.fnUntraced(function* (
    index: SqlClient.SqlClient,
    from: Position,
    heads: Heads,
    pause: Effect.Effect<void>,
  ) {
    let position = from;
    while (position.messageRow < heads.messageRow || position.itemRow < heads.itemRow) {
      const messages = position.messageRow < heads.messageRow;
      const after = messages ? position.messageRow : position.itemRow;
      const upTo = Math.min(after + ROWS_PER_BATCH, messages ? heads.messageRow : heads.itemRow);
      const rows = yield* sql<SourceRow>`
        ${sql.literal(messages ? messageSource : itemSource)}
        WHERE rowid > ${after} AND rowid <= ${upTo}
        ${sql.literal(messages ? "" : `AND type IN ${INDEXED_ITEM_TYPES}`)}
      `.pipe(NodeSqliteClient.readOnly);
      position = Object.assign({}, position, messages ? { messageRow: upTo } : { itemRow: upTo });
      position = Object.assign(position, yield* rowsAt(position));
      yield* store(index, rows, position);
      yield* pause;
    }
    return position;
  });

  const syncWith = Effect.fn("SessionSearch.sync")(
    function* (pause: Effect.Effect<void>) {
      const index = yield* opened;
      const heads = yield* readHeads;
      let position = yield* readPosition(index);
      const [versionRow] = yield* index<{ readonly user_version: number }>`PRAGMA user_version`;
      const indexVersion = versionRow?.user_version ?? 0;
      const rows = yield* rowsAt(position);
      const moved = rows.messageId !== position.messageId || rows.itemId !== position.itemId;
      // The newest row was deleted earlier, so nothing is left to tell whether rows were renumbered.
      const unknown =
        (position.messageRow > 0 && position.messageId === null) ||
        (position.itemRow > 0 && position.itemId === null);
      if (
        indexVersion !== INDEX_VERSION ||
        (position.event === 0 &&
          position.built === 0 &&
          position.messageRow === 0 &&
          position.itemRow === 0) ||
        // An older copy of the database was put back.
        position.event > heads.event ||
        ((moved || unknown) && position.schema !== heads.schema)
      ) {
        yield* index.withTransaction(
          Effect.gen(function* () {
            yield* index`INSERT INTO body (body) VALUES ('delete-all')`;
            yield* index`DELETE FROM docs`;
            yield* index`DELETE FROM threads`;
            yield* index`DELETE FROM position`;
            yield* index`PRAGMA user_version = ${index.literal(String(INDEX_VERSION))}`;
          }),
        );
        // Rows are read later than this, so only later events can change what they said.
        position = { ...START, event: heads.event, schema: heads.schema };
      } else if (moved || position.schema !== heads.schema) {
        // Deleting the newest chat took the row at the position. Rows that get its number later
        // have newer events, so they are read as changes.
        position = { ...position, ...rows, schema: heads.schema };
        yield* store(index, [], position);
      }
      position = yield* syncChanged(index, position, heads, pause);
      position = yield* syncNew(index, position, heads, pause);
      if (position.built === 0) yield* store(index, [], { ...position, built: 1 });
    },
    Effect.mapError((cause) => new SessionSearchError({ cause })),
  );

  const search = Effect.fn("SessionSearch.search")(
    function* (input: SessionSearchInput) {
      const index = yield* opened;
      const position = yield* readPosition(index);
      // Read live, so deleting or moving a thread applies to the next search.
      const [threads] = yield* sql<{ readonly ids: string }>`
        SELECT json_group_array(thread_id) AS ids FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          ${input.projectIds === undefined ? sql`` : sql`AND ${sql.in("project_id", input.projectIds)}`}
      `.pipe(NodeSqliteClient.readOnly);
      const matches = yield* index<{ readonly id: number; readonly threadId: string }>`
        SELECT id, threadId, MIN(rank) AS best FROM (
          SELECT docs.id, threads.id AS threadId, docs.thread, body.rank
          FROM body
          JOIN docs ON docs.id = body.rowid
          JOIN threads ON threads.n = docs.thread
          WHERE body MATCH ${matchExpression(input.query)} LIMIT -1
        )
        WHERE thread IN (
          SELECT threads.n FROM json_each(${threads?.ids ?? "[]"}) AS allowed
          JOIN threads ON threads.id = allowed.value
        )
        GROUP BY thread ORDER BY best, id DESC LIMIT ${input.limit ?? DEFAULT_LIMIT}
      `;
      const ids = toJson(matches.map((match) => match.id));
      const rows = yield* sql<
        SourceRow &
          Pick<SessionSearchHit, "projectId" | "threadId" | "title"> & {
            readonly archived: number;
          }
      >`
        SELECT source.*, threads.project_id AS projectId, threads.title,
          threads.archived_at IS NOT NULL AS archived
        FROM (
          SELECT * FROM (${sql.literal(messageSource)}
            WHERE rowid IN (SELECT value / 2 FROM json_each(${ids}) WHERE value % 2 = 0))
          UNION ALL
          SELECT id, threadId, kind, createdAt, text FROM (${sql.literal(itemSource)}
            WHERE rowid IN (SELECT value / 2 FROM json_each(${ids}) WHERE value % 2 = 1))
        ) AS source
        JOIN orchestration_v2_projection_threads AS threads
          ON threads.thread_id = source.threadId AND threads.deleted_at IS NULL
          ${input.projectIds === undefined ? sql`` : sql`AND ${sql.in("threads.project_id", input.projectIds)}`}
      `.pipe(NodeSqliteClient.readOnly);
      const rowById = new Map(rows.map((row) => [row.id, row]));
      const heads = position.built === 1 ? undefined : yield* readHeads;
      return {
        hits: matches.flatMap(({ id, threadId: indexedThreadId }) => {
          const row = rowById.get(id);
          if (row === undefined || row.text === null || row.threadId !== indexedThreadId) return [];
          const { threadId, projectId, title, kind, createdAt } = row;
          const snippet = sessionSnippet(scrubSecrets(row.text), input.query);
          return [
            { threadId, projectId, title, archived: row.archived === 1, kind, snippet, createdAt },
          ];
        }),
        ...(heads === undefined
          ? {}
          : {
              indexing: {
                done: position.messageRow + position.itemRow,
                total: heads.messageRow + heads.itemRow,
              },
            }),
      } satisfies SessionSearchResult;
    },
    Effect.mapError((cause) => new SessionSearchError({ cause })),
  );

  // Only a server keeps the index; the CLI and test harnesses just read it.
  if (Option.isSome(lifecycle)) {
    yield* lifecycle.value.awaitReady.pipe(
      Effect.andThen(
        stateDir === undefined || Option.isNone(fs)
          ? Effect.void
          : removeOldIndex(fs.value, stateDir).pipe(Effect.ignore({ log: true })),
      ),
      Effect.andThen(
        syncWith(Effect.sleep(PAUSE_BETWEEN_BATCHES)).pipe(
          Effect.catch((error) => Effect.logWarning("Session search indexing failed", error)),
          Effect.andThen(Effect.sleep(POLL_INTERVAL)),
          Effect.forever,
        ),
      ),
      Effect.forkScoped,
    );
  }

  return SessionSearch.of({ search, sync: syncWith(Effect.void) });
});

export const layer = Layer.effect(SessionSearch, make);
