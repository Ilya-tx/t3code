import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as FailoverService from "../../../phase2/failover/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { Phase2FailoverToolkit } from "./tools.ts";

const handlers = {
  t3_account_failover_status: McpToolAccess.reads(
    ({ environmentId: _forwarded, threadId, providerDriver }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (!scope.capabilities.has("orchestration")) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This MCP credential does not grant orchestration capabilities.",
          });
        }
        const resolvedThreadId = threadId ?? scope.thread?.threadId;
        if (resolvedThreadId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass `threadId` when calling `t3_account_failover_status` outside a thread.",
          });
        }

        const failover = yield* FailoverService.AccountFailoverService;
        return yield* failover
          .getStatus({
            threadId: resolvedThreadId,
            providerDriver,
          })
          .pipe(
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
} satisfies McpToolAccess.Handlers<typeof Phase2FailoverToolkit.tools>;

export const layer = McpToolAccess.toLayer(Phase2FailoverToolkit, handlers);
