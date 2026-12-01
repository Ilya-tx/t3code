// @effect-diagnostics nodeBuiltinImport:off - Tests gate commands through a FIFO and inspect their processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import * as CommandWatchdog from "./CommandWatchdog.ts";

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const threadId = ThreadId.make("thread:watchdog-test");
const otherThreadId = ThreadId.make("thread:watchdog-other");

const setup = Effect.gen(function* () {
  const wakes = yield* Queue.unbounded<CommandWatchdog.WatchdogOutcome>();
  const watchdog = yield* CommandWatchdog.make({
    notify: (outcome) => Queue.offer(wakes, outcome),
  });
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-watchdog-"));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  return { watchdog, wakes, dir };
});

/** A command blocked on this FIFO until the test writes a line into it. */
const makeGate = (dir: string) => {
  const path = NodePath.join(dir, "gate");
  NodeChildProcess.execFileSync("mkfifo", [path]);
  return {
    path,
    open: Effect.promise(() => NodeFS.promises.writeFile(path, "go\n")),
  };
};

/** Empty when gone, `Z…` once only a zombie is left. */
const processState = (pid: number) =>
  NodeChildProcess.spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim();

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("CommandWatchdog", () => {
  it.live("returns a fast command's output at once and wakes no thread", () =>
    Effect.gen(function* () {
      const { watchdog, wakes } = yield* setup;
      const result = yield* watchdog.run({
        threadId,
        command: "printf 'hello\\n'; printf 'warn\\n' >&2",
        cwd: undefined,
      });
      expect(result).toMatchObject({
        status: "completed",
        exitCode: 0,
        stdoutTail: "hello\n",
        stderrTail: "warn\n",
      });
      expect(yield* Queue.size(wakes)).toBe(0);

      const failed = yield* watchdog.run({ threadId, command: "exit 7", cwd: undefined });
      expect(failed).toMatchObject({ status: "failed", exitCode: 7 });
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("backgrounds a slow command and wakes its thread with the exit code and tail", () =>
    Effect.gen(function* () {
      const { watchdog, wakes, dir } = yield* setup;
      const gate = makeGate(dir);
      const result = yield* watchdog.run({
        threadId,
        command: `printf 'started\\n'; cat "${gate.path}" > /dev/null; printf 'finished\\n'; exit 3`,
        cwd: dir,
        label: "slow build",
        waitSeconds: 1,
      });
      expect(result).toMatchObject({
        status: "backgrounded",
        label: "slow build",
        next: CommandWatchdog.BACKGROUNDED_NEXT,
      });
      if (result.status !== "backgrounded") return;
      expect(result.taskId).toMatch(/^watchdog:/);

      const [running] = yield* watchdog.status({ threadId, taskId: result.taskId });
      expect(running).toMatchObject({ status: "running", stdoutTail: "started\n" });
      expect(yield* watchdog.status({ threadId: otherThreadId })).toEqual([]);

      yield* gate.open;
      const wake = yield* Queue.take(wakes);
      expect(wake).toMatchObject({
        taskId: result.taskId,
        threadId,
        label: "slow build",
        status: "failed",
        exitCode: 3,
        stdoutTail: "started\nfinished\n",
      });
      expect(CommandWatchdog.outcomeText(wake)).toContain("exited with code 3");
      expect(CommandWatchdog.outcomeSummary(wake)).toBe("slow build: failed with exit code 3");
      expect((yield* watchdog.status({ threadId }))[0]).toMatchObject({
        taskId: result.taskId,
        status: "failed",
        exitCode: 3,
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("cancel ends the whole process group without waking the thread", () =>
    Effect.gen(function* () {
      const { watchdog, wakes, dir } = yield* setup;
      const gate = makeGate(dir);
      const pidFile = NodePath.join(dir, "child.pid");
      const result = yield* watchdog.run({
        threadId,
        command: `sleep 300 & echo $! > "${pidFile}"; cat "${gate.path}"; wait`,
        cwd: dir,
        waitSeconds: 1,
      });
      if (result.status !== "backgrounded")
        throw new Error(`expected backgrounded: ${result.status}`);
      const grandchild = Number(NodeFS.readFileSync(pidFile, "utf8").trim());

      yield* Effect.flip(watchdog.cancel({ threadId: otherThreadId, taskId: result.taskId }));
      const cancelled = yield* watchdog.cancel({ threadId, taskId: result.taskId });
      expect(cancelled.status).toBe("cancelled");
      expect(processState(grandchild)).toMatch(/^(Z.*)?$/);
      expect(yield* Queue.size(wakes)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("a hung command is stopped at its timeout and wakes the thread", () =>
    Effect.gen(function* () {
      const { watchdog, wakes, dir } = yield* setup;
      const gate = makeGate(dir);
      const result = yield* watchdog.run({
        threadId,
        command: `printf 'waiting\\n'; cat "${gate.path}"`,
        cwd: dir,
        waitSeconds: 1,
        timeoutSeconds: 2,
      });
      expect(result.status).toBe("backgrounded");
      const wake = yield* Queue.take(wakes);
      expect(wake).toMatchObject({ status: "timed_out", exitCode: null, stdoutTail: "waiting\n" });
      expect(CommandWatchdog.outcomeSummary(wake)).toContain("timed out after 2s");
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("server shutdown ends running commands without waking threads", () =>
    Effect.gen(function* () {
      const wakes = yield* Queue.unbounded<CommandWatchdog.WatchdogOutcome>();
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-watchdog-"));
      const gate = makeGate(dir);
      const pidFile = NodePath.join(dir, "child.pid");
      yield* Effect.gen(function* () {
        const watchdog = yield* CommandWatchdog.make({
          notify: (outcome) => Queue.offer(wakes, outcome),
        });
        const result = yield* watchdog.run({
          threadId,
          command: `sleep 300 & echo $! > "${pidFile}"; cat "${gate.path}"; wait`,
          cwd: dir,
          waitSeconds: 1,
        });
        expect(result.status).toBe("backgrounded");
      }).pipe(Effect.scoped);
      const grandchild = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
      expect(processState(grandchild)).toMatch(/^(Z.*)?$/);
      expect(yield* Queue.size(wakes)).toBe(0);
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }).pipe(Effect.provide(services)),
  );
});

describe("CommandWatchdog text", () => {
  it("clamps waits and strips terminal escapes from tails", () => {
    expect(CommandWatchdog.clamp(undefined, 5, 1, 15)).toBe(5);
    expect(CommandWatchdog.clamp(0, 5, 1, 15)).toBe(1);
    expect(CommandWatchdog.clamp(99, 5, 1, 15)).toBe(15);
    expect(CommandWatchdog.scrubTail("\u001b[32mok\u001b[0m\n10%\r50%\r100%\nend\u0007")).toBe(
      "ok\n100%\nend",
    );
  });
});
