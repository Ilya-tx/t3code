import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ScopedSearchInput,
  ScopedSearchResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Tool, Toolkit } from "effect/ai";

import * as SearchService from "../../../phase2/search/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const SessionSearchTool = Tool.make("t3_session_search", {
  description:
    "Search provider-neutral session history (messages, turn items, and subagents) within your granted project scope. Returns redacted snippets and provenance metadata. Pass `environmentId` to search a linked machine.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    query: ScopedSearchInput.fields.query,
    projectIds: ScopedSearchInput.fields.projectIds,
    limit: ScopedSearchInput.fields.limit,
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
  .annotate(Tool.Title, "Search scoped session history")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const Phase2SearchToolkit = Toolkit.make(SessionSearchTool);
