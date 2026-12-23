import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { withoutParentSpan } from "../serverActivation.ts";
import * as ThreadStopHooks from "./ThreadStopHooks.ts";

export const DEFAULT_WAIT_SECONDS = 5;
export const MIN_WAIT_SECONDS = 1;
export const MAX_WAIT_SECONDS = 15;
export const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;
/** Per stream, so a report's two tails stay within 8 KB together. */
const TAIL_BYTES = 4 * 1024;
export const MAX_RUNNING_PER_THREAD = 16;
const MAX_FINISHED_KEPT = 64;
const FORCE_KILL_AFTER = "2 seconds";
/** Output a child's grandchildren still hold open must not keep a finished task from reporting. */
const OUTPUT_DRAIN = "1 second";
const COMMAND_PREVIEW_CHARS = 300;

export const BACKGROUNDED_NEXT =
  "Watchdog is armed. Completion or failure wakes this thread automatically. Do not poll or sleep; continue other work or end your turn.";

export type WatchdogStatus = "running" | "completed" | "failed" | "timed_out" | "cancelled";

export interface WatchdogRunInput {
  readonly threadId: ThreadId;
  readonly command: string;
  /** Relative paths resolve against `baseCwd`. */
  readonly cwd: string | undefined;
  readonly baseCwd?: string | undefined;
  readonly label?: string | undefined;
  readonly waitSeconds?: number | undefined;
  readonly timeoutSeconds?: number | undefined;
}

export interface WatchdogOutcome {
  readonly taskId: string;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly command: string;
  readonly status: Exclude<WatchdogStatus, "running">;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly timeoutSeconds: number;
  readonly stdoutTail: string;
  readonly stderrTail: string;
}

export type WatchdogRunResult =
  | {
      readonly status: "completed" | "failed" | "timed_out" | "cancelled";
      readonly exitCode: number | null;
      readonly durationMs: number;
      readonly stdoutTail: string;
      readonly stderrTail: string;
    }
  | {
      readonly status: "backgrounded";
      readonly taskId: string;
      readonly label: string;
      readonly elapsedMs: number;
      readonly next: string;
    };

export interface WatchdogTaskView {
  readonly taskId: string;
  readonly label: string;
  readonly command: string;
  readonly cwd: string | null;
  readonly status: WatchdogStatus;
  readonly elapsedMs: number;
  readonly exitCode: number | null;
  readonly stdoutTail?: string;
  readonly stderrTail?: string;
}

export class WatchdogError extends Schema.TaggedError<WatchdogError>()("WatchdogError", {
  code: Schema.Literals(["invalid_request", "not_found", "limit", "spawn_failed"]),
  message: Schema.String,
}) {}

export class CommandWatchdog extends Context.Service<
  CommandWatchdog,
  {
    readonly run: (input: WatchdogRunInput) => Effect.Effect<WatchdogRunResult, WatchdogError>;
    /** Tasks the thread started, newest first; with `taskId`, that one task with its output. */
    readonly status: (input: {
      readonly threadId: ThreadId;
      readonly taskId?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<WatchdogTaskView>, WatchdogError>;
    readonly cancel: (input: {
      readonly threadId: ThreadId;
      readonly taskId: string;
    }) => Effect.Effect<WatchdogTaskView, WatchdogError>;
    /** Ends every command the thread has running, without waking it. Returns how many. */
    readonly cancelForThread: (threadId: ThreadId) => Effect.Effect<number>;
  }
>()("t3/watchdog/CommandWatchdog") {}

export const clamp = (value: number | undefined, fallback: number, min: number, max: number) =>
  value === undefined || !Number.isFinite(value)
    ? fallback
    : Math.min(max, Math.max(min, Math.round(value)));

const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
// Keeps tab and newline.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** Readable text of the last bytes: no terminal escapes, no carriage-return redraws. */
export const scrubTail = (text: string) =>
  text
    .replace(ANSI, "")
    .split("\n")
    .map((line) => {
      const redraw = line.lastIndexOf("\r", line.length - 2);
      return (redraw >= 0 ? line.slice(redraw + 1) : line).replace(/\r$/, "");
    })
    .join("\n")
    .replace(CONTROL, "");

/** Keeps the last `limit` bytes a stream wrote. */
class Tail {
  readonly limit: number;
  #chunks: Array<Uint8Array> = [];
  #bytes = 0;
  #dropped = false;
  constructor(limit: number) {
    this.limit = limit;
  }
  push(chunk: Uint8Array) {
    this.#chunks.push(chunk);
    this.#bytes += chunk.byteLength;
    while (this.#chunks.length > 1 && this.#bytes - this.#chunks[0]!.byteLength >= this.limit) {
      this.#bytes -= this.#chunks.shift()!.byteLength;
      this.#dropped = true;
    }
  }
  text() {
    const joined = Buffer.concat(this.#chunks);
    const start = Math.max(0, joined.byteLength - this.limit);
    // Skip UTF-8 continuation bytes so a cut never starts mid-character.
    let from = start;
    while (from > 0 && from < joined.byteLength && (joined[from]! & 0xc0) === 0x80) from++;
    const text = scrubTail(joined.subarray(from).toString("utf8"));
    return this.#dropped || start > 0 ? `…${text}` : text;
  }
}

interface Task {
  readonly taskId: string;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly command: string;
  readonly cwd: string | undefined;
  readonly startedAt: number;
  readonly timeoutSeconds: number;
  readonly stdout: Tail;
  readonly stderr: Tail;
  readonly done: Deferred.Deferred<WatchdogOutcome>;
  readonly scope: Scope.Closeable;
  status: WatchdogStatus;
  exitCode: number | null;
  endedAt: number | null;
  backgrounded: boolean;
  kill: Effect.Effect<void>;
}

const labelOf = (command: string, label: string | undefined) => {
  const named = label?.trim();
  if (named) return named.slice(0, 120);
  const firstLine = command.trim().split("\n")[0] ?? "";
  return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine || "command";
};

const preview = (command: string) =>
  command.length > COMMAND_PREVIEW_CHARS ? `${command.slice(0, COMMAND_PREVIEW_CHARS)}…` : command;

const seconds = (ms: number) => `${Math.max(0, Math.round(ms / 100) / 10)}s`;

/** What the woken agent reads. */
export const outcomeText = (outcome: WatchdogOutcome) => {
  const headline =
    outcome.status === "timed_out"
      ? `was stopped after its ${outcome.timeoutSeconds}s timeout`
      : `exited with code ${outcome.exitCode ?? "unknown"} after ${seconds(outcome.durationMs)}`;
  return [
    `Watchdog ${outcome.taskId} (${outcome.label}) ${headline}.`,
    `Command: ${preview(outcome.command)}`,
    ...(outcome.stdoutTail.trim() ? ["--- stdout (tail) ---", outcome.stdoutTail.trimEnd()] : []),
    ...(outcome.stderrTail.trim() ? ["--- stderr (tail) ---", outcome.stderrTail.trimEnd()] : []),
  ].join("\n");
};

export const outcomeSummary = (outcome: WatchdogOutcome) => {
  const label = outcome.label.length > 80 ? `${outcome.label.slice(0, 79)}…` : outcome.label;
  return outcome.status === "timed_out"
    ? `${label}: timed out after ${outcome.timeoutSeconds}s`
    : outcome.status === "completed"
      ? `${label}: finished in ${seconds(outcome.durationMs)}`
      : `${label}: failed with exit code ${outcome.exitCode ?? "unknown"}`;
};

export interface MakeOptions {
  /** Wakes the owning thread; only backgrounded tasks that end on their own reach it. */
  readonly notify: (outcome: WatchdogOutcome) => Effect.Effect<void>;
  readonly now?: () => number;
}

export const make = Effect.fn("CommandWatchdog.make")(function* (options: MakeOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const serviceScope = yield* Effect.scope;
  const now = options.now ?? Date.now;
  const random = yield* SecureRandom.SecureRandom;
  const tasks = new Map<string, Task>();
  // Slots held by starts still spawning, counted with running tasks so concurrent starts
  // cannot pass the limit.
  const reserved = new Map<ThreadId, number>();
  // Bumped by cancelForThread while starts are spawning, so those end too. Kept only while
  // the thread holds a slot.
  const stopEpochs = new Map<ThreadId, number>();

  const view = (task: Task, withOutput: boolean): WatchdogTaskView => ({
    taskId: task.taskId,
    label: task.label,
    command: preview(task.command),
    cwd: task.cwd ?? null,
    status: task.status,
    elapsedMs: (task.endedAt ?? now()) - task.startedAt,
    exitCode: task.exitCode,
    ...(withOutput ? { stdoutTail: task.stdout.text(), stderrTail: task.stderr.text() } : {}),
  });

  const outcomeOf = (task: Task): WatchdogOutcome => ({
    taskId: task.taskId,
    threadId: task.threadId,
    label: task.label,
    command: task.command,
    status: task.status === "running" ? "failed" : task.status,
    exitCode: task.exitCode,
    durationMs: (task.endedAt ?? now()) - task.startedAt,
    timeoutSeconds: task.timeoutSeconds,
    stdoutTail: task.stdout.text(),
    stderrTail: task.stderr.text(),
  });

  const prune = () => {
    const finished = [...tasks.values()].filter((task) => task.status !== "running");
    for (const task of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_KEPT))) {
      tasks.delete(task.taskId);
    }
  };

  const ownedTask = (threadId: ThreadId, taskId: string) => {
    const task = tasks.get(taskId);
    return task === undefined || task.threadId !== threadId
      ? Effect.fail(
          new WatchdogError({
            code: "not_found",
            message: `No watchdog task ${taskId} in this thread.`,
          }),
        )
      : Effect.succeed(task);
  };

  const markCancelled = (task: Task) => {
    if (task.status !== "running") return false;
    task.status = "cancelled";
    task.endedAt = now();
    return true;
  };

  const run = Effect.fn("CommandWatchdog.run")(function* (input: WatchdogRunInput) {
    const command = input.command.trim();
    if (command.length === 0) {
      return yield* new WatchdogError({ code: "invalid_request", message: "`command` is empty." });
    }
    // Checked and reserved in one synchronous step; the slot is released once the task is
    // registered or the start fails.
    const held = reserved.get(input.threadId) ?? 0;
    const running =
      held +
      [...tasks.values()].filter(
        (task) => task.threadId === input.threadId && task.status === "running",
      ).length;
    if (running >= MAX_RUNNING_PER_THREAD) {
      return yield* new WatchdogError({
        code: "limit",
        message: `This thread already has ${running} watchdog commands running. Cancel one or wait for its wake.`,
      });
    }
    reserved.set(input.threadId, held + 1);
    let holding = true;
    const release = () => {
      if (!holding) return;
      holding = false;
      const left = (reserved.get(input.threadId) ?? 1) - 1;
      if (left > 0) {
        reserved.set(input.threadId, left);
      } else {
        reserved.delete(input.threadId);
        stopEpochs.delete(input.threadId);
      }
    };
    const epoch = stopEpochs.get(input.threadId) ?? 0;
    return yield* start(input, command, epoch, release).pipe(Effect.ensuring(Effect.sync(release)));
  });

  const start = Effect.fnUntraced(function* (
    input: WatchdogRunInput,
    command: string,
    epoch: number,
    release: () => void,
  ) {
    const waitSeconds = clamp(
      input.waitSeconds,
      DEFAULT_WAIT_SECONDS,
      MIN_WAIT_SECONDS,
      MAX_WAIT_SECONDS,
    );
    const timeoutSeconds = clamp(
      input.timeoutSeconds,
      DEFAULT_TIMEOUT_SECONDS,
      1,
      MAX_TIMEOUT_SECONDS,
    );
    const cwd =
      input.cwd === undefined
        ? input.baseCwd
        : input.baseCwd === undefined
          ? input.cwd
          : path.resolve(input.baseCwd, input.cwd);
    const scope = yield* Scope.fork(serviceScope, "sequential");
    const child = yield* spawner
      .spawn(
        ChildProcess.make(command, [], {
          ...(cwd === undefined ? {} : { cwd }),
          // Off Windows the child leads its own process group by default, so a kill reaches
          // everything the command started.
          shell: true,
          stdin: "ignore",
          forceKillAfter: FORCE_KILL_AFTER,
        }),
      )
      .pipe(
        Scope.provide(scope),
        Effect.catchCause((cause) =>
          Scope.close(scope, Exit.void).pipe(
            Effect.andThen(
              Effect.fail(
                new WatchdogError({
                  code: "spawn_failed",
                  message: `Could not start the command: ${String(cause).slice(0, 500)}`,
                }),
              ),
            ),
          ),
        ),
      );

    const id = yield* random.uuidV4();
    const task: Task = {
      taskId: `watchdog:${id}`,
      threadId: input.threadId,
      label: labelOf(command, input.label),
      command,
      cwd,
      startedAt: now(),
      timeoutSeconds,
      stdout: new Tail(TAIL_BYTES),
      stderr: new Tail(TAIL_BYTES),
      done: yield* Deferred.make<WatchdogOutcome>(),
      scope,
      status: "running",
      exitCode: null,
      endedAt: null,
      backgrounded: false,
      kill: child
        .kill({ killSignal: "SIGTERM", forceKillAfter: FORCE_KILL_AFTER })
        .pipe(Effect.ignore),
    };
    tasks.set(task.taskId, task);
    // The thread was stopped while this command was starting.
    const stoppedMeanwhile = (stopEpochs.get(input.threadId) ?? 0) !== epoch && markCancelled(task);
    release();
    prune();

    const drain = (stream: typeof child.stdout, tail: Tail) =>
      Stream.runForEach(stream, (chunk) => Effect.sync(() => tail.push(chunk))).pipe(
        Effect.ignore,
        Effect.forkIn(scope),
      );
    const stdoutFiber = yield* drain(child.stdout, task.stdout);
    const stderrFiber = yield* drain(child.stderr, task.stderr);

    const settle = (status: Exclude<WatchdogStatus, "running">, exitCode: number | null) =>
      Effect.sync(() => {
        // A cancel already settled it, and its caller asked for no wake.
        if (task.status === "running") {
          task.status = status;
          task.exitCode = exitCode;
        }
        task.endedAt ??= now();
        const wake = task.backgrounded && task.status !== "cancelled";
        const outcome = outcomeOf(task);
        if (!wake) Deferred.doneUnsafe(task.done, Exit.succeed(outcome));
        return { wake, outcome };
      });

    const supervise = Effect.gen(function* () {
      const exited = yield* child.exitCode.pipe(
        Effect.exit,
        Effect.timeoutOption(Duration.seconds(timeoutSeconds)),
      );
      if (Option.isNone(exited)) {
        yield* task.kill;
      }
      yield* Fiber.joinAll([stdoutFiber, stderrFiber]).pipe(
        Effect.timeoutOption(OUTPUT_DRAIN),
        Effect.ignore,
      );
      const code = Option.match(exited, {
        onNone: () => null,
        onSome: (exit) => (Exit.isSuccess(exit) ? Number(exit.value) : null),
      });
      // Ends anything the command left running in its group before settling, so an
      // interrupt or deadline while leftovers die still decides the wake in one step.
      yield* Scope.close(scope, Exit.void);
      const { wake, outcome } = yield* settle(
        Option.isNone(exited) ? "timed_out" : code === 0 ? "completed" : "failed",
        code,
      );
      if (wake) {
        yield* options.notify(outcome);
        // After the wake, so whoever awaits the task also sees whether it woke the thread.
        yield* Deferred.succeed(task.done, outcome);
      }
    });
    yield* supervise.pipe(withoutParentSpan, Effect.forkIn(serviceScope));
    if (stoppedMeanwhile) yield* task.kill;

    const finished = yield* Deferred.await(task.done).pipe(
      Effect.timeoutOption(Duration.seconds(waitSeconds)),
      // A caller that stops waiting early still gets its wake.
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          task.backgrounded = true;
        }),
      ),
    );
    // Decided in one step with the supervisor's settle, so a task that ends at the deadline
    // either returns here or wakes the thread, never neither.
    const settledNow = yield* Effect.sync(() => {
      if (Option.isSome(finished) || task.endedAt !== null) return true;
      task.backgrounded = true;
      return false;
    });
    if (settledNow) {
      const outcome = Option.isSome(finished) ? finished.value : yield* Deferred.await(task.done);
      return {
        status: outcome.status,
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        stdoutTail: outcome.stdoutTail,
        stderrTail: outcome.stderrTail,
      } satisfies WatchdogRunResult;
    }
    return {
      status: "backgrounded",
      taskId: task.taskId,
      label: task.label,
      elapsedMs: now() - task.startedAt,
      next: BACKGROUNDED_NEXT,
    } satisfies WatchdogRunResult;
  });

  const status = Effect.fn("CommandWatchdog.status")(function* (input: {
    readonly threadId: ThreadId;
    readonly taskId?: string | undefined;
  }) {
    if (input.taskId !== undefined) {
      return [view(yield* ownedTask(input.threadId, input.taskId), true)];
    }
    return [...tasks.values()]
      .filter((task) => task.threadId === input.threadId)
      .toSorted((a, b) => b.startedAt - a.startedAt)
      .map((task) => view(task, false));
  });

  const cancel = Effect.fn("CommandWatchdog.cancel")(function* (input: {
    readonly threadId: ThreadId;
    readonly taskId: string;
  }) {
    const task = yield* ownedTask(input.threadId, input.taskId);
    const stopping = yield* Effect.sync(() => markCancelled(task));
    if (stopping) {
      yield* task.kill;
    }
    if (stopping || task.status === "cancelled") {
      yield* Deferred.await(task.done).pipe(Effect.timeoutOption("5 seconds"));
    }
    return view(task, true);
  });

  // Marks first, in one step, so none of them wakes the thread; the kills finish in the background.
  const cancelForThread = Effect.fn("CommandWatchdog.cancelForThread")(function* (
    threadId: ThreadId,
  ) {
    const stopping = yield* Effect.sync(() => {
      if (reserved.has(threadId)) stopEpochs.set(threadId, (stopEpochs.get(threadId) ?? 0) + 1);
      return [...tasks.values()].filter(
        (task) => task.threadId === threadId && markCancelled(task),
      );
    });
    if (stopping.length > 0) {
      yield* Effect.forEach(stopping, (task) => task.kill, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(withoutParentSpan, Effect.forkIn(serviceScope));
    }
    return stopping.length;
  });

  return CommandWatchdog.of({ run, status, cancel, cancelForThread });
});

/** Wakes the owning thread the way other server notices do: queued, or steered into a goal. */
const notifyThread = (threads: ThreadManagement.ThreadManagementService["Service"]) =>
  Effect.fn("CommandWatchdog.notifyThread")(function* (outcome: WatchdogOutcome) {
    const id = outcome.taskId.slice("watchdog:".length);
    const text = outcomeText(outcome);
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:watchdog:${id}`),
        messageId: MessageId.make(`message:watchdog:${id}`),
        threadId: outcome.threadId,
        text,
        notification: {
          source: { kind: "command" },
          outcome: outcome.status === "completed" ? "completed" : "failed",
          summary: outcomeSummary(outcome),
          detail: text,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("watchdog.wake-failed", {
            taskId: outcome.taskId,
            threadId: outcome.threadId,
            cause,
          }),
        ),
      );
  });

export const layer = Layer.effect(
  CommandWatchdog,
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const watchdog = yield* make({ notify: notifyThread(threads) });
    const stopHooks = yield* ThreadStopHooks.ThreadStopHooks;
    yield* stopHooks.register((threadId) => Effect.asVoid(watchdog.cancelForThread(threadId)));
    return watchdog;
  }),
  // Layers memoize by reference, so this is the instance the orchestrator signals.
).pipe(Layer.provide(ThreadStopHooks.layer));
