import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SessionSearch from "../../../phase2/search/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { Phase2SearchToolkit } from "./tools.ts";

const unavailable = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

const handlers = {
  // The same reach as t3_thread_search: the named projects, else the caller's, else all.
  t3_session_search: McpToolAccess.readsHistory(({ environmentId: _forwarded, ...input }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const sessions = yield* SessionSearch.SessionSearch;
      const sql = yield* SqlClient.SqlClient;
      const projectIds =
        input.projectIds !== undefined || scope.thread === undefined
          ? input.projectIds
          : yield* sql<{ readonly projectId: ProjectId }>`
              SELECT project_id AS projectId FROM orchestration_v2_projection_threads
              WHERE thread_id = ${scope.thread.threadId}
            `.pipe(
              Effect.map((rows) => rows.map((row) => row.projectId)),
              Effect.mapError(unavailable),
            );
      const result = yield* sessions
        .search({
          ...input,
          ...(projectIds === undefined ? {} : { projectIds }),
        })
        .pipe(Effect.mapError(unavailable));
      return {
        ...result,
        hits: result.hits.map((hit) => ({
          ...hit,
          link: McpInvocationContext.threadLinkFor(scope, hit.threadId, hit.title),
        })),
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof Phase2SearchToolkit.tools>;

export const layer = McpToolAccess.toLayer(Phase2SearchToolkit, handlers);
