import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, type RuntimeMode, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as CommandWatchdog from "../../../watchdog/CommandWatchdog.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as WatchdogHandlers from "./handlers.ts";
import { WatchdogToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:watchdog");

const handle = (runtimeMode: RuntimeMode) => {
  const runs: Array<CommandWatchdog.WatchdogRunInput> = [];
  const layer = McpToolAccess.HandlersLayer.layer(WatchdogHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:watchdog"),
          requestNamespace: "provider:watchdog",
          thread: {
            threadId,
            providerSessionId: "provider:watchdog",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({ ...liveThreadShell(threadId, { runtimeMode }), worktreePath: "/wt" }),
        }),
        Layer.mock(Project.ProjectService)({
          getById: () => Effect.succeedNone,
        }),
        Layer.mock(CommandWatchdog.CommandWatchdog)({
          run: (input) => {
            runs.push(input);
            return Effect.succeed({
              status: "backgrounded",
              taskId: "watchdog:1",
              label: "build",
              elapsedMs: 5000,
              next: CommandWatchdog.BACKGROUNDED_NEXT,
            });
          },
          cancel: ({ taskId }) =>
            Effect.fail(
              new CommandWatchdog.WatchdogError({
                code: "not_found",
                message: `No watchdog task ${taskId} in this thread.`,
              }),
            ),
        }),
      ),
    ),
  );
  const run = (params: { readonly command: string; readonly cwd?: string }) =>
    WatchdogToolkit.pipe(
      Effect.flatMap((toolkit) => toolkit.handle("watchdog_run", params)),
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
      Effect.provide(layer),
    );
  const cancel = (taskId: string) =>
    WatchdogToolkit.pipe(
      Effect.flatMap((toolkit) => toolkit.handle("watchdog_cancel", { taskId })),
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
      Effect.provide(layer),
    );
  return { runs, run, cancel };
};

it.effect("runs commands for full-access threads in the thread's checkout", () =>
  Effect.gen(function* () {
    const { runs, run, cancel } = handle("full-access");
    expect(yield* run({ command: "make", cwd: "web" })).toMatchObject({
      status: "backgrounded",
      taskId: "watchdog:1",
    });
    expect(runs).toEqual([{ command: "make", cwd: "web", baseCwd: "/wt", threadId }]);
    expect(yield* cancel("watchdog:2")).toMatchObject({
      code: "task_not_found",
    });
  }),
);

it.effect("refuses threads whose commands need approval", () =>
  Effect.gen(function* () {
    const { runs, run } = handle("approval-required");
    expect(yield* run({ command: "rm -rf build" })).toMatchObject({
      code: "capability_denied",
    });
    expect(runs).toEqual([]);
  }),
);
