import { BoardMcpPostResult, BoardMcpReadResult, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as BoardStreamService from "../../../board/BoardStreamService.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BoardToolkit } from "./tools.ts";

const handlers = {
  t3_board_post: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const { environmentId, ...payload } = input;
        if (environmentId !== undefined && environmentId !== scope.environmentId) {
          const peer = yield* PeerMcpClient.PeerMcpClient;
          return yield* peer.call({
            environmentId,
            tool: "t3_board_post",
            arguments: payload,
            limits: { runtimeMode: "auto-accept-edits", interactionMode: "default" },
            success: BoardMcpPostResult,
          });
        }
        const board = yield* BoardStreamService.BoardStreamService;
        return yield* board.post(payload).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code:
                  error._tag === "BoardPathValidationError"
                    ? "invalid_request"
                    : "orchestration_error",
                message: error.message,
              }),
          ),
        );
      }),
    { linkedCallers: "allowed" },
  ),
  t3_board_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { environmentId, ...query } = input;
      if (environmentId !== undefined && environmentId !== scope.environmentId) {
        const peer = yield* PeerMcpClient.PeerMcpClient;
        return yield* peer.call({
          environmentId,
          tool: "t3_board_read",
          arguments: query,
          limits: { runtimeMode: "approval-required", interactionMode: "default" },
          success: BoardMcpReadResult,
        });
      }
      const board = yield* BoardStreamService.BoardStreamService;
      return yield* board.snapshot(query).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            }),
        ),
      );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof BoardToolkit.tools>;

export const layer = McpToolAccess.toLayer(BoardToolkit, handlers);
