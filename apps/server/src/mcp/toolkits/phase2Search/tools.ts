import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { SessionSearchInput, SessionSearchResult } from "@t3tools/contracts/phase2/search";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as SessionSearch from "../../../phase2/search/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const SessionSearchTool = Tool.make("t3_session_search", {
  description:
    "Search all past work: messages, commands, tool calls, changed files, errors, plans and subagents, in active and archived threads. Not command output. Every word must match; the last may be a prefix. Returns each thread's best match. `projectIds`: those projects, else yours, else all outside a thread.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...SessionSearchInput.fields,
  }),
  success: SessionSearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SessionSearch.SessionSearch,
    SqlClient.SqlClient,
  ],
})
  .annotate(Tool.Title, "Search past sessions")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const Phase2SearchToolkit = Toolkit.make(SessionSearchTool);
