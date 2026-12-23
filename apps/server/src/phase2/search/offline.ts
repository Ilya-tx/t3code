import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SessionSearchError, type SessionSearchInput } from "@t3tools/contracts/phase2/search";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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
    const fileSystem = yield* FileSystem.FileSystem;
    const search = yield* SessionSearch.SessionSearch;
    if (projects.length === 0) return yield* search.search(input);
    const rows = yield* sql<{ readonly id: ProjectId; readonly workspaceRoot: string }>`
      SELECT project_id AS id, workspace_root AS workspaceRoot FROM projection_projects
      WHERE deleted_at IS NULL
    `.pipe(Effect.mapError((cause) => new SessionSearchError({ cause })));
    const realPath = (value: string) =>
      fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
    const contains = (root: string, candidate: string) => {
      const relative = path.relative(root, candidate);
      return (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      );
    };
    const roots = yield* Effect.forEach(rows, (row) =>
      Effect.map(realPath(path.resolve(row.workspaceRoot)), (root) => ({ id: row.id, root })),
    );
    const matched = new Set<ProjectId>();
    for (const identifier of projects) {
      const byId = rows.find((row) => row.id === identifier);
      if (byId !== undefined) {
        matched.add(byId.id);
        continue;
      }
      const candidate = yield* realPath(path.resolve(identifier));
      const deepest = roots
        .filter(({ root }) => contains(root, candidate))
        .toSorted((left, right) => right.root.length - left.root.length)[0];
      if (deepest !== undefined) matched.add(deepest.id);
    }
    return yield* search.search({ ...input, projectIds: [...matched] });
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
