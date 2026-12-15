import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveActiveWatchdogs } from "./WatchdogBar.logic";

const at = (ms: number) => DateTime.makeUnsafe(ms);

const toolCall = (
  toolName: string,
  input: unknown,
  output: unknown,
  startedMs = 0,
): ThreadStructureTurnItem =>
  ({
    type: "dynamic_tool",
    status: "completed",
    toolName,
    input,
    output,
    startedAt: at(startedMs),
    completedAt: at(startedMs + 5000),
  }) as unknown as ThreadStructureTurnItem;

const wake = (taskId: string): ThreadStructureTurnItem =>
  ({
    type: "notification",
    source: { kind: "command" },
    outcome: "completed",
    summary: "build: finished in 42s",
    detail: `Watchdog ${taskId} (build) exited with code 0 after 42s.\nCommand: make`,
  }) as unknown as ThreadStructureTurnItem;

describe("deriveActiveWatchdogs", () => {
  it("lists backgrounded commands until their wake, cancel or timeout", () => {
    const items = [
      toolCall(
        "mcp__t3-code__watchdog_run",
        { command: "make", label: "build" },
        {
          taskId: "watchdog:a",
        },
      ),
      toolCall("watchdog_run", { command: "pnpm install\n--frozen" }, { taskId: "watchdog:b" }),
      toolCall(
        "watchdog_run",
        { command: "sleep 9", timeoutSeconds: 10 },
        {
          taskId: "watchdog:c",
        },
      ),
      // Returned at once: no task id, nothing running.
      toolCall("watchdog_run", { command: "ls" }, {}),
      toolCall("t3-code/watchdog_run", { command: "make test" }, { taskId: "watchdog:d" }),
      toolCall("mcp__t3-code__delegate_task", {}, { taskId: "watchdog:e" }),
    ];
    expect(deriveActiveWatchdogs(items, 30_000)).toEqual([
      { taskId: "watchdog:a", label: "build", startedAtMs: 0 },
      { taskId: "watchdog:b", label: "pnpm install", startedAtMs: 0 },
      { taskId: "watchdog:c", label: "sleep 9", startedAtMs: 0 },
      { taskId: "watchdog:d", label: "make test", startedAtMs: 0 },
    ]);
    // Past 10s timeout plus a minute of grace, c is stale.
    expect(deriveActiveWatchdogs(items, 80_000).map((task) => task.taskId)).toEqual([
      "watchdog:a",
      "watchdog:b",
      "watchdog:d",
    ]);
    expect(
      deriveActiveWatchdogs(
        [
          ...items,
          wake("watchdog:a"),
          toolCall(
            "mcp__t3-code__watchdog_cancel",
            { taskId: "watchdog:b" },
            {
              taskId: "watchdog:b",
            },
          ),
        ],
        30_000,
      ).map((task) => task.taskId),
    ).toEqual(["watchdog:c", "watchdog:d"]);
  });

  it("clears a command whose wake is queued behind the active turn", () => {
    const items = [
      toolCall("watchdog_run", { command: "make", label: "build" }, { taskId: "watchdog:a" }),
      toolCall("watchdog_run", { command: "make test" }, { taskId: "watchdog:b" }),
    ];
    // The server names the wake's message after the task, before any notice is written.
    const runs = [{ userMessageId: "message:watchdog:a" }, { userMessageId: "message:user:1" }];
    expect(deriveActiveWatchdogs(items, 30_000, runs).map((task) => task.taskId)).toEqual([
      "watchdog:b",
    ]);
  });

  it("clears commands started at or before thread.stop, keeps later ones, and clears on departure", () => {
    const items = [
      toolCall(
        "watchdog_run",
        { command: "make", label: "before" },
        { taskId: "watchdog:a" },
        1000,
      ),
      toolCall(
        "watchdog_run",
        { command: "make test", label: "at-stop" },
        { taskId: "watchdog:b" },
        5000,
      ),
      toolCall(
        "watchdog_run",
        { command: "make lint", label: "after" },
        { taskId: "watchdog:c" },
        8000,
      ),
    ];
    expect(
      deriveActiveWatchdogs(items, 30_000, [], { lastStoppedAt: at(5000) }).map(
        (task) => task.taskId,
      ),
    ).toEqual(["watchdog:c"]);
    expect(
      deriveActiveWatchdogs(items, 30_000, [], { lastStoppedAt: at(5000), departing: true }),
    ).toEqual([]);
  });
});
