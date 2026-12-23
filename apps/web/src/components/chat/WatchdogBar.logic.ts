import type { ThreadStructure, ThreadStructureTurnItem } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import * as Predicate from "effect/Predicate";

export interface ActiveWatchdog {
  readonly taskId: string;
  readonly label: string;
  readonly startedAtMs: number;
}

export interface DeriveActiveWatchdogsOptions {
  /** Timestamp of the thread's latest accepted `thread.stop`; commands started at or before it were cancelled. */
  readonly lastStoppedAt?: DateTime.Utc | null | undefined;
  /** A departing handoff cancels background commands on this environment. */
  readonly departing?: boolean | undefined;
}

const DEFAULT_TIMEOUT_SECONDS = 600;
// A server restart ends its commands without a wake, so a row past its timeout is stale.
const STALE_GRACE_MS = 60_000;

// Bare, or after an MCP server prefix such as `mcp__t3-code__`.
const WATCHDOG_RUN = /(?:^|[_/.:-])watchdog_run$/;
const WATCHDOG_CANCEL = /(?:^|[_/.:-])watchdog_cancel$/;

const taskIdOf = (output: unknown) => {
  if (!Predicate.isObject(output)) return undefined;
  const taskId = Reflect.get(output, "taskId");
  return typeof taskId === "string" && taskId.startsWith("watchdog:") ? taskId : undefined;
};

const field = (input: unknown, key: string) =>
  Predicate.isObject(input) ? Reflect.get(input, key) : undefined;

const labelOf = (input: unknown) => {
  const label = field(input, "label");
  if (typeof label === "string" && label.trim()) return label.trim();
  const command = field(input, "command");
  const firstLine = typeof command === "string" ? (command.trim().split("\n")[0] ?? "") : "";
  return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine;
};

// The server names a wake's message after its task, so a queued wake shows the command ended.
const WAKE_MESSAGE = /^message:(watchdog:\S+)$/;

export interface ListedWatchdog extends ActiveWatchdog {
  /** After this a row is stale: its timeout plus grace has passed without a wake. */
  readonly expiresAtMs: number;
}

/**
 * Watchdog commands this thread backgrounded that have not woken it yet, before any timeout
 * check. A wake's notice starts with the task id, a wake still queued behind the active turn
 * is a run whose message is named after it, and a cancel's result names it.
 */
export function listWatchdogs(
  turnItems: ReadonlyArray<ThreadStructureTurnItem>,
  runs: ReadonlyArray<{ readonly userMessageId: string }> = [],
  options?: DeriveActiveWatchdogsOptions,
): ReadonlyArray<ListedWatchdog> {
  if (options?.departing === true) return [];
  const stoppedAtMs =
    options?.lastStoppedAt != null ? DateTime.toEpochMillis(options.lastStoppedAt) : null;
  const started = new Map<string, ListedWatchdog>();
  const ended = new Set<string>();
  const notices: Array<string> = [];
  for (const item of turnItems) {
    if (item.type === "notification") {
      if (item.source.kind === "command" && item.detail?.startsWith("Watchdog watchdog:")) {
        notices.push(item.detail);
      }
      continue;
    }
    if (item.type !== "dynamic_tool" || item.status !== "completed") continue;
    const taskId = taskIdOf(item.output);
    if (taskId === undefined) continue;
    if (WATCHDOG_CANCEL.test(item.toolName ?? "")) {
      ended.add(taskId);
      continue;
    }
    if (!WATCHDOG_RUN.test(item.toolName ?? "")) continue;
    const at = item.startedAt ?? item.completedAt;
    if (at === null) continue;
    const startedAtMs = DateTime.toEpochMillis(at);
    const timeout = field(item.input, "timeoutSeconds");
    const timeoutSeconds =
      typeof timeout === "number" && timeout > 0 ? timeout : DEFAULT_TIMEOUT_SECONDS;
    started.set(taskId, {
      taskId,
      label: labelOf(item.input) || taskId,
      startedAtMs,
      expiresAtMs: startedAtMs + timeoutSeconds * 1000 + STALE_GRACE_MS,
    });
  }
  for (const run of runs) {
    const taskId = WAKE_MESSAGE.exec(run.userMessageId)?.[1];
    if (taskId !== undefined) ended.add(taskId);
  }
  for (const notice of notices) {
    const taskId = /^Watchdog (watchdog:\S+) /.exec(notice)?.[1];
    if (taskId !== undefined) ended.add(taskId);
  }
  return [...started.values()].filter(
    (task) => !ended.has(task.taskId) && (stoppedAtMs === null || task.startedAtMs > stoppedAtMs),
  );
}

/** The thread's listed watchdogs, for a caller that must not render on every tool call. */
export const selectListedWatchdogs = (structure: ThreadStructure | null) =>
  structure === null
    ? []
    : listWatchdogs(structure.turnItems, structure.runs, {
        lastStoppedAt: structure.thread.lastStoppedAt,
        departing: structure.thread.handoff?.state === "departing",
      });

/** Listed watchdogs still inside their timeout at `nowMs`. */
export function activeWatchdogsAt(
  listed: ReadonlyArray<ListedWatchdog>,
  nowMs: number,
): ReadonlyArray<ActiveWatchdog> {
  return listed
    .filter((task) => task.expiresAtMs > nowMs)
    .map(({ taskId, label, startedAtMs }) => ({ taskId, label, startedAtMs }));
}

export function deriveActiveWatchdogs(
  turnItems: ReadonlyArray<ThreadStructureTurnItem>,
  nowMs: number,
  runs: ReadonlyArray<{ readonly userMessageId: string }> = [],
  options?: DeriveActiveWatchdogsOptions,
): ReadonlyArray<ActiveWatchdog> {
  return activeWatchdogsAt(listWatchdogs(turnItems, runs, options), nowMs);
}
