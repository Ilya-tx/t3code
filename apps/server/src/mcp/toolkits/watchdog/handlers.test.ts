import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as CommandWatchdog from "../../../watchdog/CommandWatchdog.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as WatchdogHandlers from "./handlers.ts";
import { WatchdogToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:watchdog");

const handle = (
  runtimeMode: RuntimeMode,
  options: {
    readonly runtimeModeCeiling?: RuntimeMode;
    readonly providerDowngradesFullAccess?: boolean;
  } = {},
) => {
  const runs: Array<CommandWatchdog.WatchdogRunInput> = [];
  const downgradeChecks: Array<string> = [];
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
          ...(options.runtimeModeCeiling === undefined
            ? {}
            : { runtimeModeCeiling: options.runtimeModeCeiling }),
        }),
        Layer.succeed(ThreadManagement.ThreadManagementService, {
          getThreadShell: () =>
            Effect.succeed({ ...liveThreadShell(threadId, { runtimeMode }), worktreePath: "/wt" }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Layer.succeed(Project.ProjectService, {
          getById: () => Effect.succeedNone,
          workspaceScanDirectory: (cwd: string) => Effect.succeed(cwd),
        } as unknown as Project.ProjectService["Service"]),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          fullAccessDowngraded: ({ scanCwd }: { readonly scanCwd: string }) => {
            downgradeChecks.push(scanCwd);
            return Effect.succeed(options.providerDowngradesFullAccess === true);
          },
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        Layer.succeed(
          CommandWatchdog.CommandWatchdog,
          CommandWatchdog.CommandWatchdog.of({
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
            status: () => Effect.succeed([]),
            cancel: ({ taskId }) =>
              Effect.fail(
                new CommandWatchdog.WatchdogError({
                  code: "not_found",
                  message: `No watchdog task ${taskId} in this thread.`,
                }),
              ),
            cancelForThread: () => Effect.succeed(0),
          }),
        ),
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
  return { runs, downgradeChecks, run, cancel };
};

it.effect("runs commands for full-access threads in the thread's checkout", () =>
  Effect.gen(function* () {
    const { runs, downgradeChecks, run, cancel } = handle("full-access");
    expect(yield* run({ command: "make", cwd: "web" })).toMatchObject({
      status: "backgrounded",
      taskId: "watchdog:1",
    });
    expect(runs).toEqual([{ command: "make", cwd: "web", baseCwd: "/wt", threadId }]);
    expect(downgradeChecks).toEqual(["/wt"]);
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

it.effect("refuses full-access threads an administrator's ceiling holds below full access", () =>
  Effect.gen(function* () {
    const { runs, run } = handle("full-access", { runtimeModeCeiling: "auto-accept-edits" });
    const result = yield* run({ command: "make" });
    expect(result).toMatchObject({ code: "capability_denied" });
    expect(JSON.stringify(result)).toContain("auto-accept-edits");
    expect(runs).toEqual([]);
  }),
);

it.effect("refuses full-access threads whose provider settings downgrade full access", () =>
  Effect.gen(function* () {
    const { runs, downgradeChecks, run } = handle("full-access", {
      providerDowngradesFullAccess: true,
    });
    expect(yield* run({ command: "make" })).toMatchObject({ code: "capability_denied" });
    expect(downgradeChecks).toEqual(["/wt"]);
    expect(runs).toEqual([]);
  }),
);

it.effect("runs under a full-access ceiling", () =>
  Effect.gen(function* () {
    const { runs, run } = handle("full-access", { runtimeModeCeiling: "full-access" });
    expect(yield* run({ command: "make" })).toMatchObject({ status: "backgrounded" });
    expect(runs).toHaveLength(1);
  }),
);
