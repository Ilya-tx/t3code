import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as AutomationSchema from "./schema/automation.ts";
import * as ControlSchema from "./schema/control.ts";
import * as FailoverSchema from "./schema/failover.ts";
import * as SearchSchema from "./schema/search.ts";

const PHASE2_MIGRATIONS = [
  { version: 1, name: "001_phase2_control", apply: ControlSchema.apply },
  { version: 2, name: "002_phase2_search", apply: SearchSchema.apply },
  { version: 3, name: "003_phase2_failover", apply: FailoverSchema.apply },
  { version: 4, name: "004_phase2_automation", apply: AutomationSchema.apply },
] as const;

export const runPhase2Migrations = Effect.fn("Phase2Migrations.run")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledgerTable = yield* sql`
    SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'phase2_schema_migrations'
  `;
  const appliedVersions = new Set<number>();
  if (ledgerTable.length > 0) {
    const rows = yield* sql<{ readonly version: number }>`
      SELECT version FROM phase2_schema_migrations ORDER BY version
    `;
    for (const row of rows) {
      appliedVersions.add(row.version);
    }
  }
  const pending = PHASE2_MIGRATIONS.filter((migration) => !appliedVersions.has(migration.version));
  if (pending.length === 0) {
    return [] as ReadonlyArray<readonly [number, string]>;
  }

  const appliedAt = DateTime.formatIso(yield* DateTime.now);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE IF NOT EXISTS phase2_schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        )
      `;
      const applied: Array<readonly [number, string]> = [];
      for (const migration of pending) {
        yield* migration.apply();
        yield* sql`
          INSERT OR IGNORE INTO phase2_schema_migrations (version, name, applied_at)
          VALUES (${migration.version}, ${migration.name}, ${appliedAt})
        `;
        applied.push([migration.version, migration.name] as const);
      }
      return applied as ReadonlyArray<readonly [number, string]>;
    }),
  );
});
