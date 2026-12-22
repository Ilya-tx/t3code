import { type ProjectId, SessionSearchError, type SessionSearchInput } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as SessionSearch from "./service.ts";

/** Searches the index the last server left, for the CLI while no server runs. Opens the database read-only. */
export const searchOffline = Effect.fn("SessionSearch.searchOffline")(function* (
  config: ServerConfig.ServerConfig["Service"],
  input: Omit<SessionSearchInput, "projectIds">,
  projects: ReadonlyArray<string>,
) {
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const path = yield* Path.Path;
    const search = yield* SessionSearch.SessionSearch;
    if (projects.length === 0) return yield* search.search(input);
    const rows = yield* sql<{ readonly id: ProjectId }>`
      SELECT project_id AS id FROM projection_projects
      WHERE deleted_at IS NULL AND (
        ${sql.in("project_id", projects)}
        OR ${sql.in(
          "workspace_root",
          projects.map((project) => path.resolve(project)),
        )}
      )
    `.pipe(Effect.mapError((cause) => new SessionSearchError({ cause })));
    return yield* search.search({ ...input, projectIds: rows.map((row) => row.id) });
  }).pipe(
    Effect.provide(
      SessionSearch.layer.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: config.dbPath, readonly: true })),
        Layer.provide(ServerConfig.layer(config)),
      ),
    ),
    Effect.mapError((cause) => new SessionSearchError({ cause })),
  );
});
