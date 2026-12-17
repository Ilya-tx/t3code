import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { BUILD_MIGRATION_HEAD, migrationManifest } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { runPhase2Migrations } from "./Phase2Migrations.ts";

const EXPECTED_PHASE2_TABLES = [
  "phase2_account_cooldowns",
  "phase2_account_epochs",
  "phase2_event_dedupe",
  "phase2_job_memories",
  "phase2_operation_receipts",
  "phase2_parent_edges",
  "phase2_scope_provenance",
  "phase2_search_grants",
] as const;

const EXPECTED_PHASE2_INDEXES = [
  "phase2_account_cooldowns_driver_idx",
  "phase2_account_epochs_driver_idx",
  "phase2_event_dedupe_coalesce_idx",
  "phase2_event_dedupe_expires_idx",
  "phase2_operation_receipts_thread_idx",
  "phase2_parent_edges_child_idx",
  "phase2_parent_edges_parent_idx",
  "phase2_parent_edges_state_idx",
  "phase2_scope_provenance_scope_idx",
  "phase2_search_grants_project_idx",
] as const;

describe("Phase2Migrations", () => {
  it.effect(
    "creates all 8 phase2_* tables and indexes idempotently without altering effect_sql_migrations (1..150)",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const upstreamHistory = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`
          SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
        `;
        assert.strictEqual(BUILD_MIGRATION_HEAD, 150);
        assert.deepStrictEqual(
          upstreamHistory.map((row) => [row.migration_id, row.name] as const),
          migrationManifest,
        );

        const ledgerRows = yield* sql<{ readonly version: number; readonly name: string }>`
          SELECT version, name FROM phase2_schema_migrations ORDER BY version
        `;
        assert.deepStrictEqual(
          ledgerRows.map((row) => [row.version, row.name] as const),
          [
            [1, "001_phase2_control"],
            [2, "002_phase2_search"],
            [3, "003_phase2_failover"],
            [4, "004_phase2_automation"],
          ],
        );

        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_schema
          WHERE type = 'table' AND name LIKE 'phase2_%' AND name != 'phase2_schema_migrations'
          ORDER BY name
        `;
        assert.deepStrictEqual(
          tables.map((row) => row.name),
          [...EXPECTED_PHASE2_TABLES],
        );

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_schema
          WHERE type = 'index' AND name LIKE 'phase2_%'
          ORDER BY name
        `;
        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          [...EXPECTED_PHASE2_INDEXES],
        );

        // Repeat run is a no-op and preserves both ledgers.
        const secondRun = yield* runPhase2Migrations();
        assert.deepStrictEqual(secondRun, []);

        // Works without taking a write lock on query-only connections once up to date.
        yield* sql`PRAGMA query_only = ON`;
        const readOnlyRun = yield* runPhase2Migrations();
        assert.deepStrictEqual(readOnlyRun, []);

        const upstreamHistoryAfter = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`
          SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
        `;
        assert.deepStrictEqual(
          upstreamHistoryAfter.map((row) => [row.migration_id, row.name] as const),
          migrationManifest,
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
