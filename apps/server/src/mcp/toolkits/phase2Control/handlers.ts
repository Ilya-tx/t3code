import { AuthorityDeniedError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ControlService from "../../../phase2/control/service.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { Phase2ControlToolkit } from "./tools.ts";

const ALLOWED_SECRET_EXEC_RUNTIME_MODES = new Set<string>([
  "auto-accept-edits",
  "auto",
  "full-access",
]);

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
  t3_mcp_exec: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const callerScope = yield* requireOrchestratingThreadScope();
      const callerThreadId = callerScope.thread.threadId;
      const caller = yield* loadCaller();
      if (
        caller.scope.client?.linked === true ||
        caller.scope.client?.senderThread !== undefined ||
        caller.caller?.linkOrigin !== undefined ||
        callerLinkOrigin(caller) !== undefined
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Linked callers cannot execute host secret MCP tools.",
        });
      }
      if (caller.scope.runtimeModeCeiling === "approval-required") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Runtime mode ceiling approval-required prohibits secret MCP execution.",
        });
      }
      if (
        caller.caller === undefined ||
        !ALLOWED_SECRET_EXEC_RUNTIME_MODES.has(caller.caller.runtimeMode) ||
        caller.caller.interactionMode !== "default"
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Caller thread runtime or interaction mode prohibits secret MCP execution.",
        });
      }
      if (input.threadId !== undefined && input.threadId !== callerThreadId) {
        return yield* new AuthorityDeniedError({
          action: "execSecretMcp",
          reason: "Caller thread cannot execute secret MCP tools on behalf of another thread.",
          threadId: callerThreadId,
        });
      }
      const control = yield* ControlService.TaskControlService;
      return yield* control.execSecretMcp({
        ...input,
        threadId: callerThreadId,
      });
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof Phase2ControlToolkit.tools>;

export const layer = McpToolAccess.toLayer(Phase2ControlToolkit, handlers);
