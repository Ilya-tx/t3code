import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const apply = Effect.fn("Phase2Schema.control.apply")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS phase2_parent_edges (
      edge_id TEXT PRIMARY KEY,
      parent_thread_id TEXT NOT NULL,
      child_thread_id TEXT NOT NULL,
      lease_generation INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      authority_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS phase2_parent_edges_parent_idx
      ON phase2_parent_edges (parent_thread_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS phase2_parent_edges_child_idx
      ON phase2_parent_edges (child_thread_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS phase2_parent_edges_state_idx
      ON phase2_parent_edges (state)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS phase2_operation_receipts (
      operation_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      lease_generation INTEGER NOT NULL,
      effect_class TEXT NOT NULL,
      outcome_hash TEXT NOT NULL,
      provenance_json TEXT NOT NULL,
      committed_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS phase2_operation_receipts_thread_idx
      ON phase2_operation_receipts (thread_id, committed_at)
  `;
});
