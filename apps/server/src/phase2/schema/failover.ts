import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const apply = Effect.fn("Phase2Schema.failover.apply")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS phase2_account_epochs (
      thread_id TEXT PRIMARY KEY,
      provider_driver TEXT NOT NULL,
      active_handle_id TEXT,
      account_epoch INTEGER NOT NULL DEFAULT 0,
      human_floor_epoch INTEGER NOT NULL DEFAULT 0,
      active_run_id TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS phase2_account_epochs_driver_idx
      ON phase2_account_epochs (provider_driver, active_handle_id)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS phase2_account_cooldowns (
      handle_id TEXT PRIMARY KEY,
      provider_driver TEXT NOT NULL,
      resets_at TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      exhausted_until TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS phase2_account_cooldowns_driver_idx
      ON phase2_account_cooldowns (provider_driver, resets_at)
  `;
});
