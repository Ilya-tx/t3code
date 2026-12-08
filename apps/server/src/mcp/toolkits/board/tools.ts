import {
  BoardMcpPostInput,
  BoardMcpPostResult,
  BoardMcpReadInput,
  BoardMcpReadResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";

import * as BoardStreamService from "../../../board/BoardStreamService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  BoardStreamService.BoardStreamService,
  PeerMcpClient.PeerMcpClient,
];

const BoardPostTool = Tool.make("t3_board_post", {
  description:
    "Post an entry to the shared agent board (status, pointer, verifier, audit, blocker, approval, breaker, best-of-2, handoff, done, chat). Pass `environmentId` to post to a linked machine.",
  parameters: BoardMcpPostInput,
  success: BoardMcpPostResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Post to the agent board")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const BoardReadTool = Tool.make("t3_board_read", {
  description:
    "Read recent entries, handoffs, and host telemetry from the shared agent board. Pass `environmentId` to read from a linked machine.",
  parameters: BoardMcpReadInput,
  success: BoardMcpReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read the agent board")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const BoardToolkit = Toolkit.make(BoardPostTool, BoardReadTool);
