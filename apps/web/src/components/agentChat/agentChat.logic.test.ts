import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { BoardEntry, BoardHostTelemetry } from "@t3tools/contracts/agentChat";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { frontDoorTag } from "./agentSeats.logic";
import {
  abortableDelay,
  type AgentChatEnvironmentInfo,
  type AgentChatProjectionInput,
  applyBoardStreamEvent,
  boardReplyRef,
  boardStreamHasGap,
  buildAgentChatSnapshot,
  canonicalReplyTarget,
  type DeliveryBatch,
  deliverToTargets,
  deliveryCommandId,
  EMPTY_BOARD_FEED,
  filterRoomMessages,
  formatHostPressure,
  inferChildTier,
  inferScaleMode,
  inferSwarmPhase,
  inferThreadTier,
  markRoutineHeartbeats,
  mergeBoardFeeds,
  normalizeSlug,
  resolveAgentChatSendRoute,
  resolveMentionHandles,
  selectAgentChatBadges,
} from "./agentChat.logic";

const NOW = Date.parse("2026-03-01T12:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;

const LOCAL = EnvironmentId.make("env-local");
const REMOTE = EnvironmentId.make("env-remote");
const ENVIRONMENTS: ReadonlyArray<AgentChatEnvironmentInfo> = [
  { environmentId: LOCAL, label: "workstation", isLocal: true },
  { environmentId: REMOTE, label: "build-box", isLocal: false },
];

function project(
  environmentId: EnvironmentId,
  id: string,
  workspaceRoot: string,
  title = workspaceRoot.split("/").at(-1)!,
): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: iso(60 * MIN),
    updatedAt: iso(60 * MIN),
  };
}

const APP_LOCAL = project(LOCAL, "p-app", "/work/sample-app");
const APP_REMOTE = project(REMOTE, "p-app-remote", "/srv/checkouts/sample-app");
const LIB_LOCAL = project(LOCAL, "p-lib", "/work/widget-lib");

function thread(
  id: string,
  overrides: Partial<EnvironmentThreadShell> & { readonly model?: string } = {},
): EnvironmentThreadShell {
  const { model, ...rest } = overrides;
  const base = makeThreadFixture({
    id: ThreadId.make(id),
    environmentId: rest.environmentId ?? LOCAL,
    projectId: rest.projectId ?? APP_LOCAL.id,
    title: rest.title ?? id,
    ...(model ? { modelSelection: { instanceId: "claudeAgent" as never, model } } : {}),
  });
  return { ...base, updatedAt: iso(MIN), ...rest };
}

function running(shell: EnvironmentThreadShell, startedMsAgo = 5 * MIN): EnvironmentThreadShell {
  return {
    ...shell,
    runtime: {
      status: "running",
      activeRunId: RunId.make(`${shell.id}-run`),
      activityStartedAt: iso(startedMsAgo),
      providerInstanceId: shell.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: shell.updatedAt,
    },
  };
}

function child(
  id: string,
  parent: EnvironmentThreadShell,
  overrides: Partial<EnvironmentThreadShell> & { readonly model?: string } = {},
): EnvironmentThreadShell {
  return thread(id, {
    environmentId: parent.environmentId,
    projectId: parent.projectId,
    lineage: {
      rootThreadId: parent.lineage.rootThreadId,
      parentThreadId: parent.id,
      relationshipToParent: "subagent",
    },
    ...overrides,
  });
}

let entrySeq = 0;
function entry(overrides: Partial<BoardEntry> & Pick<BoardEntry, "from" | "kind">): BoardEntry {
  entrySeq += 1;
  return {
    id: `e-${entrySeq}`,
    ts: iso(2 * MIN),
    host: "workstation",
    mission: "sample-app",
    msg: `${overrides.kind} message`,
    ...overrides,
  };
}

function snapshot(input: Partial<AgentChatProjectionInput>) {
  return buildAgentChatSnapshot({
    shells: [],
    projects: [APP_LOCAL, APP_REMOTE, LIB_LOCAL],
    environments: ENVIRONMENTS,
    boardEntries: [],
    boardHandoffs: [],
    telemetryByHost: [],
    nowMs: NOW,
    ...input,
  });
}

const roomIds = (snap: ReturnType<typeof snapshot>) => snap.rooms.map((room) => room.id);
const memberOf = (snap: ReturnType<typeof snapshot>, environmentId: EnvironmentId, id: string) =>
  snap.members.get(`thread:${environmentId}:${id}`)!;

describe("room auto-discovery", () => {
  it("keeps the active run and branch on the right machine even when thread ids match", () => {
    const local = running(thread("review", { branch: "main" }));
    const remote = running(
      thread("review", {
        environmentId: REMOTE,
        projectId: APP_REMOTE.id,
        branch: "release",
        worktreePath: "/work/release",
      }),
    );
    const snap = snapshot({
      shells: [
        local,
        { ...remote, runtime: { ...remote.runtime!, activeRunId: RunId.make("remote-run") } },
      ],
    });
    expect(memberOf(snap, REMOTE, "review")).toMatchObject({
      activeRunId: "remote-run",
      branch: "release",
      worktreePath: "/work/release",
      projectId: APP_REMOTE.id,
    });
    expect(memberOf(snap, LOCAL, "review")).toMatchObject({
      activeRunId: "review-run",
      branch: "main",
      projectId: APP_LOCAL.id,
    });
    expect(memberOf(snapshot({ shells: [thread("idle")] }), LOCAL, "idle").activeRunId).toBeNull();
  });

  it("projects a solo thread into live, its project room and a DM with no board entries", () => {
    const solo = thread("solo", {
      source: {
        ...thread("solo").source,
        latestVisibleMessage: {
          id: MessageId.make("m-1"),
          role: "assistant",
          text: "Tests pass on the parser change.",
          updatedAt: DateTime.makeUnsafe(iso(MIN)),
        },
      },
    });
    const snap = snapshot({ shells: [solo] });

    expect(roomIds(snap)).toEqual([
      "live",
      "needs-you",
      "project:sample-app",
      `dm:thread:${LOCAL}:solo`,
    ]);
    const member = memberOf(snap, LOCAL, "solo");
    expect(member.tier).toBe("solo");
    expect(member.hostLabel).toBe("workstation");
    expect(member.isRemote).toBe(false);
    const turn = snap.messages.find((message) => message.kind === "thread-turn")!;
    expect(turn.body).toBe("Tests pass on the parser change.");
    expect(turn.roomIds).toEqual(
      expect.arrayContaining(["live", "project:sample-app", `dm:thread:${LOCAL}:solo`]),
    );
    expect(turn.roomIds).not.toContain("needs-you");
    expect(snap.boardConnected).toBe(false);
    expect(snap.needsYouCount).toBe(0);
  });

  it("counts connected environment identities, not labels, history or telemetry aliases", () => {
    const one = snapshot({
      environments: [ENVIRONMENTS[0]!],
      boardEntries: [entry({ from: "builder", kind: "status", host: "system-name" })],
    });
    expect(one.hostCount).toBe(1);
    expect(one.connectedHosts).toEqual(["workstation"]);
    const sameNames = snapshot({
      environments: ENVIRONMENTS.map((env) => ({ ...env, label: "Workstation" })),
    });
    expect(sameNames.hostCount).toBe(2);
    const disconnected = snapshot({
      environments: ENVIRONMENTS.map((env) => ({ ...env, connected: env.environmentId === LOCAL })),
    });
    expect(disconnected.connectedHosts).toEqual(["workstation"]);
  });

  it("dedupes one repository open on two machines into a single project room", () => {
    const local = running(thread("local-a"));
    const remote = thread("remote-a", { environmentId: REMOTE, projectId: APP_REMOTE.id });
    const snap = snapshot({ shells: [local, remote] });

    const room = snap.rooms.find((candidate) => candidate.id === "project:sample-app")!;
    expect(room.memberIds).toHaveLength(2);
    expect(room.activeCount).toBe(1);
    expect(memberOf(snap, REMOTE, "remote-a").isRemote).toBe(true);
    expect(snap.rooms.filter((candidate) => candidate.kind === "project")).toHaveLength(1);
  });

  it("gives a board mission that matches no open project its own room", () => {
    const snap = snapshot({
      boardEntries: [
        entry({
          from: "planner",
          kind: "status",
          mission: "Data Migration",
          msg: "Mapping tables",
        }),
      ],
    });
    const room = snap.rooms.find((candidate) => candidate.id === "project:data-migration")!;
    expect(room.label).toBe("Data Migration");
    expect(room.memberIds).toEqual(["board:planner"]);
  });

  it("skips archived and stale threads but keeps old threads that still need you or hold the front door", () => {
    const archived = thread("archived", { archivedAt: iso(MIN) });
    const stale = thread("stale", { updatedAt: iso(3 * 24 * 60 * MIN) });
    const staleWaiting = thread("stale-waiting", {
      updatedAt: iso(3 * 24 * 60 * MIN),
      hasPendingUserInput: true,
    });
    const staleFrontDoorId = ThreadId.make("stale-front-door");
    const staleFrontDoorBase = thread(staleFrontDoorId, {
      updatedAt: iso(3 * 24 * 60 * MIN),
    });
    const staleFrontDoor: EnvironmentThreadShell = {
      ...staleFrontDoorBase,
      source: { ...staleFrontDoorBase.source, tags: [frontDoorTag(staleFrontDoorId)] },
    };
    const archivedFrontDoorId = ThreadId.make("archived-front-door");
    const archivedFrontDoorBase = thread(archivedFrontDoorId, {
      archivedAt: iso(MIN),
      updatedAt: iso(3 * 24 * 60 * MIN),
    });
    const archivedFrontDoor: EnvironmentThreadShell = {
      ...archivedFrontDoorBase,
      source: { ...archivedFrontDoorBase.source, tags: [frontDoorTag(archivedFrontDoorId)] },
    };
    const staleInheritedTagBase = thread("stale-fork", {
      updatedAt: iso(3 * 24 * 60 * MIN),
    });
    const staleInheritedTag: EnvironmentThreadShell = {
      ...staleInheritedTagBase,
      source: { ...staleInheritedTagBase.source, tags: [frontDoorTag(staleFrontDoorId)] },
    };
    const snap = snapshot({
      shells: [archived, stale, staleWaiting, staleFrontDoor, archivedFrontDoor, staleInheritedTag],
    });
    expect([...snap.members.keys()]).toEqual([
      `thread:${LOCAL}:stale-waiting`,
      `thread:${LOCAL}:stale-front-door`,
    ]);
  });

  it("preserves exact scoped lookup for shared thread ids across hosts and ambiguous unscoped board senders", () => {
    const local = thread("review", { title: "Builder" });
    const remote = thread("review", {
      environmentId: REMOTE,
      projectId: APP_REMOTE.id,
      title: "Builder",
    });
    const localEntry = entry({
      from: "builder",
      kind: "status",
      msg: "Local progress",
      threadId: local.id,
      environmentId: LOCAL,
      locks: ["src/local.ts"],
      ts: iso(5 * MIN),
    });
    const remoteEntry = entry({
      from: "builder",
      kind: "status",
      msg: "Remote progress",
      threadId: remote.id,
      environmentId: REMOTE,
      locks: ["src/remote.ts"],
      ts: iso(4 * MIN),
    });
    const scopedByEnvOnly = entry({
      from: "builder",
      kind: "status",
      msg: "Local follow-up",
      environmentId: LOCAL,
      ts: iso(3 * MIN),
    });
    const ambiguousThread = entry({
      from: "builder",
      kind: "status",
      msg: "Shared thread without env",
      threadId: local.id,
      locks: ["src/wrong.ts"],
      ts: iso(2 * MIN),
    });
    const ambiguousSender = entry({
      from: "builder",
      kind: "status",
      msg: "Sender without env",
      ts: iso(MIN),
    });
    const snap = snapshot({
      shells: [local, remote],
      boardEntries: [localEntry, remoteEntry, scopedByEnvOnly, ambiguousThread, ambiguousSender],
    });

    expect(memberOf(snap, LOCAL, "review").locks).toEqual(["src/local.ts"]);
    expect(memberOf(snap, REMOTE, "review").locks).toEqual(["src/remote.ts"]);
    expect(snap.members.has("board:builder")).toBe(false);

    const byBody = (body: string) => snap.messages.find((message) => message.body === body)!;
    expect(byBody("Local progress")).toMatchObject({
      senderId: `thread:${LOCAL}:review`,
      environmentId: LOCAL,
      threadId: local.id,
    });
    expect(byBody("Remote progress")).toMatchObject({
      senderId: `thread:${REMOTE}:review`,
      environmentId: REMOTE,
      threadId: remote.id,
    });
    expect(byBody("Local follow-up")).toMatchObject({
      senderId: `thread:${LOCAL}:review`,
      environmentId: LOCAL,
    });
    expect(byBody("Shared thread without env")).toMatchObject({
      senderId: "board:builder",
      environmentId: undefined,
      threadId: undefined,
    });
    expect(byBody("Shared thread without env").roomIds).not.toContain(`dm:thread:${LOCAL}:review`);
    expect(byBody("Shared thread without env").roomIds).not.toContain(`dm:thread:${REMOTE}:review`);
    expect(byBody("Sender without env")).toMatchObject({
      senderId: "board:builder",
      environmentId: undefined,
      threadId: undefined,
    });
    expect(byBody("Sender without env").roomIds).not.toContain(`dm:thread:${LOCAL}:review`);
    expect(byBody("Sender without env").roomIds).not.toContain(`dm:thread:${REMOTE}:review`);
  });

  it("nests a thread group as a swarm sub-room under its project", () => {
    const group = { id: "release-train", name: "Release train" };
    const snap = snapshot({
      shells: [thread("g1", { group }), running(thread("g2", { group }))],
    });
    const swarm = snap.rooms.find((room) => room.id === "swarm:release-train")!;
    expect(swarm).toMatchObject({
      kind: "swarm",
      isNested: true,
      parentRoomId: "project:sample-app",
      label: "Release train",
      activeCount: 1,
    });
    expect(swarm.memberIds).toHaveLength(2);
    const ids = roomIds(snap);
    expect(ids.indexOf("swarm:release-train")).toBe(ids.indexOf("project:sample-app") + 1);
  });

  it("creates a swarm for a root with two or more delegated children, including grandchildren", () => {
    const root = running(thread("root", { title: "Lead" }));
    const a = child("a", root, { model: "claude-opus-5-5" });
    const b = child("b", root, { model: "claude-sonnet-5-5" });
    const grandchild = child("c", a, { model: "claude-haiku-5-5" });
    const snap = snapshot({ shells: [root, a, b, grandchild] });
    const swarm = snap.rooms.find((room) => room.id === "swarm:root")!;
    expect(swarm.parentRoomId).toBe("project:sample-app");
    expect(new Set(swarm.memberIds)).toEqual(
      new Set(["root", "a", "b", "c"].map((id) => `thread:${LOCAL}:${id}`)),
    );
    expect(snap.rooms.some((room) => room.id === "swarm:a")).toBe(false);
  });

  it("creates a swarm for a multi-agent board mission with explicit tiers", () => {
    const snap = snapshot({
      boardEntries: [
        entry({
          from: "lead",
          kind: "status",
          tier: "chief-orch",
          mission: "sample-app",
          msg: "Plan ready",
        }),
        entry({
          from: "builder",
          kind: "status",
          tier: "senior-lead",
          mission: "sample-app",
          msg: "Building",
        }),
      ],
    });
    const swarm = snap.rooms.find((room) => room.id === "swarm:sample-app")!;
    expect(swarm.parentRoomId).toBe("project:sample-app");
    expect(new Set(swarm.memberIds)).toEqual(new Set(["board:lead", "board:builder"]));
    expect(snap.members.get("board:lead")!.tier).toBe("chief-orch");
  });

  it("adds one DM room per member that routes to its thread", () => {
    const snap = snapshot({ shells: [thread("one"), thread("two", { projectId: LIB_LOCAL.id })] });
    const dms = snap.rooms.filter((room) => room.kind === "dm");
    expect(dms.map((room) => room.id).toSorted()).toEqual([
      `dm:thread:${LOCAL}:one`,
      `dm:thread:${LOCAL}:two`,
    ]);
    expect(dms[0]!.memberKey).toBe(snap.members.get(dms[0]!.memberIds[0]!)!.key);
  });
});

describe("#needs-you routing", () => {
  const failedRuntime = (shell: EnvironmentThreadShell): EnvironmentThreadShell => ({
    ...shell,
    runtime: {
      status: "failed",
      activeRunId: null,
      providerInstanceId: shell.providerInstanceId,
      providerName: null,
      lastError: "Provider exited with code 1",
      updatedAt: iso(MIN),
    },
  });

  it("distinguishes interrupted work from completed and new active work from the previous error", () => {
    const stopped = thread("stopped", {
      latestRun: {
        runId: RunId.make("paused"),
        status: "interrupted",
        requestedAt: null,
        startedAt: null,
        completedAt: iso(MIN),
        assistantMessageId: null,
      },
    });
    const current = running(
      thread("retry", { latestRun: { ...stopped.latestRun!, status: "failed" } }),
    );
    const retry = { ...current, runtime: { ...current.runtime!, lastError: "Previous error" } };
    const snap = snapshot({ shells: [stopped, retry] });
    expect(memberOf(snap, LOCAL, "stopped").status).toBe("interrupted");
    expect(memberOf(snap, LOCAL, "retry")).toMatchObject({
      status: "running",
      needsAttention: false,
      latestError: null,
    });
    expect(snap.needsYouCount).toBe(0);
  });

  it("routes every waiting state straight into #needs-you with an accurate count", () => {
    const base = thread("base");
    const shells = [
      thread("approval", { hasPendingApprovals: true }),
      thread("input", { hasPendingUserInput: true }),
      thread("subagent", { pendingSubagentRequest: "approval" }),
      thread("sign-in", {
        pendingBackgroundTasks: [
          { kind: "task", taskId: "login", status: "running", needsUserAction: true } as never,
        ],
      }),
      failedRuntime(thread("failed-runtime")),
      thread("failed-run", {
        latestRun: {
          runId: RunId.make("r"),
          status: "failed",
          requestedAt: null,
          startedAt: null,
          completedAt: iso(MIN),
          assistantMessageId: null,
        },
      }),
      base,
    ];
    const snap = snapshot({ shells });

    expect(snap.needsYouCount).toBe(6);
    const needsYou = snap.rooms.find((room) => room.id === "needs-you")!;
    expect(needsYou.urgentCount).toBe(6);
    expect(needsYou.memberIds).toHaveLength(6);
    expect(needsYou.memberIds).not.toContain(`thread:${LOCAL}:base`);
    expect(snap.rooms.find((room) => room.id === "live")!.urgentCount).toBe(6);
    expect(memberOf(snap, LOCAL, "failed-runtime")).toMatchObject({
      status: "failed",
      needsAttention: true,
      latestError: "Provider exited with code 1",
    });
    const runtimeError = snap.messages.find(
      (message) => message.kind === "thread-error" && message.threadId === "failed-runtime",
    )!;
    expect(runtimeError.roomIds).toContain("needs-you");
    expect(runtimeError.body).toBe("Provider exited with code 1");
    const runError = snap.messages.find(
      (message) => message.kind === "thread-error" && message.threadId === "failed-run",
    )!;
    expect(runError.roomIds).toContain("needs-you");
    expect(runError.body).toBe("Run failed");
    const needsYouVisible = filterRoomMessages(snap.messages, "needs-you", "all", "");
    expect(needsYouVisible.some((message) => message.threadId === "failed-run")).toBe(true);
  });

  it("emits a generic #needs-you error when runtime fails with no error message", () => {
    const base = thread("silent-fail");
    const silentFailure: EnvironmentThreadShell = {
      ...base,
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: base.providerInstanceId,
        providerName: null,
        lastError: "   ",
        updatedAt: iso(MIN),
      },
    };
    const snap = snapshot({ shells: [silentFailure] });
    const visible = filterRoomMessages(snap.messages, "needs-you", "all", "");
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({
      kind: "thread-error",
      threadId: "silent-fail",
      body: "Run failed",
    });
  });

  it("turns a pending runtime request into an actionable approval message", () => {
    const shell = thread("asks", { hasPendingApprovals: true });
    const withRequest = {
      ...shell,
      source: {
        ...shell.source,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-1"),
          kind: "command" as const,
          createdAt: DateTime.makeUnsafe(iso(MIN)),
        },
      },
    };
    const snap = snapshot({ shells: [withRequest] });
    expect(memberOf(snap, LOCAL, "asks").pendingApprovalId).toBe("req-1");
    const request = snap.messages.find((message) => message.kind === "approval-request")!;
    expect(request.approvalAction).toMatchObject({
      environmentId: LOCAL,
      threadId: "asks",
      requestId: "req-1",
      kind: "approval",
    });
    expect(request.roomIds).toContain("needs-you");
  });

  it("counts open board blockers, approvals and breakers but not answered or old ones", () => {
    const answered = entry({ from: "builder", kind: "blocker", msg: "Need credentials" });
    const snap = snapshot({
      boardEntries: [
        entry({ from: "builder", kind: "approval", msg: "Ship it?" }),
        answered,
        entry({ from: "user", kind: "chat", msg: "Added them", replyTo: answered.id }),
        entry({ from: "auditor", kind: "blocker", msg: "Old", ts: iso(7 * 60 * MIN) }),
        entry({
          from: "builder",
          kind: "breaker",
          msg: "Runtime cap",
          breaker: {
            kind: "runtime-cap",
            current: 95,
            limit: 90,
            unit: "min",
            summary: "95/90 min",
          },
        }),
      ],
    });
    expect(snap.needsYouCount).toBe(2);
    expect(snap.rooms.find((room) => room.id === "project:sample-app")!.urgentCount).toBe(2);
    expect(snap.context.capAlerts).toEqual([
      { memberId: "board:builder", name: "builder", label: "95/90 min" },
    ]);
    const needsYouMessages = filterRoomMessages(snap.messages, "needs-you", "all", "");
    expect(needsYouMessages.map((message) => message.body)).toEqual(["Ship it?", "Runtime cap"]);
  });

  it("does not double-count a board-only urgent alert on its project room alongside waiting threads", () => {
    const snap = snapshot({
      shells: [thread("waiting", { hasPendingUserInput: true })],
      boardEntries: [
        entry({
          from: "external-runner",
          kind: "blocker",
          msg: "Blocked on signing key",
          projectSlug: "sample-app",
          environmentId: REMOTE,
        }),
      ],
    });
    expect(snap.needsYouCount).toBe(2);
    expect(snap.rooms.find((room) => room.id === "project:sample-app")!.urgentCount).toBe(2);
  });

  it("clears a sender's alert once it posts done", () => {
    const snap = snapshot({
      boardEntries: [
        entry({ from: "builder", kind: "blocker", msg: "Waiting", ts: iso(10 * MIN) }),
        entry({ from: "builder", kind: "done", msg: "Unblocked and finished", ts: iso(MIN) }),
      ],
    });
    expect(snap.needsYouCount).toBe(0);
  });

  it("badges count running and waiting threads from shells alone", () => {
    const shells = [
      running(thread("busy")),
      thread("waiting", { hasPendingUserInput: true }),
      thread("idle"),
      running(thread("gone", { archivedAt: iso(MIN) })),
    ];
    expect(selectAgentChatBadges(shells, [], NOW)).toEqual({ runningCount: 1, needsYouCount: 1 });
  });
});

describe("role inference", () => {
  it("maps delegated children to tiers by model and title", () => {
    expect(inferChildTier("claude-haiku-5-5", "Bulk extract")).toBe("reader");
    expect(inferChildTier("", "Repo scout")).toBe("reader");
    expect(inferChildTier("gpt-6.2-sol", "Implement")).toBe("contractor");
    expect(inferChildTier("", "Blind review of the parser")).toBe("contractor");
    expect(inferChildTier("claude-opus-5-5", "Implement")).toBe("senior-lead");
    expect(inferChildTier("claude-fable-5-2", "Implement")).toBe("senior-lead");
    expect(inferChildTier("claude-sonnet-5-5", "Implement")).toBe("helper");
  });

  it("infers chief, sub-orchestrators and solo from lineage, with explicit tiers winning", () => {
    const base = { model: "", title: "" };
    expect(
      inferThreadTier({ ...base, explicitTier: undefined, isChild: false, childCount: 2 }),
    ).toBe("chief-orch");
    expect(
      inferThreadTier({ ...base, explicitTier: undefined, isChild: true, childCount: 3 }),
    ).toBe("sub-orch");
    expect(
      inferThreadTier({ ...base, explicitTier: undefined, isChild: false, childCount: 1 }),
    ).toBe("solo");
    expect(
      inferThreadTier({ ...base, explicitTier: "helper", isChild: false, childCount: 5 }),
    ).toBe("helper");
  });

  it("builds the full org chart from a live swarm", () => {
    const chief = running(thread("chief", { title: "Coordinator" }));
    const sub = child("sub", chief, { title: "Backend lead", model: "claude-opus-5-5" });
    const reader = child("reader", sub, { model: "claude-haiku-5-5" });
    const helper = child("helper", sub, { model: "claude-sonnet-5-5" });
    const judge = child("judge", chief, { title: "Blind audit", model: "gpt-6.2-sol" });
    const solo = thread("solo", { projectId: LIB_LOCAL.id });
    const snap = snapshot({ shells: [chief, sub, reader, helper, judge, solo] });
    const tiers = Object.fromEntries(
      ["chief", "sub", "reader", "helper", "judge", "solo"].map((id) => [
        id,
        memberOf(snap, LOCAL, id).tier,
      ]),
    );
    expect(tiers).toEqual({
      chief: "chief-orch",
      sub: "sub-orch",
      reader: "reader",
      helper: "helper",
      judge: "contractor",
      solo: "solo",
    });
    expect(memberOf(snap, LOCAL, "judge").isContractor).toBe(true);
  });

  it("takes a thread's tier from its board entries when they name one", () => {
    const shell = thread("lead");
    const snap = snapshot({
      shells: [shell],
      boardEntries: [
        entry({
          from: "lead-agent",
          kind: "status",
          tier: "senior-lead",
          threadId: shell.id,
          locks: ["src/a.ts"],
        }),
      ],
    });
    const member = memberOf(snap, LOCAL, "lead");
    expect(member.tier).toBe("senior-lead");
    expect(member.locks).toEqual(["src/a.ts"]);
    expect(snap.members.has("board:lead-agent")).toBe(false);
  });
});

describe("heartbeats, silence and phase", () => {
  it("folds heartbeats and repeated bare status pings, keeping structured statuses", () => {
    const entries = [
      entry({ from: "worker", kind: "heartbeat", msg: "tick" }),
      entry({ from: "worker", kind: "status", msg: "Indexing files" }),
      entry({ from: "worker", kind: "status", msg: "Indexing files" }),
      entry({ from: "worker", kind: "status", msg: "alive" }),
      entry({
        from: "worker",
        kind: "status",
        msg: "Indexing files",
        pointer: { title: "Index", summaryLines: [], path: "out/index.json" },
      }),
      entry({ from: "worker", kind: "blocker", msg: "Indexing files" }),
    ];
    const routine = markRoutineHeartbeats(entries);
    expect([...routine]).toEqual([entries[0]!.id, entries[2]!.id, entries[3]!.id]);

    const snap = snapshot({ boardEntries: entries });
    expect(snap.context.foldedHeartbeats).toHaveLength(3);
    expect(snap.context.foldedHeartbeats.every((message) => message.isRoutineHeartbeat)).toBe(true);
    const visible = filterRoomMessages(snap.messages, "live", "all", "");
    expect(visible).toHaveLength(3);
    expect(visible.some((message) => message.isRoutineHeartbeat)).toBe(false);
  });

  it("flags running members silent for more than five minutes", () => {
    const quiet = running(thread("quiet", { updatedAt: iso(6 * MIN) }));
    const chatty = running(thread("chatty", { updatedAt: iso(2 * MIN) }));
    const idle = thread("idle", { updatedAt: iso(30 * MIN) });
    const snap = snapshot({ shells: [quiet, chatty, idle] });
    expect(snap.context.silentMembers).toEqual([
      { memberId: `thread:${LOCAL}:quiet`, name: "quiet", silentSec: 360 },
    ]);
  });

  it("a fresh board entry counts as a sync for its thread", () => {
    const shell = running(thread("worker", { updatedAt: iso(20 * MIN) }));
    const snap = snapshot({
      shells: [shell],
      boardEntries: [entry({ from: "worker", kind: "status", threadId: shell.id, ts: iso(MIN) })],
    });
    expect(snap.context.silentMembers).toEqual([]);
    expect(memberOf(snap, LOCAL, "worker").lastSyncAgoSec).toBe(60);
  });

  it("infers the breathing phase and scale mode", () => {
    expect(inferSwarmPhase({ activeMembers: [], recentKinds: ["verifier"] })).toBe("idle");
    expect(
      inferSwarmPhase({ activeMembers: [{ tier: "reader" }, { tier: "reader" }], recentKinds: [] }),
    ).toBe("explore");
    expect(
      inferSwarmPhase({
        activeMembers: [{ tier: "senior-lead" }, { tier: "reader" }],
        recentKinds: [],
      }),
    ).toBe("build");
    expect(
      inferSwarmPhase({ activeMembers: [{ tier: "helper" }], recentKinds: ["verifier"] }),
    ).toBe("integrate");
    expect(inferSwarmPhase({ activeMembers: [{ tier: "contractor" }], recentKinds: [] })).toBe(
      "audit",
    );
    expect(inferScaleMode("explore", 2)).toBe("wide");
    expect(inferScaleMode("build", 3)).toBe("balanced");
    expect(inferScaleMode("build", 9)).toBe("wide");
    expect(inferScaleMode("integrate", 3)).toBe("narrow");
    expect(inferScaleMode("audit", 1)).toBe("surgical");
    expect(inferScaleMode("idle", 0)).toBe("surgical");
  });

  it("puts the phase, locks, counts and host pressure into the context", () => {
    const shell = running(thread("builder", { model: "claude-opus-5-5" }));
    const telemetry: ReadonlyArray<BoardHostTelemetry> = [
      {
        hostname: "workstation",
        memoryUsedBytes: 48 * 1024 ** 3,
        memoryTotalBytes: 64 * 1024 ** 3,
        loadAvg1m: 2,
        gpuMemoryUsedMiB: 12 * 1024,
        gpuMemoryTotalMiB: 24 * 1024,
        sampledAt: iso(0),
      },
    ];
    const snap = snapshot({
      shells: [shell],
      telemetryByHost: telemetry,
      boardEntries: [
        entry({
          from: "builder",
          kind: "status",
          msg: "Editing",
          threadId: shell.id,
          locks: ["src/x.ts"],
        }),
      ],
    });
    expect(snap.context).toMatchObject({
      phase: "build",
      scaleMode: "balanced",
      activeCount: 1,
      projectCount: 1,
      hostMemoryLabel: "48/64 GB",
      hostVramLabel: "12/24 GB",
      locks: [{ path: "src/x.ts", ownerId: `thread:${LOCAL}:builder`, ownerName: "builder" }],
    });
    expect(snap.activeAgentCount).toBe(1);
    expect(snap.connectedHosts).toEqual(["workstation", "build-box"]);
  });

  it("names the busiest host when several report telemetry", () => {
    const host = (hostname: string, used: number): BoardHostTelemetry => ({
      hostname,
      memoryUsedBytes: used * 1024 ** 3,
      memoryTotalBytes: 16 * 1024 ** 3,
      loadAvg1m: 0,
      sampledAt: iso(0),
    });
    expect(formatHostPressure([host("a", 4), host("b", 12)])).toEqual({
      memory: "b 12/16 GB",
      vram: undefined,
    });
  });
});

describe("board messages and filtering", () => {
  it("merges board entries chronologically with thread messages, keeping structured payloads", () => {
    const shell = thread("solo", {
      source: {
        ...thread("solo").source,
        latestVisibleMessage: {
          id: MessageId.make("m-2"),
          role: "assistant",
          text: "Done with the refactor",
          updatedAt: DateTime.makeUnsafe(iso(3 * MIN)),
        },
      },
    });
    const verifier = entry({
      from: "checker",
      kind: "verifier",
      ts: iso(2 * MIN),
      verifier: { command: "vp test run", exitCode: 0, passedCount: 12, totalCount: 12 },
    });
    const duplicate = { ...verifier };
    const reply = entry({
      from: "user",
      authorKind: "user",
      kind: "chat",
      ts: iso(MIN),
      replyTo: verifier.id,
    });
    const snap = snapshot({ shells: [shell], boardEntries: [verifier, duplicate, reply] });

    expect(snap.messages.map((message) => message.kind)).toEqual([
      "thread-turn",
      "verifier",
      "chat",
    ]);
    const verifierMessage = snap.messages[1]!;
    expect(verifierMessage.verifier).toEqual(verifier.verifier);
    expect(verifierMessage.replyCount).toBe(1);
    expect(snap.messages[2]!).toMatchObject({ isSelf: true, replyTo: `board:${verifier.id}` });
    expect(snap.members.get("board:checker")!.latestCheckExitCode).toBe(0);
  });

  it("filters a room by signal and search text", () => {
    const snap = snapshot({
      boardEntries: [
        entry({
          from: "a",
          kind: "pointer",
          msg: "Report",
          pointer: { title: "Coverage", summaryLines: [], path: "out/c.html" },
        }),
        entry({
          from: "b",
          kind: "audit",
          msg: "Audit round",
          audit: {
            round: 1,
            maxRounds: 3,
            verdict: "PASS",
            blindContext: true,
            counts: { p0: 0, p1: 0, p2: 0 },
            findings: [],
          },
        }),
        entry({
          from: "c",
          kind: "status",
          msg: "Screenshot",
          media: { kind: "image", title: "Home page" },
        }),
        entry({
          from: "d",
          kind: "verifier",
          msg: "Checks",
          verifier: { command: "lint", exitCode: 1 },
        }),
        entry({ from: "e", kind: "chat", msg: "Elsewhere", mission: "other-work" }),
      ],
    });
    const room = "project:sample-app";
    const bodies = (filter: Parameters<typeof filterRoomMessages>[2], query = "") =>
      filterRoomMessages(snap.messages, room, filter, query).map((message) => message.body);
    expect(bodies("all")).toEqual(["Report", "Audit round", "Screenshot", "Checks"]);
    expect(bodies("pointers")).toEqual(["Report"]);
    expect(bodies("audits")).toEqual(["Audit round"]);
    expect(bodies("media")).toEqual(["Screenshot"]);
    expect(bodies("verifiers")).toEqual(["Checks"]);
    expect(bodies("all", "coverage")).toEqual(["Report"]);
    expect(bodies("all", "CHECK")).toEqual(["Checks"]);
    expect(filterRoomMessages(snap.messages, "project:other-work", "all", "")).toHaveLength(1);
  });

  it("records retired handoffs once each", () => {
    const handoff = {
      retiredAgent: "builder",
      handoffPath: "notes/handoff.md",
      summary: "Context full",
    };
    const snap = snapshot({
      boardHandoffs: [handoff],
      boardEntries: [entry({ from: "builder", kind: "handoff", handoff })],
    });
    expect(snap.context.retiredHandoffs).toEqual([handoff]);
    expect(snap.members.get("board:builder")!.status).toBe("retired");
    expect(snap.rooms.some((room) => room.id === "dm:board:builder")).toBe(false);
  });
});

describe("send routing", () => {
  it("routes mentions and DMs to threads and general room chat to the board", () => {
    const one = thread("one");
    const snap = snapshot({
      shells: [one],
      boardEntries: [entry({ from: "planner", kind: "status", msg: "Planning" })],
    });
    const memberId = `thread:${LOCAL}:one`;

    const mention = resolveAgentChatSendRoute(
      { roomId: "project:sample-app", mentionMemberIds: [memberId, "board:planner"] },
      snap,
    );
    expect(mention.kind).toBe("threads");
    expect(mention.kind === "threads" && mention.targets.map((target) => target.id)).toEqual([
      memberId,
    ]);
    expect(mention.mission).toBe("sample-app");

    const dm = resolveAgentChatSendRoute({ roomId: `dm:${memberId}`, mentionMemberIds: [] }, snap);
    expect(dm.kind).toBe("threads");

    expect(
      resolveAgentChatSendRoute({ roomId: "project:sample-app", mentionMemberIds: [] }, snap),
    ).toEqual({ kind: "board", mission: "sample-app" });
    expect(
      resolveAgentChatSendRoute({ roomId: "dm:board:planner", mentionMemberIds: [] }, snap),
    ).toEqual({
      kind: "board",
      mission: "sample-app",
    });
  });
});

describe("board feed reducer", () => {
  it("applies snapshots, entries, handoffs and resets, then merges feeds", () => {
    const first = entry({ from: "a", kind: "status" });
    const second = entry({ from: "b", kind: "status" });
    const telemetry: BoardHostTelemetry = {
      hostname: "workstation",
      memoryUsedBytes: 1,
      memoryTotalBytes: 2,
      loadAvg1m: 0,
      sampledAt: iso(0),
    };
    let state = applyBoardStreamEvent(EMPTY_BOARD_FEED, {
      type: "snapshot",
      snapshot: { entries: [first], cursor: 10, sources: [], handoffs: [], telemetry },
    });
    expect(state).toMatchObject({ cursor: 10, connected: true, entries: [first] });
    state = applyBoardStreamEvent(state, { type: "entry", entry: second, cursor: 20 });
    state = applyBoardStreamEvent(state, { type: "entry", entry: second, cursor: 20 });
    expect(state.entries).toEqual([first, second]);
    state = applyBoardStreamEvent(state, {
      type: "handoff",
      handoff: { retiredAgent: "a", handoffPath: "h.md" },
    });
    expect(state.handoffs).toHaveLength(1);

    const merged = mergeBoardFeeds([state, { ...EMPTY_BOARD_FEED, entries: [second] }]);
    expect(merged.entries).toEqual([first, second]);
    expect(merged.telemetry).toEqual([telemetry]);
    expect(merged.connected).toBe(true);

    state = applyBoardStreamEvent(state, { type: "reset", cursor: 5, reason: "cursor-ahead" });
    expect(state).toMatchObject({ entries: [], cursor: 0 });
  });

  it("replaces cached rows on a full snapshot and upserts handoffs by source key", () => {
    const stale = entry({ from: "a", kind: "status" });
    const fresh = entry({ from: "b", kind: "status" });
    const handoff = { retiredAgent: "a", handoffPath: "h.md" };
    const telemetry: BoardHostTelemetry = {
      hostname: "workstation",
      memoryUsedBytes: 1,
      memoryTotalBytes: 2,
      loadAvg1m: 0,
      sampledAt: iso(0),
    };
    let state = applyBoardStreamEvent(EMPTY_BOARD_FEED, {
      type: "snapshot",
      snapshot: { entries: [stale], cursor: 9, sources: [], handoffs: [handoff], telemetry },
    });
    state = applyBoardStreamEvent(state, {
      type: "handoff",
      handoff: { ...handoff, summary: "updated" },
    });
    expect(state.handoffs).toEqual([{ ...handoff, summary: "updated" }]);
    // A since-cursor snapshot merges rows; its handoff list is still the server's whole set.
    state = applyBoardStreamEvent(state, {
      type: "snapshot",
      snapshot: { entries: [fresh], cursor: 10, sources: [], handoffs: [], telemetry },
    });
    expect(state.entries).toEqual([stale, fresh]);
    expect(state.handoffs).toEqual([]);
    state = applyBoardStreamEvent(
      state,
      {
        type: "snapshot",
        snapshot: { entries: [fresh], cursor: 4, sources: [], handoffs: [], telemetry },
      },
      { replace: true },
    );
    expect(state).toMatchObject({ entries: [fresh], cursor: 4 });
  });

  it("flags an entry that skips a cursor as a gap to resync", () => {
    const state = { ...EMPTY_BOARD_FEED, cursor: 10 };
    const at = (cursor: number) =>
      ({ type: "entry", entry: entry({ from: "a", kind: "status" }), cursor }) as const;
    expect(boardStreamHasGap(state, at(11))).toBe(false);
    expect(boardStreamHasGap(state, at(10))).toBe(false);
    expect(boardStreamHasGap(state, at(13))).toBe(true);
    expect(boardStreamHasGap(EMPTY_BOARD_FEED, at(13))).toBe(false);
  });

  it("keeps the cursor monotonic across snapshots and entries until a reset", () => {
    const telemetry: BoardHostTelemetry = {
      hostname: "workstation",
      memoryUsedBytes: 1,
      memoryTotalBytes: 2,
      loadAvg1m: 0,
      sampledAt: iso(0),
    };
    const snapshotAt = (cursor: number) =>
      ({
        type: "snapshot",
        snapshot: { entries: [], cursor, sources: [], handoffs: [], telemetry },
      }) as const;
    let state = applyBoardStreamEvent(EMPTY_BOARD_FEED, snapshotAt(40));
    state = applyBoardStreamEvent(state, {
      type: "entry",
      entry: entry({ from: "a", kind: "status" }),
      cursor: 41,
    });
    state = applyBoardStreamEvent(state, snapshotAt(38));
    expect(state.cursor).toBe(41);
    state = applyBoardStreamEvent(state, {
      type: "entry",
      entry: entry({ from: "a", kind: "chat" }),
      cursor: 39,
    });
    expect(state.cursor).toBe(41);
    state = applyBoardStreamEvent(state, { type: "reset", cursor: 3, reason: "rotated" });
    expect(state.cursor).toBe(0);
    state = applyBoardStreamEvent(state, snapshotAt(3));
    expect(state).toMatchObject({ cursor: 3, connected: true });
  });

  it("normalizes slugs the same way on every machine", () => {
    expect(normalizeSlug("  Sample App ")).toBe("sample-app");
    expect(normalizeSlug("sample_app.git")).toBe("sample-app-git");
  });
});

describe("self attribution", () => {
  it("marks a board entry as yours only when the server stamped authorKind user", () => {
    const snap = snapshot({
      boardEntries: [
        entry({ from: "you", authorKind: "agent", kind: "chat", msg: "Spoofed as you" }),
        entry({ from: "user", kind: "chat", msg: "Legacy, no author kind" }),
        entry({ from: "user", authorKind: "user", kind: "chat", msg: "Really me" }),
      ],
    });
    const byBody = (body: string) => snap.messages.find((message) => message.body === body)!;
    expect(byBody("Spoofed as you")).toMatchObject({ isSelf: false, senderName: "you" });
    expect(byBody("Legacy, no author kind")).toMatchObject({ isSelf: false, senderName: "user" });
    expect(byBody("Really me")).toMatchObject({ isSelf: true, senderName: "You" });
    expect(snap.members.has("board:you")).toBe(true);
  });
});

describe("thread replies", () => {
  it("normalizes replyTo written raw, prefixed, or double-prefixed onto one parent", () => {
    const known = new Set(["board:e-9", "thread:env:t:message:m"]);
    expect(boardReplyRef("board:e-9")).toBe("e-9");
    expect(boardReplyRef("e-9")).toBe("e-9");
    expect(boardReplyRef("thread:env:t:message:m")).toBe("thread:env:t:message:m");
    expect(canonicalReplyTarget("e-9", known)).toBe("board:e-9");
    expect(canonicalReplyTarget("board:e-9", known)).toBe("board:e-9");
    expect(canonicalReplyTarget("board:board:e-9", known)).toBe("board:e-9");
    expect(canonicalReplyTarget("thread:env:t:message:m", known)).toBe("thread:env:t:message:m");

    const parent = entry({ from: "planner", kind: "status", msg: "Plan ready", ts: iso(5 * MIN) });
    const replies = [
      entry({
        from: "user",
        authorKind: "user",
        kind: "chat",
        replyTo: parent.id,
        ts: iso(4 * MIN),
      }),
      entry({
        from: "user",
        authorKind: "user",
        kind: "chat",
        replyTo: `board:${parent.id}`,
        ts: iso(3 * MIN),
      }),
      entry({
        from: "user",
        authorKind: "user",
        kind: "chat",
        replyTo: `board:board:${parent.id}`,
        ts: iso(2 * MIN),
      }),
    ];
    const snap = snapshot({ boardEntries: [parent, ...replies] });
    const parentMessage = snap.messages.find((message) => message.id === `board:${parent.id}`)!;
    expect(parentMessage.replyCount).toBe(3);
    expect(
      snap.messages.filter((message) => message.replyTo === parentMessage.id).map((m) => m.id),
    ).toEqual(replies.map((reply) => `board:${reply.id}`));
  });

  it("never strips a board entry id that itself starts with board: or thread:", () => {
    const boardish = entry({ id: "board:x", from: "cli", kind: "status", ts: iso(6 * MIN) });
    const threadish = entry({ id: "thread:y", from: "mcp", kind: "status", ts: iso(6 * MIN) });
    const plain = entry({ id: "x", from: "planner", kind: "status", ts: iso(6 * MIN) });
    // The drawer writes a reply to `board:board:x` with its prefix, since `board:x` names `x`.
    expect(boardReplyRef(`board:${boardish.id}`)).toBe("board:board:x");
    expect(boardReplyRef(`board:${threadish.id}`)).toBe("board:thread:y");
    const replies = [
      entry({ from: "user", authorKind: "user", kind: "chat", replyTo: "board:board:x" }),
      entry({ from: "user", authorKind: "user", kind: "chat", replyTo: "thread:y" }),
      entry({ from: "user", authorKind: "user", kind: "chat", replyTo: "x" }),
    ];
    const snap = snapshot({ boardEntries: [boardish, threadish, plain, ...replies] });
    const replyTo = (reply: BoardEntry) =>
      snap.messages.find((message) => message.id === `board:${reply.id}`)!.replyTo;
    expect(replyTo(replies[0]!)).toBe("board:board:x");
    expect(replyTo(replies[1]!)).toBe("board:thread:y");
    expect(replyTo(replies[2]!)).toBe("board:x");
    expect(snap.messages.find((message) => message.id === "board:board:x")!.replyCount).toBe(1);
    expect(snap.messages.find((message) => message.id === "board:x")!.replyCount).toBe(1);
  });

  it("treats a blocker answered by a prefixed reply as answered", () => {
    const blocker = entry({ from: "builder", kind: "blocker", msg: "Need a key" });
    const snap = snapshot({
      boardEntries: [
        blocker,
        entry({ from: "user", authorKind: "user", kind: "chat", replyTo: `board:${blocker.id}` }),
      ],
    });
    expect(snap.needsYouCount).toBe(0);
  });
});

describe("mention handles", () => {
  it("gives same-named agents on two machines distinct handles", () => {
    const snap = snapshot({
      shells: [
        thread("a", { title: "Builder" }),
        thread("b", { title: "Builder", environmentId: REMOTE, projectId: APP_REMOTE.id }),
        thread("c", { title: "Planner" }),
      ],
    });
    const keys = [...snap.members.values()].map((member) => member.key).toSorted();
    expect(keys).toEqual(["builder-build-box", "builder-workstation", "planner"]);
    expect(memberOf(snap, LOCAL, "a").baseKey).toBe("builder");
    expect(memberOf(snap, LOCAL, "c").baseKey).toBeUndefined();
  });

  it("falls back to an id hash when two same-named agents share a host", () => {
    const snap = snapshot({
      shells: [thread("a", { title: "Builder" }), thread("b", { title: "Builder" })],
    });
    const keys = [...snap.members.values()].map((member) => member.key);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key).toMatch(/^builder-[0-9a-z]{4}$/u);
  });

  it("resolves picked and unique handles and refuses an ambiguous one", () => {
    const snap = snapshot({
      shells: [
        thread("a", { title: "Builder" }),
        thread("b", { title: "Builder", environmentId: REMOTE, projectId: APP_REMOTE.id }),
        thread("c", { title: "Planner" }),
      ],
    });
    const members = [...snap.members.values()];
    const local = `thread:${LOCAL}:a`;
    const remote = `thread:${REMOTE}:b`;
    const planner = `thread:${LOCAL}:c`;

    expect(resolveMentionHandles("@builder ship it", members)).toEqual({
      memberIds: [],
      ambiguousHandles: ["builder"],
    });
    expect(resolveMentionHandles("@builder-build-box and @planner, go", members)).toEqual({
      memberIds: [remote, planner],
      ambiguousHandles: [],
    });
    expect(
      resolveMentionHandles("@builder ship it", members, new Map([["builder", local]])),
    ).toEqual({ memberIds: [local], ambiguousHandles: [] });
    expect(resolveMentionHandles("mail me@example.com", members).memberIds).toEqual([]);
  });

  it("keeps a shared base handle reserved and ambiguous even when another agent matches it", () => {
    const snap = snapshot({
      shells: [
        thread("a", { title: "Builder" }),
        thread("b", { title: "Builder" }),
        thread("c", { title: "Builder", environmentId: REMOTE, projectId: APP_REMOTE.id }),
      ],
    });
    const members = [...snap.members.values()];
    expect(members.map((member) => member.key)).not.toContain("builder");
    expect(members.every((member) => member.baseKey === "builder")).toBe(true);
    // A third agent whose own handle is the shared base must not take a typed `@builder`.
    const impostor = { ...memberOf(snap, LOCAL, "a"), id: "board:builder", key: "builder" };
    const withImpostor = [...members, { ...impostor, baseKey: undefined }];
    expect(resolveMentionHandles("@builder go", withImpostor)).toEqual({
      memberIds: [],
      ambiguousHandles: ["builder"],
    });
    const remote = `thread:${REMOTE}:c`;
    expect(
      resolveMentionHandles("@builder go", withImpostor, new Map([["builder", remote]])),
    ).toEqual({ memberIds: [remote], ambiguousHandles: [] });
  });
});

describe("approval safety and provider scope", () => {
  it("offers only a review link when the shell knows an approval waits but not what it runs", () => {
    const snap = snapshot({ shells: [thread("gate", { hasPendingApprovals: true })] });
    const request = snap.messages.find((message) => message.kind === "approval-request")!;
    expect(request.approvalAction).toMatchObject({
      environmentId: LOCAL,
      threadId: "gate",
      kind: "approval",
      requestId: "",
    });
    expect(request.approvalAction?.detail).toBeUndefined();
    expect(memberOf(snap, LOCAL, "gate").pendingApprovalDetail).toBeUndefined();
  });

  it("records the provider instance a thread member runs on", () => {
    const snap = snapshot({ shells: [thread("one", { model: "opus" })] });
    expect(memberOf(snap, LOCAL, "one").providerInstanceId).toBe("claudeAgent");
  });
});

describe("abortable delay", () => {
  it("removes its abort listener when the timer completes", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const remove = vi.spyOn(controller.signal, "removeEventListener");
      const done = abortableDelay(1_000, controller.signal);
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves at once without listening when the signal already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const add = vi.spyOn(controller.signal, "addEventListener");
    await abortableDelay(60_000, controller.signal);
    expect(add).not.toHaveBeenCalled();
  });
});

describe("group delivery", () => {
  it("leaves an interrupted target pending and resends it with the same ids", async () => {
    const batch: DeliveryBatch = { messageIds: new Map(), delivered: new Set() };
    const targets = [{ id: "a" }, { id: "b" }, { id: "c" }];
    let next = 0;
    const makeId = () => MessageId.make(`m-${(next += 1)}`);
    const sent: Array<string> = [];
    const first = await deliverToTargets(
      batch,
      targets,
      async (target, messageId) => {
        sent.push(`${target.id}:${messageId}`);
        return target.id !== "b";
      },
      makeId,
    );
    expect(first).toBe(false);
    expect([...batch.delivered]).toEqual(["a"]);
    const retry = await deliverToTargets(
      batch,
      targets,
      async (target, messageId) => {
        sent.push(`${target.id}:${messageId}`);
        return true;
      },
      makeId,
    );
    expect(retry).toBe(true);
    expect(sent).toEqual(["a:m-1", "b:m-2", "b:m-2", "c:m-3"]);
    expect(deliveryCommandId(MessageId.make("m-2"))).toBe(deliveryCommandId(MessageId.make("m-2")));
    expect(deliveryCommandId(MessageId.make("m-2"))).not.toBe(
      deliveryCommandId(MessageId.make("m-3")),
    );
  });
});
