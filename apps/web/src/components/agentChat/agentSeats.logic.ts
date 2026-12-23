import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { deriveLogicalProjectKeyFromSettings } from "@t3tools/client-runtime/state/project-grouping";
import { delegateRoleTag, ownThreadTag } from "@t3tools/contracts/agentChat";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpTaskRole } from "@t3tools/contracts/orchestratorMcp";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import {
  agentKey,
  agentStatusOf,
  agentSubtree,
  agentThreadInput,
  type AgentStatus,
  type AgentThreadInput,
  buildAgentForest,
  isActiveStatus,
} from "../agentsMap/agentsMap.logic";
import type { SeatModel } from "./agentSeatModels";

export type SeatKind = "front-door" | "runner" | "gate" | "orchestrator" | "worker" | "helper";

export interface SeatJob {
  readonly key: string;
  readonly label: string;
}

/** A thread as the seat map reads it. `waiting` means on the owner; `done` shows as idle. */
export interface SeatThread extends AgentThreadInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly modelSlug: string;
  readonly effort: string | null;
  /** The role its delegator gave it, when the server recorded one. */
  readonly role: OrchestratorMcpTaskRole | null;
  readonly frontDoor: boolean;
  readonly settled: boolean;
  readonly job: SeatJob;
}

export interface WorkerSeat {
  readonly thread: SeatThread;
  readonly helpers: ReadonlyArray<SeatThread>;
}

export interface JobSeats {
  readonly job: SeatJob;
  readonly lead: SeatThread;
  readonly workers: ReadonlyArray<WorkerSeat>;
}

export interface SeatMap {
  readonly frontDoor: SeatThread | null;
  readonly runners: ReadonlyArray<SeatThread>;
  readonly gate: ReadonlyArray<SeatThread>;
  readonly jobs: ReadonlyArray<JobSeats>;
}

export const seatKey = (thread: Pick<SeatThread, "environmentId" | "threadId">) =>
  agentKey(thread.environmentId, thread.threadId);

const HOUR_MS = 60 * 60 * 1000;
/** How long an idle thread keeps its seat; a child has handed its work back sooner. */
const ROOT_WINDOW_MS = 24 * HOUR_MS;
const CHILD_WINDOW_MS = HOUR_MS;

/** The tag that marks a thread as the front door. */
export const frontDoorTag = (threadId: ThreadId): string => ownThreadTag("front-door", threadId);

type TaggedShell = Pick<EnvironmentThreadShell, "id" | "source">;

export const isFrontDoor = (shell: TaggedShell): boolean =>
  shell.source.tags?.includes(frontDoorTag(shell.id)) === true;

/** The thread at the front door; of several marked ones, the one used last. */
export const frontDoorOf = (threads: ReadonlyArray<SeatThread>): SeatThread | null =>
  threads
    .filter((thread) => thread.frontDoor)
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0] ?? null;

let moveFrontDoorTail: Promise<void> = Promise.resolve();
let moveFrontDoorInFlight = 0;
let moveFrontDoorLastMarked: unknown = null;
let hasMoveFrontDoorLastMarked = false;

/**
 * Unmarks every marked thread, then marks `next`, so two are never marked at once. Concurrent
 * calls are serialized so simultaneous moves from one snapshot cannot leave two front doors.
 * `mark` gives its failure, or null; the first one ends the move and is returned.
 */
export function moveFrontDoor<Thread, Failure>(
  marked: ReadonlyArray<Thread>,
  next: Thread | null,
  mark: (thread: Thread, tagged: boolean) => Promise<Failure | null>,
): Promise<Failure | null> {
  moveFrontDoorInFlight += 1;
  const run = async (): Promise<Failure | null> => {
    try {
      const toUnmark: Thread[] = [...marked];
      if (hasMoveFrontDoorLastMarked && !toUnmark.includes(moveFrontDoorLastMarked as Thread)) {
        toUnmark.push(moveFrontDoorLastMarked as Thread);
      }
      const failures = await Promise.all(toUnmark.map((thread) => mark(thread, false)));
      const failed = failures.find((failure) => failure !== null) ?? null;
      if (failed !== null) return failed;
      hasMoveFrontDoorLastMarked = false;
      moveFrontDoorLastMarked = null;
      if (next === null) return null;
      const markedNext = await mark(next, true);
      if (markedNext === null) {
        moveFrontDoorLastMarked = next;
        hasMoveFrontDoorLastMarked = true;
      }
      return markedNext;
    } finally {
      moveFrontDoorInFlight -= 1;
      if (moveFrontDoorInFlight === 0) {
        hasMoveFrontDoorLastMarked = false;
        moveFrontDoorLastMarked = null;
      }
    }
  };
  const result = moveFrontDoorTail.then(run, run);
  moveFrontDoorTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** One repository open on two machines is one job; two folders that share a name are two. */
export const projectJob = (
  project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch" | "title"
  >,
): SeatJob => ({
  key: `project:${deriveLogicalProjectKeyFromSettings(project, { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} })}`,
  label: project.title,
});

const delegateRole = (shell: TaggedShell): OrchestratorMcpTaskRole | null =>
  OrchestratorMcpTaskRole.literals.find((role) =>
    shell.source.tags?.includes(delegateRoleTag(role, shell.id)),
  ) ?? null;

function seatStatus(shell: EnvironmentThreadShell): AgentStatus {
  if (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    (shell.pendingSubagentRequest ?? null) !== null ||
    backgroundWorkNeedsUserAction(shell.pendingBackgroundTasks)
  ) {
    return "waiting";
  }
  // Waiting on its own agents or commands is still work to the owner.
  const status = agentStatusOf(shell);
  return status === "waiting" ? "running" : status;
}

export function seatThread(
  shell: EnvironmentThreadShell,
  view: { readonly model: string; readonly effort: string | null; readonly job: SeatJob },
): SeatThread | null {
  const input = agentThreadInput(shell, view.model);
  if (input === null) return null;
  return {
    ...input,
    environmentId: shell.environmentId,
    threadId: shell.id,
    status: seatStatus(shell),
    modelSlug: shell.modelSelection.model,
    effort: view.effort,
    role: delegateRole(shell),
    frontDoor: isFrontDoor(shell),
    settled: shell.settledOverride === "settled",
    job: view.job,
  };
}

/** Variant suffixes such as `[1m]` and provider prefixes such as `openai/` name the same model. */
const baseModel = (slug: string) =>
  slug.trim().toLowerCase().replace(/^.*\//u, "").replace(/\[.*$/u, "");

export const isFallbackModel = (modelSlug: string, expected: SeatModel | null): boolean =>
  expected !== null && baseModel(modelSlug) !== baseModel(expected.model);

const REVIEW_TITLE =
  /\b(?:re-?view(?:er|s)?|audit(?:or|s)?|judge|verif(?:y|ier|ication)|re-?check)\b/iu;

/** A delegate whose job is to judge another thread's work: by its role, else by its title. */
function isReview(thread: SeatThread): boolean {
  if (thread.role !== null) return thread.role === "review" || thread.role === "test";
  const delegated = thread.parentThreadId !== null || thread.delegatedFrom !== null;
  return delegated && REVIEW_TITLE.test(thread.title);
}

const byCreated = (left: SeatThread, right: SeatThread) =>
  left.createdAt.localeCompare(right.createdAt) || left.threadId.localeCompare(right.threadId);

/**
 * Gives every live thread one seat. Top down: the marked front door, the gate, runners, one
 * orchestrator per thread with children, its workers, then helpers for all below them.
 */
export function assignSeats(threads: ReadonlyArray<SeatThread>, nowMs: number): SeatMap {
  const byKey = new Map(threads.map((thread) => [seatKey(thread), thread]));
  const frontDoor = frontDoorOf(threads);
  const doorKey = frontDoor === null ? null : seatKey(frontDoor);
  // The front door answers only to the owner, so one marked below another thread is cut loose.
  const forest = buildAgentForest(
    threads.map((thread) =>
      thread === frontDoor ? { ...thread, parentThreadId: null, delegatedFrom: null } : thread,
    ),
  );
  // A parent that is archived, deleted or on an unreachable machine counts as gone.
  const parentOf = (key: string) => {
    const parent = forest.nodes.get(key)?.parentKey ?? null;
    return parent !== null && byKey.has(parent) ? parent : null;
  };

  // Live threads, and the chain of command above them.
  const shown = new Set<string>();
  for (const [key, thread] of byKey) {
    const isRoot = parentOf(key) === null;
    const age = nowMs - Date.parse(thread.updatedAt);
    const live =
      key === doorKey ||
      isActiveStatus(thread.status) ||
      // A child settles by itself the moment it ends, so only a root's settling means put away.
      (isRoot ? !thread.settled && age <= ROOT_WINDOW_MS : age <= CHILD_WINDOW_MS);
    if (!live) continue;
    for (let at: string | null = key; at !== null && !shown.has(at); at = parentOf(at)) {
      shown.add(at);
    }
  }

  const seated = new Set<string>(doorKey === null ? [] : [doorKey]);
  const free = (key: string) => shown.has(key) && !seated.has(key);
  const descendants = (key: string) =>
    agentSubtree(forest, key)
      .map((node) => node.key)
      .filter((each) => each !== key && free(each));
  const children = (key: string) => (forest.nodes.get(key)?.childKeys ?? []).filter(free);
  const threadsOf = (keys: ReadonlyArray<string>) => keys.flatMap((key) => byKey.get(key) ?? []);

  const gate: Array<SeatThread> = [];
  for (const thread of threads.toSorted(byCreated)) {
    const key = seatKey(thread);
    if (!free(key) || !isReview(thread)) continue;
    const keys = [key, ...descendants(key)];
    gate.push(...threadsOf(keys));
    for (const each of keys) seated.add(each);
  }

  const runners =
    doorKey === null
      ? []
      : threadsOf(children(doorKey)).filter(
          (thread) =>
            (thread.role === null || thread.role === "research") &&
            children(seatKey(thread)).length === 0,
        );
  for (const runner of runners) seated.add(seatKey(runner));

  const jobs = new Map<string, Array<SeatThread>>();
  for (const key of shown) {
    const parent = parentOf(key);
    // What the front door started, beyond its runners, leads a job of its own.
    if (!free(key) || (parent !== null && parent !== doorKey)) continue;
    const thread = byKey.get(key)!;
    jobs.set(thread.job.key, [...(jobs.get(thread.job.key) ?? []), thread]);
  }

  const toWorker = (thread: SeatThread): WorkerSeat => ({
    thread,
    helpers: threadsOf(descendants(seatKey(thread))),
  });
  const seats: Array<JobSeats> = [];
  for (const roots of jobs.values()) {
    const leads = roots.filter((root) => children(seatKey(root)).length > 0).toSorted(byCreated);
    const lone = roots
      .filter((root) => !leads.includes(root))
      .toSorted(
        (left, right) =>
          Number(isActiveStatus(right.status)) - Number(isActiveStatus(left.status)) ||
          right.updatedAt.localeCompare(left.updatedAt),
      );
    if (leads.length === 0) leads.push(lone.shift()!);
    leads.forEach((lead, index) => {
      seats.push({
        job: lead.job,
        lead,
        workers: [
          ...threadsOf(children(seatKey(lead))),
          ...(index === 0 ? lone.toSorted(byCreated) : []),
        ].map(toWorker),
      });
    });
  }
  // By name, not by activity, so a job keeps its place on the map.
  seats.sort(
    (left, right) =>
      left.job.label.localeCompare(right.job.label) || byCreated(left.lead, right.lead),
  );
  return { frontDoor, runners, gate, jobs: seats };
}
