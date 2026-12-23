import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as CommandWatchdog from "../../../watchdog/CommandWatchdog.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import { assertFullAccess, loadCaller, unavailable } from "../../threadAccess.ts";
import { WatchdogToolkit } from "./tools.ts";

const toFailure = (error: CommandWatchdog.WatchdogError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "not_found"
        ? "task_not_found"
        : error.code === "spawn_failed"
          ? "orchestration_error"
          : "invalid_request",
    message: error.message,
  });

const NEEDS_FULL_ACCESS =
  "watchdog_run runs commands without approval, so only a full-access thread in default mode may call it. Run the command with your own shell tool instead.";

const refuseDowngraded = (why: string) =>
  Effect.fail(
    new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `${NEEDS_FULL_ACCESS} This thread is set to full access, but ${why}.`,
    }),
  );

const callerThreadId = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "Watchdog tools")),
  Effect.map((scope) => scope.thread.threadId),
);

export const layer = McpToolAccess.toLayer(WatchdogToolkit, {
  watchdog_run: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* loadCaller();
      // It runs without the provider's own command approvals, so only threads that need none may.
      yield* assertFullAccess(caller, NEEDS_FULL_ACCESS);
      // The stored mode is what was asked for; refuse when the thread actually runs below it.
      const ceiling = caller.scope.runtimeModeCeiling;
      if (ceiling !== undefined && ceiling !== "full-access") {
        return yield* refuseDowngraded(`an administrator limits threads here to ${ceiling}`);
      }
      yield* assertNotLinked(caller, "run commands on this machine");
      const thread = caller.caller;
      if (thread === undefined) return yield* unavailable();
      const projects = yield* Project.ProjectService;
      const project = yield* projects
        .getById(thread.projectId)
        .pipe(Effect.mapError(() => unavailable()));
      const baseCwd =
        thread.worktreePath ??
        Option.getOrUndefined(Option.map(project, ({ workspaceRoot }) => workspaceRoot));
      if (baseCwd !== undefined) {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const downgraded = yield* registry.fullAccessDowngraded({
          instanceId: thread.providerInstanceId,
          scanCwd: yield* projects.workspaceScanDirectory(baseCwd),
        });
        if (downgraded) {
          return yield* refuseDowngraded(
            "its provider settings turn off full access in this folder",
          );
        }
      }
      const watchdog = yield* CommandWatchdog.CommandWatchdog;
      return yield* watchdog
        .run({ ...input, threadId: thread.id, cwd: input.cwd, baseCwd })
        .pipe(Effect.mapError(toFailure));
    }),
  ),
  watchdog_status: McpToolAccess.readsAsCaller(({ taskId }) =>
    Effect.gen(function* () {
      const threadId = yield* callerThreadId;
      const watchdog = yield* CommandWatchdog.CommandWatchdog;
      const tasks = yield* watchdog.status({ threadId, taskId }).pipe(Effect.mapError(toFailure));
      return { tasks };
    }),
  ),
  watchdog_cancel: McpToolAccess.actsAsCaller(({ taskId }) =>
    Effect.gen(function* () {
      const threadId = yield* callerThreadId;
      const watchdog = yield* CommandWatchdog.CommandWatchdog;
      return yield* watchdog.cancel({ threadId, taskId }).pipe(Effect.mapError(toFailure));
    }),
  ),
});
