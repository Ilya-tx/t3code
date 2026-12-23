import { AuthorityDeniedError } from "@t3tools/contracts/phase2/control";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as ControlService from "../../../phase2/control/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { Phase2ControlToolkit } from "./tools.ts";

const requireOrchestratingThreadScope = Effect.fn(
  "Phase2ControlMcp.requireOrchestratingThreadScope",
)(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.capabilities.has("orchestration")) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This MCP credential does not grant orchestration capabilities.",
    });
  }
  return yield* McpInvocationContext.requireThreadScope(scope, "This tool");
});

const handlers = {
  t3_approval_respond: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const callerScope = yield* requireOrchestratingThreadScope();
      const callerThreadId = callerScope.thread.threadId;
      if (input.parentThreadId !== undefined && input.parentThreadId !== callerThreadId) {
        return yield* new AuthorityDeniedError({
          action: input.decision,
          reason: "Caller thread cannot respond to approvals on behalf of another parent thread.",
          threadId: callerThreadId,
        });
      }
      const control = yield* ControlService.TaskControlService;
      return yield* control.respondApproval({
        ...input,
        parentThreadId: callerThreadId,
      });
    }),
  ),
  t3_edge_reconcile: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const callerScope = yield* requireOrchestratingThreadScope();
      const control = yield* ControlService.TaskControlService;
      return yield* control.reconcileEdge(input, {
        expectedParentThreadId: callerScope.thread.threadId,
      });
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof Phase2ControlToolkit.tools>;

export const layer = McpToolAccess.toLayer(Phase2ControlToolkit, handlers);
