import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const apply = Effect.fn("Phase2Schema.automation.apply")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS phase2_event_dedupe (
      task_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      coalesce_key TEXT,
      state TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY (task_id, event_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS phase2_event_dedupe_expires_idx
      ON phase2_event_dedupe (expires_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS phase2_event_dedupe_coalesce_idx
      ON phase2_event_dedupe (task_id, coalesce_key)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS phase2_job_memories (
      task_id TEXT PRIMARY KEY,
      content_md TEXT NOT NULL,
      byte_len INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});
