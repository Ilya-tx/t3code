// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite DatabaseSync and node:crypto/fs/path manage the dedicated FTS5 sidecar database outside SqlClient.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type { ProjectId, ProviderDriverKind, SensitivityScope, ThreadId } from "@t3tools/contracts";

export type SearchableSensitivityScope = Exclude<SensitivityScope, "restricted_secret">;
export type SearchSourceKind = "message" | "turn_item" | "subagent";

export interface SidecarDocumentInput {
  readonly sourceKey: string;
  readonly projectId: ProjectId;
  readonly sensitivityScope: SearchableSensitivityScope;
  readonly threadId: ThreadId;
  readonly providerDriver: ProviderDriverKind;
  readonly sourceKind: SearchSourceKind;
  readonly createdAt: string | null;
  readonly scrubbedBody: string;
  readonly seqOrOffset: string;
  readonly prefixHash: string;
  readonly updatedAt: string;
}

export interface SidecarMatchRow {
  readonly sourceKey: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly sensitivityScope: SearchableSensitivityScope;
  readonly providerDriver: ProviderDriverKind;
  readonly sourceKind: SearchSourceKind;
  readonly createdAt: string | null;
  readonly body: string;
  readonly rank: number;
}

export interface SidecarPartitionQueryResult {
  readonly totalCount: number;
  readonly matches: ReadonlyArray<SidecarMatchRow>;
}

const PARTITION_HASH_RE = /^[0-9a-f]{16}$/;

export function computePartitionHash(
  projectId: ProjectId,
  sensitivityScope: SearchableSensitivityScope,
): string {
  return NodeCrypto.createHash("sha256")
    .update(`${sensitivityScope}\0${projectId}`)
    .digest("hex")
    .slice(0, 16);
}

export function computePrefixHash(input: string): string {
  return NodeCrypto.createHash("sha256").update(input).digest("hex").slice(0, 32);
}

const ftsTableName = (partitionHash: string): string => {
  if (!PARTITION_HASH_RE.test(partitionHash)) {
    throw new Error(`Invalid search partition hash: ${partitionHash}`);
  }
  return `fts_scope_${partitionHash}`;
};

export interface SidecarStore {
  readonly getCursor: (
    sourceKey: string,
  ) => { readonly seqOrOffset: string; readonly prefixHash: string } | undefined;
  readonly setCursor: (
    sourceKey: string,
    seqOrOffset: string,
    prefixHash: string,
    updatedAt: string,
  ) => void;
  readonly clearWatermarks: () => void;
  readonly withWriteTransaction: <A>(fn: () => A) => A;
  readonly upsertDocument: (doc: SidecarDocumentInput) => void;
  readonly getIndexedProjectIds: () => ReadonlyArray<ProjectId>;
  readonly getThreadProjectId: (threadId: ThreadId) => ProjectId | undefined;
  readonly purgeProject: (projectId: ProjectId) => number;
  readonly purgeThread: (threadId: ThreadId) => number;
  readonly queryPartitions: (input: {
    readonly partitions: ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly sensitivityScope: SearchableSensitivityScope;
    }>;
    readonly matchQuery: string;
    readonly limit: number;
  }) => SidecarPartitionQueryResult;
  readonly close: () => void;
}

export function openSidecarStore(stateDir: string | undefined): SidecarStore {
  let dbPath = ":memory:";
  if (stateDir !== undefined) {
    NodeFS.mkdirSync(stateDir, { recursive: true });
    dbPath = NodePath.join(stateDir, "search-v2.sqlite");
  }

  const db = new NodeSqlite.DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  }
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS phase2_search_cursors (
      source_key TEXT PRIMARY KEY,
      seq_or_offset TEXT NOT NULL,
      prefix_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS phase2_search_doc_meta (
      source_key TEXT PRIMARY KEY,
      partition_hash TEXT NOT NULL,
      fts_rowid INTEGER NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS phase2_search_doc_meta_project_idx
      ON phase2_search_doc_meta (project_id);
  `);

  const docMetaCols = db
    .prepare("PRAGMA table_info(phase2_search_doc_meta)")
    .all() as unknown as ReadonlyArray<{
    readonly name: string;
  }>;
  if (!docMetaCols.some((col) => col.name === "thread_id")) {
    db.exec("ALTER TABLE phase2_search_doc_meta ADD COLUMN thread_id TEXT NOT NULL DEFAULT ''");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS phase2_search_doc_meta_thread_idx
      ON phase2_search_doc_meta (thread_id);
  `);

  const knownPartitions = new Set<string>();
  let closed = false;
  let txDepth = 0;

  const hasPartitionTable = (partitionHash: string): boolean => {
    if (knownPartitions.has(partitionHash)) {
      return true;
    }
    const tableName = ftsTableName(partitionHash);
    const row = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) as { readonly present?: number } | undefined;
    if (row?.present === 1) {
      knownPartitions.add(partitionHash);
      return true;
    }
    return false;
  };

  const ensurePartitionTable = (partitionHash: string): string => {
    const tableName = ftsTableName(partitionHash);
    if (!hasPartitionTable(partitionHash)) {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS ${tableName} USING fts5(
          source_key UNINDEXED,
          thread_id UNINDEXED,
          project_id UNINDEXED,
          provider_driver UNINDEXED,
          source_kind UNINDEXED,
          created_at UNINDEXED,
          body,
          tokenize='unicode61 tokenchars ''_.-/+''',
          detail='full'
        )
      `);
      knownPartitions.add(partitionHash);
    }
    return tableName;
  };

  const selectCursorStmt = db.prepare(
    "SELECT seq_or_offset AS seqOrOffset, prefix_hash AS prefixHash FROM phase2_search_cursors WHERE source_key = ?",
  );
  const clearWatermarksStmt = db.prepare(
    "DELETE FROM phase2_search_cursors WHERE source_key LIKE 'watermark:%'",
  );
  const selectDocMetaStmt = db.prepare(
    "SELECT partition_hash AS partitionHash, fts_rowid AS ftsRowid FROM phase2_search_doc_meta WHERE source_key = ?",
  );
  const selectProjectDocsStmt = db.prepare(
    "SELECT source_key AS sourceKey, partition_hash AS partitionHash, fts_rowid AS ftsRowid FROM phase2_search_doc_meta WHERE project_id = ?",
  );
  const selectThreadDocsStmt = db.prepare(
    "SELECT source_key AS sourceKey, partition_hash AS partitionHash, fts_rowid AS ftsRowid FROM phase2_search_doc_meta WHERE thread_id = ?",
  );
  const selectIndexedProjectsStmt = db.prepare(
    "SELECT DISTINCT project_id AS projectId FROM phase2_search_doc_meta",
  );
  const selectThreadProjectStmt = db.prepare(
    "SELECT project_id AS projectId FROM phase2_search_doc_meta WHERE thread_id = ? LIMIT 1",
  );
  const upsertDocMetaStmt = db.prepare(`
    INSERT INTO phase2_search_doc_meta (source_key, partition_hash, fts_rowid, project_id, thread_id)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source_key) DO UPDATE SET
      partition_hash = excluded.partition_hash,
      fts_rowid = excluded.fts_rowid,
      project_id = excluded.project_id,
      thread_id = excluded.thread_id
  `);
  const upsertCursorStmt = db.prepare(`
    INSERT INTO phase2_search_cursors (source_key, seq_or_offset, prefix_hash, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(source_key) DO UPDATE SET
      seq_or_offset = excluded.seq_or_offset,
      prefix_hash = excluded.prefix_hash,
      updated_at = excluded.updated_at
  `);
  const deleteDocMetaStmt = db.prepare("DELETE FROM phase2_search_doc_meta WHERE source_key = ?");
  const deleteCursorStmt = db.prepare("DELETE FROM phase2_search_cursors WHERE source_key = ?");

  const deleteFromFts = (partitionHash: string, ftsRowid: number) => {
    if (!hasPartitionTable(partitionHash)) {
      return;
    }
    const tableName = ftsTableName(partitionHash);
    db.prepare(`DELETE FROM ${tableName} WHERE rowid = ?`).run(ftsRowid);
  };

  const withWriteTransaction = <A>(fn: () => A): A => {
    if (txDepth === 0) {
      db.exec("BEGIN IMMEDIATE");
      txDepth = 1;
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Preserve the original failure when rollback itself errors.
        }
        throw error;
      } finally {
        txDepth = 0;
      }
    }
    const savepoint = `sp_sidecar_${txDepth}`;
    txDepth += 1;
    db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch {
        // Preserve original error.
      }
      throw error;
    } finally {
      txDepth -= 1;
    }
  };

  const purgeDocs = (
    docs: ReadonlyArray<{
      readonly sourceKey: string;
      readonly partitionHash: string;
      readonly ftsRowid: number;
    }>,
  ): number => {
    if (docs.length === 0) {
      return 0;
    }
    return withWriteTransaction(() => {
      for (const doc of docs) {
        deleteFromFts(doc.partitionHash, doc.ftsRowid);
        deleteDocMetaStmt.run(doc.sourceKey);
        deleteCursorStmt.run(doc.sourceKey);
      }
      return docs.length;
    });
  };

  return {
    getCursor: (sourceKey) => {
      const row = selectCursorStmt.get(sourceKey) as
        | { readonly seqOrOffset: string; readonly prefixHash: string }
        | undefined;
      return row === undefined
        ? undefined
        : { seqOrOffset: row.seqOrOffset, prefixHash: row.prefixHash };
    },

    setCursor: (sourceKey, seqOrOffset, prefixHash, updatedAt) => {
      upsertCursorStmt.run(sourceKey, seqOrOffset, prefixHash, updatedAt);
    },

    clearWatermarks: () => {
      withWriteTransaction(() => {
        clearWatermarksStmt.run();
      });
    },

    withWriteTransaction,

    upsertDocument: (doc) => {
      const partitionHash = computePartitionHash(doc.projectId, doc.sensitivityScope);
      const tableName = ensurePartitionTable(partitionHash);

      const existing = selectDocMetaStmt.get(doc.sourceKey) as
        | { readonly partitionHash: string; readonly ftsRowid: number }
        | undefined;
      if (existing !== undefined) {
        deleteFromFts(existing.partitionHash, existing.ftsRowid);
      }

      const info = db
        .prepare(
          `INSERT INTO ${tableName} (source_key, thread_id, project_id, provider_driver, source_kind, created_at, body) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          doc.sourceKey,
          doc.threadId,
          doc.projectId,
          doc.providerDriver,
          doc.sourceKind,
          doc.createdAt,
          doc.scrubbedBody,
        );

      const ftsRowid = Number(info.lastInsertRowid);
      upsertDocMetaStmt.run(doc.sourceKey, partitionHash, ftsRowid, doc.projectId, doc.threadId);
      upsertCursorStmt.run(doc.sourceKey, doc.seqOrOffset, doc.prefixHash, doc.updatedAt);
    },

    getIndexedProjectIds: () => {
      const rows = selectIndexedProjectsStmt.all() as unknown as ReadonlyArray<{
        readonly projectId: ProjectId;
      }>;
      return rows.map((row) => row.projectId);
    },

    getThreadProjectId: (threadId) => {
      const row = selectThreadProjectStmt.get(threadId) as
        | { readonly projectId: ProjectId }
        | undefined;
      return row?.projectId;
    },

    purgeProject: (projectId) => {
      const docs = selectProjectDocsStmt.all(projectId) as unknown as ReadonlyArray<{
        readonly sourceKey: string;
        readonly partitionHash: string;
        readonly ftsRowid: number;
      }>;
      return purgeDocs(docs);
    },

    purgeThread: (threadId) => {
      const docs = selectThreadDocsStmt.all(threadId) as unknown as ReadonlyArray<{
        readonly sourceKey: string;
        readonly partitionHash: string;
        readonly ftsRowid: number;
      }>;
      return purgeDocs(docs);
    },

    queryPartitions: ({ partitions, matchQuery, limit }) => {
      const allMatches: Array<SidecarMatchRow> = [];
      let totalCount = 0;
      const perPartitionFetchLimit = Math.max(limit * 4, 200);

      for (const partition of partitions) {
        const partitionHash = computePartitionHash(partition.projectId, partition.sensitivityScope);
        if (!hasPartitionTable(partitionHash)) {
          continue;
        }
        const tableName = ftsTableName(partitionHash);
        const rows = db
          .prepare(
            `
            SELECT
              source_key AS sourceKey,
              thread_id AS threadId,
              project_id AS projectId,
              provider_driver AS providerDriver,
              source_kind AS sourceKind,
              created_at AS createdAt,
              body,
              bm25(${tableName}) AS bm25Score
            FROM ${tableName}
            WHERE ${tableName} MATCH ?
              AND project_id = ?
            ORDER BY bm25Score ASC
            LIMIT ?
          `,
          )
          .all(
            matchQuery,
            partition.projectId,
            perPartitionFetchLimit,
          ) as unknown as ReadonlyArray<{
          readonly sourceKey: string;
          readonly threadId: ThreadId;
          readonly projectId: ProjectId;
          readonly providerDriver: ProviderDriverKind;
          readonly sourceKind: SearchSourceKind;
          readonly createdAt: string | null;
          readonly body: string;
          readonly bm25Score: number;
        }>;

        if (rows.length < perPartitionFetchLimit) {
          totalCount += rows.length;
        } else {
          const countRow = db
            .prepare(
              `SELECT COUNT(*) AS count FROM ${tableName} WHERE ${tableName} MATCH ? AND project_id = ?`,
            )
            .get(matchQuery, partition.projectId) as { readonly count: number } | undefined;
          totalCount += countRow?.count ?? rows.length;
        }

        for (const row of rows) {
          const score = Number.isFinite(row.bm25Score) ? -row.bm25Score : 0;
          allMatches.push({
            sourceKey: row.sourceKey,
            threadId: row.threadId,
            projectId: row.projectId,
            sensitivityScope: partition.sensitivityScope,
            providerDriver: row.providerDriver,
            sourceKind: row.sourceKind,
            createdAt: row.createdAt,
            body: row.body,
            rank: Object.is(score, -0) ? 0 : score,
          });
        }
      }

      allMatches.sort((a, b) => {
        if (b.rank !== a.rank) return b.rank - a.rank;
        return (b.createdAt ?? "").localeCompare(a.createdAt ?? "");
      });

      return {
        totalCount,
        matches: allMatches,
      };
    },

    close: () => {
      if (!closed) {
        closed = true;
        db.close();
      }
    },
  };
}
