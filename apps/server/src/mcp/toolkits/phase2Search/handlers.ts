import { OrchestratorMcpFailure, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SearchService from "../../../phase2/search/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { Phase2SearchToolkit } from "./tools.ts";

const handlers = {
  t3_session_search: McpToolAccess.readsHistory(({ environmentId: _forwarded, ...input }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const search = yield* SearchService.ScopedSearchService;
      const sql = yield* SqlClient.SqlClient;
      const principalId =
        scope.thread?.threadId ?? scope.client?.sessionId ?? scope.requestNamespace;

      let projectIds = input.projectIds;
      if (projectIds === undefined && scope.thread !== undefined) {
        const rows = yield* sql<{ readonly project_id: ProjectId }>`
          SELECT project_id
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${scope.thread.threadId}
            AND deleted_at IS NULL
          LIMIT 1
        `.pipe(Effect.orDie);
        const threadProjectId = rows[0]?.project_id;
        if (threadProjectId !== undefined) {
          projectIds = [threadProjectId];
        }
      }

      return yield* search
        .queryScoped({
          query: input.query,
          principalId,
          ...(projectIds === undefined ? {} : { projectIds }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code:
                  error._tag === "UnknownProvenanceError"
                    ? "capability_denied"
                    : "orchestration_error",
                message: error.message,
              }),
          ),
        );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof Phase2SearchToolkit.tools>;

export const layer = McpToolAccess.toLayer(Phase2SearchToolkit, handlers);
