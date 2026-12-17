import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const apply = Effect.fn("Phase2Schema.search.apply")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS phase2_search_grants (
      principal_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      sensitivity_scope TEXT NOT NULL,
      grant_epoch INTEGER NOT NULL DEFAULT 1,
      revoked_at TEXT,
      PRIMARY KEY (principal_id, project_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS phase2_search_grants_project_idx
      ON phase2_search_grants (project_id, revoked_at)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS phase2_scope_provenance (
      project_id TEXT PRIMARY KEY,
      sensitivity_scope TEXT NOT NULL,
      grant_epoch INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS phase2_scope_provenance_scope_idx
      ON phase2_scope_provenance (sensitivity_scope)
  `;
});
