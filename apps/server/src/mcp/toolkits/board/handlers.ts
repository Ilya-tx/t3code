import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as BoardStreamService from "../../../board/BoardStreamService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BoardToolkit } from "./tools.ts";

// Cross-machine forwarding for `environmentId` is enforced centrally by McpToolAccess.routed + PeerForwarding.
const handlers = {
  t3_board_post: McpToolAccess.writes(
    ({ environmentId: _forwarded, ...payload }) =>
      Effect.gen(function* () {
        const board = yield* BoardStreamService.BoardStreamService;
        return yield* board.post(payload, { authorKind: "agent" }).pipe(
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
  t3_board_read: McpToolAccess.reads(({ environmentId: _forwarded, ...query }) =>
    Effect.gen(function* () {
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
