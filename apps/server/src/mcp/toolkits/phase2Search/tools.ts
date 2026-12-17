import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectId,
  ScopedSearchResult,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Tool, Toolkit } from "effect/ai";

import * as SearchService from "../../../phase2/search/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const describedString = <A, RD, RE>(schema: Schema.Codec<A, string, RD, RE>, description: string) =>
  Schema.String.annotate({ description }).pipe(Schema.decodeTo(schema));

const SessionSearchTool = Tool.make("t3_session_search", {
  description:
    "FTS5 search across Claude, Codex, and Antigravity sessions (messages, turn items, subagents) inside your granted sensitivity scope. Prefer over t3_thread_search for subagents, tool output, or cross-provider history. Unknown provenance or revoked grants return SUPPRESS_ALL (fail closed); never read raw transcripts or SQLite.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    query: describedString(
      TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
      "FTS5 query (supports _.-/+ tokens, <=200 chars).",
    ),
    projectIds: Schema.optionalKey(
      Schema.Array(ProjectId).annotate({
        description: "Restrict to granted projects; omit for caller scope.",
      }),
    ),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })).annotate({
        description: "Max hits (1-50).",
      }),
    ),
  }),
  success: ScopedSearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SearchService.ScopedSearchService,
    SqlClient.SqlClient,
  ],
})
  .annotate(Tool.Title, "Search indexed sessions")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const Phase2SearchToolkit = Toolkit.make(SessionSearchTool);
