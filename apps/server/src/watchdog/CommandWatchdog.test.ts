// oxlint-disable effecttsgo/node-builtin-import -- Tests gate commands through a FIFO and inspect their processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as CommandWatchdog from "./CommandWatchdog.ts";
import * as ThreadStopHooks from "./ThreadStopHooks.ts";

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
const makeGate = (dir: string, name = "gate") => {
  const path = NodePath.join(dir, name);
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

  it.live(
    "dispatches coalescable command notifications for a burst of finishing commands on a busy thread",
    () =>
      Effect.gen(function* () {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-watchdog-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
        const layer = Layer.mergeAll(CommandWatchdog.layer, ThreadStopHooks.layer).pipe(
          Layer.provide(
            Layer.succeed(ThreadManagement.ThreadManagementService, {
              dispatch: (command: OrchestrationV2ServerCommand) =>
                Queue.offer(dispatched, command).pipe(
                  Effect.as({ sequence: 0, storedEvents: [], replayed: false }),
                ),
            } as unknown as ThreadManagement.ThreadManagementService["Service"]),
          ),
        );

        const specs = [
          { label: "burst-ok-1", exitCode: 0, gate: makeGate(dir, "gate-0") },
          { label: "burst-fail-2", exitCode: 4, gate: makeGate(dir, "gate-1") },
          { label: "burst-ok-3", exitCode: 0, gate: makeGate(dir, "gate-2") },
        ] as const;

        yield* Effect.gen(function* () {
          const watchdog = yield* CommandWatchdog.CommandWatchdog;
          const started = yield* Effect.forEach(
            specs,
            (spec) =>
              watchdog.run({
                threadId,
                command: `cat "${spec.gate.path}" > /dev/null; printf '${spec.label}\\n'; exit ${spec.exitCode}`,
                cwd: dir,
                label: spec.label,
                waitSeconds: 1,
              }),
            { concurrency: "unbounded" },
          );
          const taskIds = started.map((result) => {
            expect(result.status).toBe("backgrounded");
            if (result.status !== "backgrounded") {
              throw new Error(`expected backgrounded: ${result.status}`);
            }
            return result.taskId;
          });
          expect(new Set(taskIds).size).toBe(specs.length);

          yield* Effect.forEach(specs, (spec) => spec.gate.open, {
            concurrency: "unbounded",
            discard: true,
          });

          const commands = yield* Effect.forEach(specs, () => Queue.take(dispatched));
          const commandIds = new Set<string>();
          const messageIds = new Set<string>();
          const summaries: Array<string> = [];
          for (const command of commands) {
            expect(command.type).toBe("message.dispatch");
            if (command.type !== "message.dispatch") continue;
            expect(command.threadId).toBe(threadId);
            expect(command.commandId).toMatch(/^server:watchdog:/);
            expect(command.messageId).toMatch(/^message:watchdog:/);
            expect(command.dispatchMode).toEqual({ type: "queue_after_active" });
            expect(command.createdBy).toBe("agent");
            expect(command.creationSource).toBe("server");
            expect(command.notification?.source).toEqual({ kind: "command" });
            expect(command.notification?.detail).toBe(command.text);
            commandIds.add(command.commandId);
            messageIds.add(command.messageId);
            summaries.push(command.notification?.summary ?? "");
          }
          expect(commandIds.size).toBe(specs.length);
          expect(messageIds.size).toBe(specs.length);
          expect(summaries.some((summary) => summary.startsWith("burst-ok-1: finished"))).toBe(
            true,
          );
          expect(
            summaries.some((summary) => summary === "burst-fail-2: failed with exit code 4"),
          ).toBe(true);
          expect(summaries.some((summary) => summary.startsWith("burst-ok-3: finished"))).toBe(
            true,
          );
          const outcomes = commands.map((command) =>
            command.type === "message.dispatch" ? command.notification?.outcome : undefined,
          );
          expect(outcomes.toSorted()).toEqual(["completed", "completed", "failed"]);
        }).pipe(Effect.provide(layer));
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

  it.live(
    "cancelling a timed-out command during its kill window stops the process without waking",
    () =>
      Effect.gen(function* () {
        const { watchdog, wakes, dir } = yield* setup;
        const pidFile = NodePath.join(dir, "trap.pid");
        const holdGate = makeGate(dir, "hold");
        const termGate = makeGate(dir, "got-term");
        const result = yield* watchdog.run({
          threadId,
          command: `trap 'printf term > "${termGate.path}"' TERM; echo $$ > "${pidFile}"; while true; do cat "${holdGate.path}" > /dev/null; done`,
          cwd: dir,
          waitSeconds: 1,
          timeoutSeconds: 2,
        });
        expect(result.status).toBe("backgrounded");
        if (result.status !== "backgrounded") return;

        // Unblocks the instant timeoutSeconds fires SIGTERM and enters the 2s forceKillAfter window.
        yield* Effect.promise(() => NodeFS.promises.readFile(termGate.path, "utf8"));
        const pid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());

        const cancelledCount = yield* watchdog.cancelForThread(threadId);
        const view = yield* watchdog.cancel({ threadId, taskId: result.taskId });
        expect({
          cancelledCount,
          status: view.status,
          processExitedAtCancel: /^(Z.*)?$/.test(processState(pid)),
          wakeCount: yield* Queue.size(wakes),
        }).toEqual({
          cancelledCount: 1,
          status: "cancelled",
          processExitedAtCancel: true,
          wakeCount: 0,
        });
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "interrupting run while leftover grandchildren are being killed still wakes the thread once",
    () =>
      Effect.gen(function* () {
        const { watchdog, wakes, dir } = yield* setup;
        const holdGate = makeGate(dir, "hold");
        const termGate = makeGate(dir, "got-term");
        const runFiber = yield* Effect.forkChild(
          watchdog.run({
            threadId,
            command: `(trap 'printf term > "${termGate.path}"; cat "${holdGate.path}" > /dev/null' TERM; cat "${holdGate.path}" > /dev/null) & exit 0`,
            cwd: dir,
            waitSeconds: 5,
            timeoutSeconds: 10,
          }),
        );

        // Unblocks once the shell exited, output drained, and Scope.close sent SIGTERM to leftovers.
        yield* Effect.promise(() => NodeFS.promises.readFile(termGate.path, "utf8"));
        yield* Fiber.interrupt(runFiber);

        const wake = yield* Queue.take(wakes).pipe(Effect.timeoutOption("4 seconds"));
        expect(Option.isSome(wake)).toBe(true);
        if (Option.isSome(wake)) {
          expect(wake.value).toMatchObject({ threadId, status: "completed", exitCode: 0 });
        }
        expect(yield* Queue.size(wakes)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("concurrent starts never pass the per-thread limit", () =>
    Effect.gen(function* () {
      const { watchdog, dir } = yield* setup;
      const gate = makeGate(dir);
      const starts = CommandWatchdog.MAX_RUNNING_PER_THREAD + 4;
      // Every start checks the limit before any spawn finishes.
      const results = yield* Effect.forEach(
        Array.from({ length: starts }, (_, index) => index),
        (index) =>
          watchdog
            .run({
              threadId,
              command: `cat "${gate.path}"`,
              cwd: dir,
              label: `job ${index}`,
              waitSeconds: 1,
            })
            .pipe(Effect.result),
        { concurrency: "unbounded" },
      );
      const started = results.filter((result) => result._tag === "Success");
      const refused = results.filter(
        (result) => result._tag === "Failure" && result.failure.code === "limit",
      );
      expect(started).toHaveLength(CommandWatchdog.MAX_RUNNING_PER_THREAD);
      expect(refused).toHaveLength(starts - CommandWatchdog.MAX_RUNNING_PER_THREAD);
      const running = (yield* watchdog.status({ threadId })).filter(
        (task) => task.status === "running",
      );
      expect(running).toHaveLength(CommandWatchdog.MAX_RUNNING_PER_THREAD);

      expect(yield* watchdog.cancelForThread(threadId)).toBe(
        CommandWatchdog.MAX_RUNNING_PER_THREAD,
      );
      // Slots free up once they end.
      const next = yield* watchdog.run({ threadId, command: "true", cwd: dir });
      expect(next).toMatchObject({ status: "completed" });
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("cancelForThread ends only that thread's commands, without waking it", () =>
    Effect.gen(function* () {
      const { watchdog, wakes, dir } = yield* setup;
      const gate = makeGate(dir);
      const mine = yield* watchdog.run({
        threadId,
        command: `cat "${gate.path}"`,
        cwd: dir,
        waitSeconds: 1,
      });
      const theirs = yield* watchdog.run({
        threadId: otherThreadId,
        command: `cat "${gate.path}"`,
        cwd: dir,
        waitSeconds: 1,
      });
      if (mine.status !== "backgrounded" || theirs.status !== "backgrounded") {
        throw new Error("expected both commands backgrounded");
      }

      expect(yield* watchdog.cancelForThread(threadId)).toBe(1);
      const [stopped] = yield* watchdog.status({ threadId, taskId: mine.taskId });
      expect(stopped?.status).toBe("cancelled");
      const [other] = yield* watchdog.status({ threadId: otherThreadId, taskId: theirs.taskId });
      expect(other?.status).toBe("running");
      expect(yield* Queue.size(wakes)).toBe(0);
      expect(yield* watchdog.cancelForThread(threadId)).toBe(0);
      yield* watchdog.cancelForThread(otherThreadId);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("a thread stop signalled through ThreadStopHooks cancels its commands", () =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-watchdog-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const gate = makeGate(dir);
      const dispatched: Array<unknown> = [];
      // The orchestrator and the watchdog name the same layer, so they share one instance.
      const layer = Layer.mergeAll(CommandWatchdog.layer, ThreadStopHooks.layer).pipe(
        Layer.provide(
          Layer.succeed(ThreadManagement.ThreadManagementService, {
            dispatch: (command: unknown) => {
              dispatched.push(command);
              return Effect.die("no wake expected");
            },
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        ),
      );
      yield* Effect.gen(function* () {
        const watchdog = yield* CommandWatchdog.CommandWatchdog;
        const hooks = yield* ThreadStopHooks.ThreadStopHooks;
        const result = yield* watchdog.run({
          threadId,
          command: `cat "${gate.path}"`,
          cwd: dir,
          waitSeconds: 1,
        });
        if (result.status !== "backgrounded") throw new Error("expected backgrounded");
        yield* hooks.stopped(threadId);
        const [task] = yield* watchdog.status({ threadId, taskId: result.taskId });
        expect(task?.status).toBe("cancelled");
      }).pipe(Effect.provide(layer));
      expect(dispatched).toEqual([]);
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
