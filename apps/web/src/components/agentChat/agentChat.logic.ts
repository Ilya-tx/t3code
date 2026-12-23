import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type {
  AgentOrgTier,
  BoardEntry,
  BoardStreamEvent,
  BoardEntryKind,
  BoardHandoffMeta,
  BoardHostTelemetry,
  SwarmPhase,
  SwarmScaleMode,
} from "@t3tools/contracts/agentChat";
import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { mSource as m, msg, part, plural } from "gt-react";

import { countRunningMapAgents } from "../agentsMap/agentsMap.logic";
import { isFrontDoor } from "./agentSeats.logic";

import type {
  AgentChatMember,
  AgentChatMessage,
  AgentChatRoom,
  AgentChatRoomContext,
  AgentChatSendInput,
  AgentChatSignalFilter,
  AgentChatSnapshot,
  AgentMemberStatus,
} from "./types";

const LIVE_ROOM_ID = "live";
const NEEDS_YOU_ROOM_ID = "needs-you";
/** The `from` the board records for messages a person sends from the chat. */
export const AGENT_CHAT_SELF_SENDER = "user";
const SILENT_AFTER_SEC = 300;

const RECENT_THREAD_WINDOW_MS = 24 * 60 * 60 * 1000;
const OPEN_BOARD_ALERT_WINDOW_MS = 6 * 60 * 60 * 1000;
const PHASE_SIGNAL_WINDOW_MS = 15 * 60 * 1000;
const MAX_MESSAGES = 400;
const MAX_BODY_CHARS = 600;
const SELF_MEMBER_ID = "self";
const URGENT_BOARD_KINDS: ReadonlySet<BoardEntryKind> = new Set(["blocker", "approval", "breaker"]);
const PING_TEXT = /^(?:alive|ping|pong|ok|okay|working|still working|heartbeat|busy|on it)[.!]*$/iu;

export interface AgentChatEnvironmentInfo {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isLocal: boolean;
  readonly connected?: boolean;
}

export interface AgentChatProjectionInput {
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly environments: ReadonlyArray<AgentChatEnvironmentInfo>;
  readonly boardEntries: ReadonlyArray<BoardEntry>;
  readonly boardHandoffs: ReadonlyArray<BoardHandoffMeta>;
  readonly telemetryByHost: ReadonlyArray<BoardHostTelemetry>;
  readonly nowMs: number;
  readonly boardConnected?: boolean;
}

/** Lowercase, dash-separated slug, so the same repository on two machines lands in one room. */
export function normalizeSlug(value: string): string {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function pathBasename(path: string): string {
  const parts = path.split(/[\\/]+/u).filter((part) => part.length > 0);
  return parts.at(-1) ?? path;
}

function projectSlugOf(project: Pick<EnvironmentProject, "workspaceRoot" | "title">) {
  return normalizeSlug(pathBasename(project.workspaceRoot)) || normalizeSlug(project.title);
}

function initialsOf(name: string): string {
  const words = name
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter((word) => word.length > 0);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
}

function parseTs(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  return Date.parse(value);
}

function truncate(text: string, max = MAX_BODY_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function formatTimeLabel(ts: string): string {
  const ms = parseTs(ts);
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function threadMemberId(environmentId: EnvironmentId, threadId: ThreadId | string): string {
  return `thread:${environmentId}:${threadId}`;
}

function boardMemberId(from: string): string {
  return `board:${normalizeSlug(from) || from}`;
}

function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash.toString(36).slice(-4).padStart(4, "0");
}

/**
 * Handles are derived from names, so the same agent name on two machines collides. Colliding
 * members take their host as a suffix, then a short id hash when the host does not separate them.
 * Every base handle stays reserved, a shared one included, so no other agent is ever handed it.
 */
function disambiguateMemberKeys(drafts: Iterable<{ member: AgentChatMember }>): void {
  const groups = new Map<string, Array<{ member: AgentChatMember }>>();
  for (const draft of drafts) {
    const key = draft.member.key.toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), draft]);
  }
  const taken = new Set(groups.keys());
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const ordered = group.toSorted((a, b) => a.member.id.localeCompare(b.member.id));
    const byHost = new Map<string, number>();
    for (const draft of ordered) {
      const host = normalizeSlug(draft.member.hostLabel);
      byHost.set(host, (byHost.get(host) ?? 0) + 1);
    }
    for (const draft of ordered) {
      const base = draft.member.key;
      const host = normalizeSlug(draft.member.hostLabel);
      let next =
        host.length > 0 && byHost.get(host) === 1
          ? `${base}-${host}`
          : `${base}-${shortHash(draft.member.id)}`;
      while (taken.has(next.toLowerCase())) next = `${next}-${shortHash(next)}`;
      taken.add(next.toLowerCase());
      draft.member = { ...draft.member, key: next, baseKey: base };
    }
  }
}

const MENTION_TOKEN = /(?:^|\s)@([\w.-]*\w)/gu;

export interface MentionResolution {
  readonly memberIds: ReadonlyArray<string>;
  /** Handles that name more than one agent and were not picked from the menu. */
  readonly ambiguousHandles: ReadonlyArray<string>;
}

/**
 * The agents a message's `@handles` name. A handle picked from the menu resolves to that agent;
 * a typed one resolves only when it names exactly one agent, and is reported as ambiguous
 * otherwise, so a shared name never fans out to several threads. A typed base handle that several
 * agents share is always ambiguous, even if some member's own handle happens to match it.
 */
export function resolveMentionHandles(
  text: string,
  members: ReadonlyArray<AgentChatMember>,
  picked: ReadonlyMap<string, string> = new Map(),
): MentionResolution {
  const memberIds = new Set<string>();
  const ambiguous = new Set<string>();
  const known = new Set(members.map((member) => member.id));
  for (const match of text.matchAll(MENTION_TOKEN)) {
    const handle = (match[1] ?? "").toLowerCase();
    if (handle.length === 0) continue;
    const pickedId = picked.get(handle);
    if (pickedId !== undefined && known.has(pickedId)) {
      memberIds.add(pickedId);
      continue;
    }
    // `baseKey` is set only on members whose name collided, so any match is a shared handle.
    if (members.some((member) => member.baseKey?.toLowerCase() === handle)) {
      ambiguous.add(handle);
      continue;
    }
    const exact = members.filter((member) => member.key.toLowerCase() === handle);
    if (exact.length === 1) memberIds.add(exact[0]!.id);
    else if (exact.length > 1) ambiguous.add(handle);
  }
  return { memberIds: [...memberIds], ambiguousHandles: [...ambiguous] };
}

function shellKey(environmentId: EnvironmentId, threadId: ThreadId | string): string {
  return `${environmentId}\u0000${threadId}`;
}

function isActiveRuntimeStatus(status: string | undefined): boolean {
  return (
    status === "preparing" ||
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

export function threadIsRunning(shell: EnvironmentThreadShell): boolean {
  return (
    (isActiveRuntimeStatus(shell.runtime?.status) && shell.blockedOnThreadWait !== true) ||
    shell.remoteWorking === true ||
    (shell.runningSubagentCount ?? 0) > 0
  );
}

function threadFailed(shell: EnvironmentThreadShell): boolean {
  return (
    shell.runtime?.status === "failed" ||
    (shell.latestRun?.status === "failed" &&
      !(
        isActiveRuntimeStatus(shell.runtime?.status) &&
        shell.runtime?.activeRunId &&
        shell.runtime.activeRunId !== shell.latestRun.runId
      ))
  );
}

function threadNeedsUserAction(shell: EnvironmentThreadShell): boolean {
  return shell.pendingBackgroundTasks.some((task) => task.needsUserAction === true);
}

/** Every reason a thread waits on a person: questions, approvals, sign-ins, failures. */
function threadNeedsYou(shell: EnvironmentThreadShell): boolean {
  return (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    (shell.pendingSubagentRequest ?? null) !== null ||
    threadNeedsUserAction(shell) ||
    threadFailed(shell)
  );
}

function isLiveShell(shell: EnvironmentThreadShell): boolean {
  return shell.archivedAt === null && shell.deletedAt === null && shell.lineage.sideChat !== true;
}

function isRosterShell(shell: EnvironmentThreadShell, nowMs: number): boolean {
  if (!isLiveShell(shell)) return false;
  if (threadIsRunning(shell) || threadNeedsYou(shell) || isFrontDoor(shell)) return true;
  const updated = parseTs(shell.updatedAt);
  return Number.isFinite(updated) && nowMs - updated <= RECENT_THREAD_WINDOW_MS;
}

function parentKeyOf(shell: EnvironmentThreadShell): string | null {
  if (shell.lineage.relationshipToParent === "subagent" && shell.lineage.parentThreadId !== null) {
    return shellKey(shell.environmentId, shell.lineage.parentThreadId);
  }
  if (shell.delegatedFrom) {
    return shellKey(shell.delegatedFrom.environmentId, shell.delegatedFrom.threadId);
  }
  return null;
}

function hasStructuredPayload(entry: BoardEntry): boolean {
  return (
    entry.pointer !== undefined ||
    entry.verifier !== undefined ||
    entry.audit !== undefined ||
    entry.breaker !== undefined ||
    entry.bestOfTwo !== undefined ||
    entry.handoff !== undefined ||
    entry.media !== undefined ||
    (entry.locks?.length ?? 0) > 0
  );
}

/**
 * A board entry is the user's own only when the server stamped it so. An agent can post with any
 * `from`, including "you" or "user", so the sender name never decides.
 */
function isSelfEntry(entry: Pick<BoardEntry, "authorKind">): boolean {
  return entry.authorKind === "user";
}

const BOARD_MESSAGE_PREFIX = "board:";
const THREAD_MESSAGE_PREFIX = "thread:";

/**
 * The id a board post stores in `replyTo` for a chat message: the raw board entry id, or a thread
 * message id as is. A raw entry id that itself starts like a chat message id keeps its prefix, so
 * a reader cannot mistake it for another message.
 */
export function boardReplyRef(messageId: string): string {
  if (!messageId.startsWith(BOARD_MESSAGE_PREFIX)) return messageId;
  const raw = messageId.slice(BOARD_MESSAGE_PREFIX.length);
  return raw.startsWith(BOARD_MESSAGE_PREFIX) || raw.startsWith(THREAD_MESSAGE_PREFIX)
    ? messageId
    : raw;
}

/**
 * The chat message id a stored `replyTo` points at. An exact message id wins, then a raw board
 * entry id (as the CLI and MCP post it), then the forms older clients wrote: every `board:`
 * stripped, or the prefix doubled. Ids are never stripped before the exact match, because a board
 * entry id may itself start with `board:` or `thread:`.
 */
export function canonicalReplyTarget(replyTo: string, knownIds: ReadonlySet<string>): string {
  if (knownIds.has(replyTo)) return replyTo;
  const raw = `${BOARD_MESSAGE_PREFIX}${replyTo}`;
  if (knownIds.has(raw)) return raw;
  let legacy = replyTo;
  while (legacy.startsWith(BOARD_MESSAGE_PREFIX)) {
    legacy = legacy.slice(BOARD_MESSAGE_PREFIX.length);
    const candidate = `${BOARD_MESSAGE_PREFIX}${legacy}`;
    if (knownIds.has(candidate)) return candidate;
  }
  return replyTo.startsWith(BOARD_MESSAGE_PREFIX) || replyTo.startsWith(THREAD_MESSAGE_PREFIX)
    ? replyTo
    : raw;
}

/** Tier for a delegated child, read from its model and title. */
export function inferChildTier(model: string, title: string): AgentOrgTier {
  const haystack = `${model} ${title}`.toLowerCase();
  if (/haiku|reader|scout/u.test(haystack)) return "reader";
  if (/gpt-6|\baudit|\bblind\b|\breview|\bjudge\b/u.test(haystack)) return "contractor";
  if (/opus|fable/u.test(haystack)) return "senior-lead";
  return "helper";
}

export function inferThreadTier(input: {
  readonly explicitTier: AgentOrgTier | undefined;
  readonly isChild: boolean;
  readonly childCount: number;
  readonly model: string;
  readonly title: string;
}): AgentOrgTier {
  if (input.explicitTier) return input.explicitTier;
  if (input.childCount >= 2) return input.isChild ? "sub-orch" : "chief-orch";
  if (input.isChild) return inferChildTier(input.model, input.title);
  return "solo";
}

function tierRoleLabel(tier: AgentOrgTier): string {
  switch (tier) {
    case "chief-orch":
      return m(msg("Chief orchestrator"));
    case "sub-orch":
      return m(msg("Sub-orchestrator"));
    case "senior-lead":
      return m(msg("Senior lead"));
    case "helper":
      return m(msg("Helper"));
    case "reader":
      return m(msg("Reader"));
    case "contractor":
      return m(msg("Contractor"));
    case "solo":
      return m(msg("Solo agent"));
  }
}

/**
 * Heartbeats, and bare status pings that repeat their sender's previous status or say only
 * "alive", fold away. A status with a payload, a lock or a blocker always shows.
 */
export function markRoutineHeartbeats(entries: ReadonlyArray<BoardEntry>): ReadonlySet<string> {
  const routine = new Set<string>();
  const lastStatusBySender = new Map<string, string>();
  for (const entry of entries) {
    if (entry.kind === "heartbeat") {
      routine.add(entry.id);
      continue;
    }
    if (entry.kind !== "status" || hasStructuredPayload(entry)) continue;
    const sender = normalizeSlug(entry.from);
    const text = entry.msg.trim().toLowerCase();
    if (PING_TEXT.test(text) || lastStatusBySender.get(sender) === text) routine.add(entry.id);
    lastStatusBySender.set(sender, text);
  }
  return routine;
}

export function inferSwarmPhase(input: {
  readonly activeMembers: ReadonlyArray<Pick<AgentChatMember, "tier">>;
  readonly recentKinds: ReadonlyArray<BoardEntryKind | AgentChatMessage["kind"]>;
}): SwarmPhase {
  if (input.activeMembers.length === 0) return "idle";
  const kinds = new Set(input.recentKinds);
  if (input.activeMembers.some((member) => member.tier === "contractor") || kinds.has("audit")) {
    return "audit";
  }
  if (kinds.has("verifier") || kinds.has("best-of-2") || kinds.has("handoff")) return "integrate";
  const readers = input.activeMembers.filter((member) => member.tier === "reader").length;
  const builders = input.activeMembers.filter(
    (member) =>
      member.tier === "senior-lead" ||
      member.tier === "helper" ||
      member.tier === "solo" ||
      member.tier === "sub-orch",
  ).length;
  return readers > builders ? "explore" : "build";
}

export function inferScaleMode(phase: SwarmPhase, activeCount: number): SwarmScaleMode {
  switch (phase) {
    case "explore":
      return "wide";
    case "build":
      return activeCount >= 8 ? "wide" : "balanced";
    case "integrate":
      return "narrow";
    case "audit":
    case "idle":
      return "surgical";
  }
}

function formatGb(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 10 ? gb.toFixed(0) : gb.toFixed(1);
}

/** The busiest host's memory and VRAM, as `used/total GB` with its name when there are several. */
export function formatHostPressure(telemetry: ReadonlyArray<BoardHostTelemetry>): {
  readonly memory: string | undefined;
  readonly vram: string | undefined;
} {
  const withMemory = telemetry.filter((host) => host.memoryTotalBytes > 0);
  const prefix = (host: BoardHostTelemetry) => (telemetry.length > 1 ? `${host.hostname} ` : "");
  const memoryHost = withMemory.toSorted(
    (a, b) => b.memoryUsedBytes / b.memoryTotalBytes - a.memoryUsedBytes / a.memoryTotalBytes,
  )[0];
  const withVram = telemetry.filter(
    (host) => host.gpuMemoryTotalMiB !== undefined && host.gpuMemoryTotalMiB > 0,
  );
  const vramHost = withVram.toSorted(
    (a, b) =>
      (b.gpuMemoryUsedMiB ?? 0) / (b.gpuMemoryTotalMiB ?? 1) -
      (a.gpuMemoryUsedMiB ?? 0) / (a.gpuMemoryTotalMiB ?? 1),
  )[0];
  return {
    memory: memoryHost
      ? `${prefix(memoryHost)}${formatGb(memoryHost.memoryUsedBytes)}/${formatGb(memoryHost.memoryTotalBytes)} GB`
      : undefined,
    vram: vramHost
      ? `${prefix(vramHost)}${formatGb((vramHost.gpuMemoryUsedMiB ?? 0) * 1024 ** 2)}/${formatGb((vramHost.gpuMemoryTotalMiB ?? 0) * 1024 ** 2)} GB`
      : undefined,
  };
}

/** Blockers, approvals and breakers from the last hours that nobody answered or closed. */
function openBoardAlerts(
  entries: ReadonlyArray<BoardEntry>,
  nowMs: number,
): ReadonlyArray<BoardEntry> {
  const messageIds = new Set(entries.map((entry) => `${BOARD_MESSAGE_PREFIX}${entry.id}`));
  const answered = new Set<string>();
  const lastDoneBySender = new Map<string, number>();
  for (const entry of entries) {
    if (entry.replyTo) answered.add(canonicalReplyTarget(entry.replyTo, messageIds));
    if (entry.kind === "done") {
      const key = `${entry.mission}\u0000${normalizeSlug(entry.from)}`;
      lastDoneBySender.set(key, Math.max(lastDoneBySender.get(key) ?? 0, parseTs(entry.ts)));
    }
  }
  return entries.filter((entry) => {
    if (!URGENT_BOARD_KINDS.has(entry.kind) || answered.has(`${BOARD_MESSAGE_PREFIX}${entry.id}`)) {
      return false;
    }
    const ts = parseTs(entry.ts);
    if (!Number.isFinite(ts) || nowMs - ts > OPEN_BOARD_ALERT_WINDOW_MS) return false;
    const done = lastDoneBySender.get(`${entry.mission}\u0000${normalizeSlug(entry.from)}`);
    return done === undefined || done < ts;
  });
}

function dedupeBoardEntries(entries: ReadonlyArray<BoardEntry>): ReadonlyArray<BoardEntry> {
  const byId = new Map<string, BoardEntry>();
  for (const entry of entries) byId.set(entry.id, entry);
  return [...byId.values()].toSorted(
    (a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id),
  );
}

interface MemberDraft {
  member: AgentChatMember;
  projectRoomId: string | undefined;
  swarmRoomIds: Set<string>;
  lastActivityMs: number;
  unread: boolean;
}

interface ProjectRoomDraft {
  readonly id: string;
  readonly slug: string;
  label: string;
  memberIds: Set<string>;
  lastActivityMs: number;
}

interface SwarmRoomDraft {
  readonly id: string;
  readonly label: string;
  readonly parentRoomId: string | undefined;
  readonly projectSlug: string | undefined;
  readonly memberIds: Set<string>;
}

export function buildAgentChatSnapshot(input: AgentChatProjectionInput): AgentChatSnapshot {
  const { nowMs } = input;
  const environmentById = new Map(input.environments.map((env) => [env.environmentId, env]));
  const boardEntries = dedupeBoardEntries(input.boardEntries);
  const routineIds = markRoutineHeartbeats(boardEntries);

  // Projects: one room per normalized slug, across every machine that has the repository open.
  const projectRooms = new Map<string, ProjectRoomDraft>();
  const slugByProjectKey = new Map<string, string>();
  const ensureProjectRoom = (slug: string, label: string) => {
    let room = projectRooms.get(slug);
    if (!room) {
      room = { id: `project:${slug}`, slug, label, memberIds: new Set(), lastActivityMs: 0 };
      projectRooms.set(slug, room);
    }
    return room;
  };
  const projectTitleBySlug = new Map<string, string>();
  for (const project of input.projects) {
    if (project.archivedAt) continue;
    const slug = projectSlugOf(project);
    if (!slug) continue;
    slugByProjectKey.set(shellKey(project.environmentId, project.id), slug);
    if (!projectTitleBySlug.has(slug)) projectTitleBySlug.set(slug, project.title);
  }

  // Threads and their lineage.
  const liveShells = input.shells.filter(isLiveShell);
  const shellByKey = new Map(
    liveShells.map((shell) => [shellKey(shell.environmentId, shell.id), shell]),
  );
  const childrenByParent = new Map<string, Array<EnvironmentThreadShell>>();
  for (const shell of liveShells) {
    const parent = parentKeyOf(shell);
    if (parent === null) continue;
    const list = childrenByParent.get(parent) ?? [];
    list.push(shell);
    childrenByParent.set(parent, list);
  }
  const rosterShells = liveShells.filter((shell) => isRosterShell(shell, nowMs));

  // Board facts per thread and per sender.
  const envSenderKey = (environmentId: EnvironmentId, sender: string): string =>
    `${environmentId}\u0000${sender}`;
  const recordUnique = (map: Map<string, string | null>, key: string, value: string): void => {
    const existing = map.get(key);
    if (existing === undefined) map.set(key, value);
    else if (existing !== value) map.set(key, null);
  };
  const latestBoardByThread = new Map<string, BoardEntry>();
  const latestBoardBySender = new Map<string, BoardEntry>();
  const latestBoardByEnvSender = new Map<string, BoardEntry>();
  const latestTierByThread = new Map<string, AgentOrgTier>();
  const latestTierBySender = new Map<string, AgentOrgTier>();
  const latestTierByEnvSender = new Map<string, AgentOrgTier>();
  const latestVerifierByMember = new Map<string, number>();
  const breakersByAgent = new Map<string, BoardEntry>();
  const threadIdToShellKey = new Map<string, string | null>();
  for (const shell of liveShells) {
    recordUnique(threadIdToShellKey, shell.id, shellKey(shell.environmentId, shell.id));
  }
  const isAmbiguousUnscopedThread = (entry: BoardEntry): boolean =>
    entry.threadId !== undefined &&
    entry.environmentId === undefined &&
    threadIdToShellKey.get(entry.threadId) === null;
  const shellKeyOfEntry = (entry: BoardEntry): string | undefined => {
    if (!entry.threadId) return undefined;
    if (entry.environmentId) return shellKey(entry.environmentId, entry.threadId);
    return threadIdToShellKey.get(entry.threadId) ?? undefined;
  };
  for (const entry of boardEntries) {
    const sender = normalizeSlug(entry.from);
    const key = shellKeyOfEntry(entry);
    if (key) {
      latestBoardByThread.set(key, entry);
      if (entry.tier) latestTierByThread.set(key, entry.tier);
    }
    latestBoardBySender.set(sender, entry);
    if (entry.tier) latestTierBySender.set(sender, entry.tier);
    if (entry.environmentId) {
      const scoped = envSenderKey(entry.environmentId, sender);
      latestBoardByEnvSender.set(scoped, entry);
      if (entry.tier) latestTierByEnvSender.set(scoped, entry.tier);
    }
    if (entry.verifier) latestVerifierByMember.set(key ?? sender, entry.verifier.exitCode);
    if (entry.breaker)
      breakersByAgent.set(normalizeSlug(entry.breaker.agentRef ?? entry.from), entry);
  }

  // Members from threads.
  const drafts = new Map<string, MemberDraft>();
  const memberIdByShellKey = new Map<string, string>();
  const memberIdByEnvSender = new Map<string, string | null>();
  const memberIdBySender = new Map<string, string | null>();
  const recordMemberSender = (
    sender: string,
    memberId: string,
    environmentId: EnvironmentId | undefined,
  ): void => {
    if (sender.length === 0) return;
    recordUnique(memberIdBySender, sender, memberId);
    if (environmentId) {
      recordUnique(memberIdByEnvSender, envSenderKey(environmentId, sender), memberId);
    }
  };
  for (const shell of rosterShells) {
    const key = shellKey(shell.environmentId, shell.id);
    const environment = environmentById.get(shell.environmentId);
    const children = childrenByParent.get(key) ?? [];
    const isChild = parentKeyOf(shell) !== null;
    const model = shell.modelSelection.model;
    const tier = inferThreadTier({
      explicitTier: latestTierByThread.get(key),
      isChild,
      childCount: children.length,
      model,
      title: shell.title,
    });
    const latestBoard = latestBoardByThread.get(key);
    const updatedMs = Math.max(parseTs(shell.updatedAt) || 0, parseTs(latestBoard?.ts) || 0);
    const pending = shell.source.pendingRuntimeRequest;
    const pendingUserInputId = pending?.kind === "user_input" ? pending.id : null;
    const pendingApprovalId =
      pending && pending.kind !== "user_input" && pending.kind !== "auth_refresh"
        ? pending.id
        : null;
    const failed = threadFailed(shell);
    const running = threadIsRunning(shell);
    const needsAttention = threadNeedsYou(shell);
    const status: AgentMemberStatus = failed
      ? "failed"
      : needsAttention
        ? "waiting"
        : running
          ? "running"
          : shell.latestRun?.status === "interrupted"
            ? "interrupted"
            : "done";
    const id = threadMemberId(shell.environmentId, shell.id);
    const nameKey = normalizeSlug(latestBoard?.from ?? shell.title) || id;
    const breaker = breakersByAgent.get(nameKey) ?? breakersByAgent.get(normalizeSlug(shell.title));
    const activityStartedMs = parseTs(shell.runtime?.activityStartedAt ?? null);
    const runtimeUsedMin =
      running && Number.isFinite(activityStartedMs)
        ? Math.max(0, Math.floor((nowMs - activityStartedMs) / 60_000))
        : undefined;
    const member: AgentChatMember = {
      id,
      key: nameKey,
      name: shell.title,
      initials: initialsOf(shell.title),
      tier,
      roleLabel: tierRoleLabel(tier),
      model,
      providerInstanceId: shell.modelSelection.instanceId,
      hostLabel: environment?.label ?? latestBoard?.host ?? "",
      projectId: shell.projectId,
      environmentId: shell.environmentId,
      threadId: shell.id,
      projectSlug: slugByProjectKey.get(shellKey(shell.environmentId, shell.projectId)),
      branch: shell.branch ?? undefined,
      worktreePath: shell.worktreePath ?? undefined,
      status,
      needsAttention,
      isContractor: tier === "contractor",
      isRemote: environment ? !environment.isLocal : false,
      lastSyncAgoSec: updatedMs > 0 ? Math.max(0, Math.floor((nowMs - updatedMs) / 1000)) : null,
      runtimeUsedMin,
      runtimeCapMin: breaker?.breaker?.kind === "runtime-cap" ? breaker.breaker.limit : undefined,
      contextUsedK: breaker?.breaker?.kind === "context-cap" ? breaker.breaker.current : undefined,
      contextLimitK: breaker?.breaker?.kind === "context-cap" ? breaker.breaker.limit : undefined,
      locks: latestBoard?.locks ?? [],
      currentGoal: shell.goal?.objective ?? undefined,
      latestError: failed ? shell.runtime?.lastError?.trim() || null : null,
      activeRunId: shell.runtime?.activeRunId ?? null,
      activeSubagentId: null,
      pendingApprovalId,
      pendingApprovalSummary: pendingApprovalId ? m(msg("Waiting for your approval")) : null,
      pendingUserInputId,
      pendingUserInputQuestion: pendingUserInputId ? m(msg("Has a question for you")) : null,
      latestCheckExitCode: latestVerifierByMember.get(key) ?? null,
    };
    const visited = parseTs(shell.lastVisitedAt ?? null);
    drafts.set(id, {
      member,
      projectRoomId: undefined,
      swarmRoomIds: new Set(),
      lastActivityMs: updatedMs,
      unread: Number.isFinite(visited) && updatedMs > visited,
    });
    memberIdByShellKey.set(key, id);
    if (latestBoard) recordMemberSender(normalizeSlug(latestBoard.from), id, shell.environmentId);
  }

  for (const entry of boardEntries) {
    if (isSelfEntry(entry)) continue;
    const threadKey = shellKeyOfEntry(entry);
    if (!threadKey) continue;
    const memberId = memberIdByShellKey.get(threadKey);
    if (!memberId) continue;
    const shell = shellByKey.get(threadKey);
    recordMemberSender(
      normalizeSlug(entry.from),
      memberId,
      shell?.environmentId ?? entry.environmentId,
    );
  }

  // Members that only post to the board.
  const retiredAgents = new Set(
    [
      ...input.boardHandoffs,
      ...boardEntries.flatMap((entry) => (entry.handoff ? [entry.handoff] : [])),
    ].map((handoff) => normalizeSlug(handoff.retiredAgent)),
  );
  const openAlerts = openBoardAlerts(boardEntries, nowMs);
  const hasScopedMember = (entry: BoardEntry, sender: string): boolean => {
    if (entry.environmentId) {
      const byEnv = memberIdByEnvSender.get(envSenderKey(entry.environmentId, sender));
      if (byEnv !== undefined) return true;
      const fallback = memberIdBySender.get(sender);
      return (
        fallback !== undefined &&
        fallback !== null &&
        drafts.get(fallback)?.member.environmentId === undefined
      );
    }
    return memberIdBySender.has(sender);
  };
  for (const entry of boardEntries) {
    if (isSelfEntry(entry)) continue;
    const sender = normalizeSlug(entry.from);
    const threadKey = shellKeyOfEntry(entry);
    if (threadKey && memberIdByShellKey.has(threadKey)) continue;
    if (isAmbiguousUnscopedThread(entry) || hasScopedMember(entry, sender)) continue;
    const scopedKey = entry.environmentId ? envSenderKey(entry.environmentId, sender) : undefined;
    const latest =
      (scopedKey ? latestBoardByEnvSender.get(scopedKey) : undefined) ??
      latestBoardBySender.get(sender) ??
      entry;
    const tier =
      (scopedKey ? latestTierByEnvSender.get(scopedKey) : undefined) ??
      latestTierBySender.get(sender) ??
      inferBoardTier(entry.from, latest.model ?? "");
    const lastMs = parseTs(latest.ts) || 0;
    const ageSec = lastMs > 0 ? Math.max(0, Math.floor((nowMs - lastMs) / 1000)) : null;
    const retired = retiredAgents.has(sender);
    const needsAttention = openAlerts.some((alert) => {
      if (normalizeSlug(alert.from) !== sender) return false;
      const alertKey = shellKeyOfEntry(alert);
      if (alertKey && memberIdByShellKey.has(alertKey)) return false;
      if (isAmbiguousUnscopedThread(alert)) return false;
      if (alert.environmentId && latest.environmentId) {
        return alert.environmentId === latest.environmentId;
      }
      return true;
    });
    const status: AgentMemberStatus = retired
      ? "retired"
      : needsAttention
        ? "waiting"
        : latest.kind === "done"
          ? "done"
          : ageSec !== null && ageSec * 1000 <= RECENT_THREAD_WINDOW_MS
            ? "running"
            : "done";
    const environment = latest.environmentId
      ? environmentById.get(latest.environmentId)
      : undefined;
    const breaker = breakersByAgent.get(sender);
    const id = boardMemberId(entry.from);
    const member: AgentChatMember = {
      id,
      key: sender || id,
      name: entry.from,
      initials: initialsOf(entry.from),
      tier,
      roleLabel: tierRoleLabel(tier),
      model: latest.model ?? "",
      hostLabel: environment?.label ?? latest.host,
      environmentId: latest.environmentId,
      projectSlug: normalizeSlug(latest.projectSlug ?? latest.mission) || undefined,
      status,
      needsAttention,
      isContractor: tier === "contractor",
      isRemote: environment ? !environment.isLocal : false,
      lastSyncAgoSec: ageSec,
      runtimeCapMin: breaker?.breaker?.kind === "runtime-cap" ? breaker.breaker.limit : undefined,
      contextUsedK: breaker?.breaker?.kind === "context-cap" ? breaker.breaker.current : undefined,
      contextLimitK: breaker?.breaker?.kind === "context-cap" ? breaker.breaker.limit : undefined,
      locks: latest.locks ?? [],
      latestError: null,
      latestCheckExitCode: latestVerifierByMember.get(sender) ?? null,
    };
    if (!drafts.has(id)) {
      drafts.set(id, {
        member,
        projectRoomId: undefined,
        swarmRoomIds: new Set(),
        lastActivityMs: lastMs,
        unread: false,
      });
    }
    recordMemberSender(sender, id, latest.environmentId);
    if (entry.environmentId && entry.environmentId !== latest.environmentId) {
      recordMemberSender(sender, id, entry.environmentId);
    }
  }

  const memberIdOfEntry = (entry: BoardEntry): string | undefined => {
    if (isSelfEntry(entry)) return undefined;
    const key = shellKeyOfEntry(entry);
    if (key && memberIdByShellKey.has(key)) return memberIdByShellKey.get(key);
    if (isAmbiguousUnscopedThread(entry)) return undefined;
    const sender = normalizeSlug(entry.from);
    if (entry.environmentId) {
      const byEnv = memberIdByEnvSender.get(envSenderKey(entry.environmentId, sender));
      if (byEnv !== undefined) return byEnv ?? undefined;
      const fallback = memberIdBySender.get(sender);
      return fallback !== undefined &&
        fallback !== null &&
        drafts.get(fallback)?.member.environmentId === undefined
        ? fallback
        : undefined;
    }
    return memberIdBySender.get(sender) ?? undefined;
  };

  for (const entry of boardEntries) {
    const slug = normalizeSlug(entry.projectSlug ?? entry.mission);
    if (slug && !projectTitleBySlug.has(slug)) projectTitleBySlug.set(slug, entry.mission);
  }

  // Project rooms for every member.
  for (const draft of drafts.values()) {
    const { member } = draft;
    let slug = member.projectSlug;
    if (member.threadId && !slug) {
      const shell = shellByKey.get(shellKey(member.environmentId!, member.threadId));
      slug = shell ? normalizeSlug(shell.worktreePath ? pathBasename(shell.worktreePath) : "") : "";
    }
    if (!slug) continue;
    const room = ensureProjectRoom(slug, projectTitleBySlug.get(slug) ?? slug);
    room.memberIds.add(member.id);
    room.lastActivityMs = Math.max(room.lastActivityMs, draft.lastActivityMs);
    draft.projectRoomId = room.id;
  }
  // Board missions that match no open project still get a room.
  for (const entry of boardEntries) {
    const slug = normalizeSlug(entry.projectSlug ?? entry.mission);
    if (!slug) continue;
    const room = ensureProjectRoom(slug, projectTitleBySlug.get(slug) ?? slug);
    room.lastActivityMs = Math.max(room.lastActivityMs, parseTs(entry.ts) || 0);
    const memberId = memberIdOfEntry(entry);
    if (memberId) room.memberIds.add(memberId);
  }

  // Swarm rooms: thread groups, roots with two or more delegated children, multi-agent missions.
  const swarmRooms = new Map<string, SwarmRoomDraft>();
  const addSwarm = (
    id: string,
    label: string,
    projectSlug: string | undefined,
    memberIds: Iterable<string>,
  ) => {
    let room = swarmRooms.get(id);
    if (!room) {
      room = {
        id,
        label,
        projectSlug,
        parentRoomId: projectSlug ? `project:${projectSlug}` : undefined,
        memberIds: new Set(),
      };
      swarmRooms.set(id, room);
    }
    for (const memberId of memberIds) {
      room.memberIds.add(memberId);
      drafts.get(memberId)?.swarmRoomIds.add(id);
    }
  };
  for (const shell of rosterShells) {
    if (!shell.group) continue;
    const memberId = memberIdByShellKey.get(shellKey(shell.environmentId, shell.id));
    if (!memberId) continue;
    addSwarm(
      `swarm:${shell.group.id}`,
      shell.group.name,
      drafts.get(memberId)?.member.projectSlug,
      [memberId],
    );
  }
  for (const shell of rosterShells) {
    const key = shellKey(shell.environmentId, shell.id);
    if (parentKeyOf(shell) !== null || (childrenByParent.get(key)?.length ?? 0) < 2) continue;
    const descendants: Array<string> = [];
    const queue = [key];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (seen.has(next)) continue;
      seen.add(next);
      const memberId = memberIdByShellKey.get(next);
      if (memberId) descendants.push(memberId);
      for (const child of childrenByParent.get(next) ?? []) {
        queue.push(shellKey(child.environmentId, child.id));
      }
    }
    const rootMember = drafts.get(memberIdByShellKey.get(key) ?? "");
    addSwarm(`swarm:${shell.id}`, shell.title, rootMember?.member.projectSlug, descendants);
  }
  const missionSenders = new Map<
    string,
    { label: string; slug: string; senders: Set<string>; tiered: boolean }
  >();
  for (const entry of boardEntries) {
    const memberId = memberIdOfEntry(entry);
    if (!memberId) continue;
    const missionSlug = normalizeSlug(entry.mission);
    if (!missionSlug) continue;
    const bucket = missionSenders.get(missionSlug) ?? {
      label: entry.mission,
      slug: normalizeSlug(entry.projectSlug ?? entry.mission),
      senders: new Set<string>(),
      tiered: false,
    };
    bucket.senders.add(memberId);
    bucket.tiered ||= entry.tier !== undefined;
    missionSenders.set(missionSlug, bucket);
  }
  for (const [missionSlug, bucket] of missionSenders) {
    if (bucket.senders.size < 2 || !bucket.tiered) continue;
    addSwarm(`swarm:${missionSlug}`, bucket.label, bucket.slug || undefined, bucket.senders);
  }

  disambiguateMemberKeys(drafts.values());
  const members = new Map<string, AgentChatMember>();
  for (const [id, draft] of drafts) members.set(id, draft.member);

  const messages: Array<AgentChatMessage> = [];
  const roomIdsForMember = (memberId: string | undefined, extra: ReadonlyArray<string>) => {
    const ids = new Set<string>([LIVE_ROOM_ID, ...extra]);
    const draft = memberId ? drafts.get(memberId) : undefined;
    if (draft?.projectRoomId) ids.add(draft.projectRoomId);
    for (const swarmId of draft?.swarmRoomIds ?? []) ids.add(swarmId);
    if (memberId) ids.add(`dm:${memberId}`);
    return [...ids];
  };
  const selfName = m(msg("You"));
  const selfFields = () => ({
    senderId: SELF_MEMBER_ID,
    senderName: selfName,
    senderInitials: initialsOf(selfName),
    senderTier: "solo" as const,
    senderRoleLabel: "",
    hostLabel: "",
    isSelf: true,
    isContractor: false,
  });
  const senderFields = (memberId: string | undefined) => {
    const member = memberId ? members.get(memberId) : undefined;
    if (!member) return selfFields();
    return {
      senderId: member.id,
      senderName: member.name,
      senderInitials: member.initials,
      senderTier: member.tier,
      senderRoleLabel: member.roleLabel,
      hostLabel: member.hostLabel,
      isSelf: false,
      isContractor: member.isContractor,
    };
  };

  for (const shell of rosterShells) {
    const key = shellKey(shell.environmentId, shell.id);
    const memberId = memberIdByShellKey.get(key)!;
    const member = members.get(memberId)!;
    const base = {
      projectSlug: member.projectSlug,
      environmentId: shell.environmentId,
      threadId: shell.id,
      isRoutineHeartbeat: false,
      replyCount: 0,
    };
    const latest = shell.source.latestVisibleMessage;
    if (latest && latest.text.trim().length > 0) {
      const ts = DateTime.formatIso(latest.updatedAt);
      const fromUser = latest.role === "user";
      messages.push({
        ...base,
        ...senderFields(fromUser ? undefined : memberId),
        id: `thread:${shell.environmentId}:${shell.id}:message:${latest.id}`,
        ts,
        timeLabel: formatTimeLabel(ts),
        roomIds: roomIdsForMember(memberId, []),
        kind: "thread-turn",
        body: truncate(latest.text),
        routeNote: fromUser ? member.name : undefined,
      });
    }
    if (threadFailed(shell)) {
      const errorText = shell.runtime?.lastError?.trim() ?? "";
      const errorTs =
        shell.runtime?.status === "failed"
          ? shell.runtime.updatedAt
          : (shell.latestRun?.completedAt ?? shell.runtime?.updatedAt ?? shell.updatedAt);
      messages.push({
        ...base,
        ...senderFields(memberId),
        id: `thread:${shell.environmentId}:${shell.id}:error`,
        ts: errorTs,
        timeLabel: formatTimeLabel(errorTs),
        roomIds: roomIdsForMember(memberId, [NEEDS_YOU_ROOM_ID]),
        kind: "thread-error",
        body: errorText.length > 0 ? truncate(errorText) : m(msg("Run failed")),
      });
    }
    const pending = shell.source.pendingRuntimeRequest;
    if (pending && (member.pendingApprovalId || member.pendingUserInputId)) {
      const isInput = pending.kind === "user_input";
      const ts = DateTime.formatIso(pending.createdAt);
      const summary = isInput ? member.pendingUserInputQuestion! : member.pendingApprovalSummary!;
      messages.push({
        ...base,
        ...senderFields(memberId),
        id: `thread:${shell.environmentId}:${shell.id}:request:${pending.id}`,
        ts,
        timeLabel: formatTimeLabel(ts),
        roomIds: roomIdsForMember(memberId, [NEEDS_YOU_ROOM_ID]),
        kind: isInput ? "user-input-request" : "approval-request",
        body: summary,
        approvalAction: {
          environmentId: shell.environmentId,
          threadId: shell.id,
          requestId: pending.id,
          kind: isInput ? "user-input" : "approval",
          summary,
        },
      });
    } else if (
      (shell.hasPendingApprovals ||
        shell.hasPendingUserInput ||
        threadNeedsUserAction(shell) ||
        (shell.pendingSubagentRequest ?? null) !== null) &&
      !threadFailed(shell)
    ) {
      messages.push({
        ...base,
        ...senderFields(memberId),
        id: `thread:${shell.environmentId}:${shell.id}:waiting`,
        ts: shell.pendingUserInputAt ?? shell.updatedAt,
        timeLabel: formatTimeLabel(shell.pendingUserInputAt ?? shell.updatedAt),
        roomIds: roomIdsForMember(memberId, [NEEDS_YOU_ROOM_ID]),
        kind: shell.hasPendingApprovals ? "approval-request" : "user-input-request",
        body: shell.hasPendingApprovals
          ? m(msg("Waiting for your approval"))
          : m(msg("Waiting on you to continue")),
        // The shell says an approval waits but not what it runs: review it in the thread.
        ...(shell.hasPendingApprovals
          ? {
              approvalAction: {
                environmentId: shell.environmentId,
                threadId: shell.id,
                requestId: "",
                kind: "approval" as const,
                summary: m(msg("Waiting for your approval")),
              },
            }
          : {}),
      });
    }
    const pullRequest = shell.pullRequests.at(-1);
    if (pullRequest) {
      messages.push({
        ...base,
        ...senderFields(memberId),
        id: `thread:${shell.environmentId}:${shell.id}:pr:${pullRequest.repository}#${pullRequest.number}`,
        ts: pullRequest.linkedAt,
        timeLabel: formatTimeLabel(pullRequest.linkedAt),
        roomIds: roomIdsForMember(memberId, []),
        kind: "pointer",
        body: m(
          msg`Pull request #${{ number: pullRequest.number }} in ${{ repository: pullRequest.repository }}`,
        ),
        pointer: {
          title: `${pullRequest.repository}#${pullRequest.number}`,
          summaryLines: [],
          path: pullRequest.url,
        },
      });
    }
  }

  const openAlertIds = new Set(openAlerts.map((entry) => entry.id));
  const knownRoomIds = new Set<string>([
    ...[...projectRooms.values()].map((room) => room.id),
    ...swarmRooms.keys(),
    ...[...drafts.keys()].map((id) => `dm:${id}`),
  ]);
  for (const entry of boardEntries) {
    const memberId = memberIdOfEntry(entry);
    const extra: Array<string> = [];
    const slug = normalizeSlug(entry.projectSlug ?? entry.mission);
    if (slug) extra.push(`project:${slug}`);
    const missionSwarm = `swarm:${normalizeSlug(entry.mission)}`;
    if (swarmRooms.has(missionSwarm)) extra.push(missionSwarm);
    if (entry.room && knownRoomIds.has(entry.room)) extra.push(entry.room);
    if (openAlertIds.has(entry.id)) extra.push(NEEDS_YOU_ROOM_ID);
    const shellKeyForEntry = shellKeyOfEntry(entry);
    const shell = shellKeyForEntry ? shellByKey.get(shellKeyForEntry) : undefined;
    const self = isSelfEntry(entry);
    messages.push({
      ...(self
        ? selfFields()
        : memberId !== undefined
          ? senderFields(memberId)
          : {
              senderId: boardMemberId(entry.from),
              senderName: entry.from,
              senderInitials: initialsOf(entry.from),
              senderTier: "solo" as const,
              senderRoleLabel: "",
              hostLabel: entry.host,
              isSelf: false,
              isContractor: false,
            }),
      id: `${BOARD_MESSAGE_PREFIX}${entry.id}`,
      ts: entry.ts,
      timeLabel: formatTimeLabel(entry.ts),
      roomIds: memberId ? roomIdsForMember(memberId, extra) : [LIVE_ROOM_ID, ...new Set(extra)],
      projectSlug: slug || undefined,
      mission: entry.mission,
      isRoutineHeartbeat: routineIds.has(entry.id),
      kind: entry.kind,
      body: entry.msg,
      replyTo: entry.replyTo,
      replyCount: 0,
      environmentId: shell?.environmentId ?? entry.environmentId,
      threadId: shell?.id,
      pointer: entry.pointer,
      verifier: entry.verifier,
      audit: entry.audit,
      breaker: entry.breaker,
      bestOfTwo: entry.bestOfTwo,
      handoff: entry.handoff,
      media: entry.media,
    });
  }

  // Replies resolve against every message id at once, so an exact id always wins over a rewrite.
  const knownMessageIds = new Set(messages.map((message) => message.id));
  for (const [index, message] of messages.entries()) {
    if (message.replyTo) {
      messages[index] = {
        ...message,
        replyTo: canonicalReplyTarget(message.replyTo, knownMessageIds),
      };
    }
  }
  messages.sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
  const replyCounts = new Map<string, number>();
  for (const message of messages) {
    if (message.replyTo)
      replyCounts.set(message.replyTo, (replyCounts.get(message.replyTo) ?? 0) + 1);
  }
  const trimmed = messages
    .slice(-MAX_MESSAGES)
    .map((message) =>
      replyCounts.has(message.id)
        ? { ...message, replyCount: replyCounts.get(message.id)! }
        : message,
    );
  const foldedHeartbeats = trimmed.filter((message) => message.isRoutineHeartbeat);

  const allMembers = [...members.values()];
  const activeMembers = allMembers.filter((member) => member.status === "running");
  const needsYouMembers = allMembers.filter((member) => member.needsAttention);
  const threadNeedsYouCount = needsYouMembers.filter(
    (member) => member.threadId !== undefined,
  ).length;
  const needsYouCount = threadNeedsYouCount + openAlerts.length;
  const countIn = (memberIds: Iterable<string>) => {
    let active = 0;
    let urgent = 0;
    let threadUrgent = 0;
    let unread = 0;
    for (const memberId of memberIds) {
      const draft = drafts.get(memberId);
      if (!draft) continue;
      if (draft.member.status === "running") active += 1;
      if (draft.member.needsAttention) {
        urgent += 1;
        if (draft.member.threadId !== undefined) threadUrgent += 1;
      }
      if (draft.unread) unread += 1;
    }
    return { active, urgent, threadUrgent, unread };
  };

  const rooms: Array<AgentChatRoom> = [];
  const connectedHosts = Array.from(environmentById.values())
    .filter((env) => env.connected !== false)
    .map((env) => env.label);
  const hosts = connectedHosts.length;
  const liveCounts = countIn(drafts.keys());
  rooms.push({
    id: LIVE_ROOM_ID,
    kind: "live",
    label: m(msg("live")),
    subtitle: m(
      msg`${{ count: activeMembers.length }} active across ${plural(
        { hosts },
        { one: part`${{ hosts }} host`, other: part`${{ hosts }} hosts` },
      )}`,
    ),
    unreadCount: liveCounts.unread,
    urgentCount: needsYouCount,
    activeCount: activeMembers.length,
    memberIds: [...drafts.keys()],
  });
  rooms.push({
    id: NEEDS_YOU_ROOM_ID,
    kind: "needs-you",
    label: m(msg("needs-you")),
    subtitle:
      needsYouCount === 0
        ? m(msg("Nothing is waiting on you"))
        : m(msg`${{ count: needsYouCount }} waiting on you`),
    unreadCount: 0,
    urgentCount: needsYouCount,
    activeCount: 0,
    memberIds: [
      ...new Set([
        ...needsYouMembers.map((member) => member.id),
        ...openAlerts.flatMap((entry) => memberIdOfEntry(entry) ?? []),
      ]),
    ],
  });

  const orderedProjects = [...projectRooms.values()].toSorted(
    (a, b) => b.lastActivityMs - a.lastActivityMs || a.label.localeCompare(b.label),
  );
  const swarmsByParent = new Map<string | undefined, Array<SwarmRoomDraft>>();
  for (const swarm of swarmRooms.values()) {
    const parent =
      swarm.parentRoomId && projectRooms.has(swarm.projectSlug ?? "")
        ? swarm.parentRoomId
        : undefined;
    const list = swarmsByParent.get(parent) ?? [];
    list.push(swarm);
    swarmsByParent.set(parent, list);
  }
  const pushSwarm = (swarm: SwarmRoomDraft) => {
    const counts = countIn(swarm.memberIds);
    rooms.push({
      id: swarm.id,
      kind: "swarm",
      label: swarm.label,
      subtitle: m(msg`${{ count: swarm.memberIds.size }} agents`),
      projectSlug: swarm.projectSlug,
      parentRoomId: swarm.parentRoomId,
      unreadCount: counts.unread,
      urgentCount: counts.urgent,
      activeCount: counts.active,
      memberIds: [...swarm.memberIds],
      isNested: true,
    });
  };
  for (const project of orderedProjects) {
    const counts = countIn(project.memberIds);
    rooms.push({
      id: project.id,
      kind: "project",
      label: project.label,
      subtitle: m(
        msg`${{ count: project.memberIds.size }} agents, ${{ active: counts.active }} active`,
      ),
      projectSlug: project.slug,
      unreadCount: counts.unread,
      urgentCount:
        counts.threadUrgent +
        openAlerts.filter(
          (entry) => normalizeSlug(entry.projectSlug ?? entry.mission) === project.slug,
        ).length,
      activeCount: counts.active,
      memberIds: [...project.memberIds],
    });
    for (const swarm of swarmsByParent.get(project.id) ?? []) pushSwarm(swarm);
  }
  for (const swarm of swarmsByParent.get(undefined) ?? []) pushSwarm(swarm);

  const dmDrafts = [...drafts.values()]
    .filter((draft) => draft.member.status !== "retired")
    .toSorted(
      (a, b) => b.lastActivityMs - a.lastActivityMs || a.member.name.localeCompare(b.member.name),
    );
  for (const draft of dmDrafts) {
    const { member } = draft;
    rooms.push({
      id: `dm:${member.id}`,
      kind: "dm",
      label: member.name,
      subtitle: [member.roleLabel, member.hostLabel].filter((part) => part.length > 0).join(" · "),
      projectSlug: member.projectSlug,
      memberKey: member.key,
      unreadCount: draft.unread ? 1 : 0,
      urgentCount: member.needsAttention ? 1 : 0,
      activeCount: member.status === "running" ? 1 : 0,
      memberIds: [member.id],
    });
  }

  const recentKinds = trimmed
    .filter((message) => nowMs - (parseTs(message.ts) || 0) <= PHASE_SIGNAL_WINDOW_MS)
    .map((message) => message.kind);
  const phase = inferSwarmPhase({ activeMembers, recentKinds });
  const pressure = formatHostPressure(input.telemetryByHost);
  const handoffKeys = new Set<string>();
  const retiredHandoffs: Array<BoardHandoffMeta> = [];
  for (const handoff of [
    ...input.boardHandoffs,
    ...boardEntries.flatMap((entry) => (entry.handoff ? [entry.handoff] : [])),
  ]) {
    const key = `${handoff.retiredAgent}\u0000${handoff.handoffPath}`;
    if (handoffKeys.has(key)) continue;
    handoffKeys.add(key);
    retiredHandoffs.push(handoff);
  }
  const capAlerts: Array<{ memberId: string; name: string; label: string }> = [];
  for (const entry of openAlerts) {
    if (!entry.breaker) continue;
    const memberId = memberIdOfEntry(entry) ?? boardMemberId(entry.from);
    capAlerts.push({
      memberId,
      name: members.get(memberId)?.name ?? entry.breaker.agentRef ?? entry.from,
      label:
        entry.breaker.summary ||
        `${entry.breaker.current}/${entry.breaker.limit} ${entry.breaker.unit}`,
    });
  }
  for (const member of allMembers) {
    if (
      member.runtimeUsedMin !== undefined &&
      member.runtimeCapMin !== undefined &&
      member.runtimeUsedMin >= member.runtimeCapMin &&
      !capAlerts.some((alert) => alert.memberId === member.id)
    ) {
      capAlerts.push({
        memberId: member.id,
        name: member.name,
        label: `${member.runtimeUsedMin}/${member.runtimeCapMin} min`,
      });
    }
  }
  const context: AgentChatRoomContext = {
    phase,
    scaleMode: inferScaleMode(phase, activeMembers.length),
    activeCount: activeMembers.length,
    projectCount: projectRooms.size,
    hostMemoryLabel: pressure.memory,
    hostVramLabel: pressure.vram,
    locks: allMembers.flatMap((member) =>
      member.status === "running" || member.status === "waiting"
        ? member.locks.map((path) => ({ path, ownerId: member.id, ownerName: member.name }))
        : [],
    ),
    silentMembers: activeMembers.flatMap((member) =>
      member.lastSyncAgoSec !== null && member.lastSyncAgoSec > SILENT_AFTER_SEC
        ? [{ memberId: member.id, name: member.name, silentSec: member.lastSyncAgoSec }]
        : [],
    ),
    capAlerts,
    foldedHeartbeats,
    retiredHandoffs,
  };

  return {
    rooms,
    members,
    messages: trimmed,
    context,
    hostCount: connectedHosts.length,
    connectedHosts,
    needsYouCount,
    activeAgentCount: activeMembers.length,
    boardConnected: input.boardConnected ?? false,
  };
}

function inferBoardTier(from: string, model: string): AgentOrgTier {
  const haystack = `${from} ${model}`.toLowerCase();
  if (/\borch|orchestrator|director/u.test(haystack)) return "chief-orch";
  const child = inferChildTier(model, from);
  return child === "helper" && !/sonnet|helper/u.test(haystack) ? "solo" : child;
}

/** Cheap counts for a sidebar badge; reads thread shells and whatever board entries are loaded. */
export function selectAgentChatBadges(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  boardEntries: ReadonlyArray<BoardEntry>,
  nowMs: number,
): { readonly runningCount: number; readonly needsYouCount: number } {
  let needsYouCount = 0;
  for (const shell of shells) {
    if (!isLiveShell(shell)) continue;
    if (threadNeedsYou(shell)) needsYouCount += 1;
  }
  return {
    runningCount: countRunningMapAgents(shells),
    needsYouCount: needsYouCount + openBoardAlerts(dedupeBoardEntries(boardEntries), nowMs).length,
  };
}

export type AgentChatSendRoute =
  | {
      readonly kind: "threads";
      readonly targets: ReadonlyArray<AgentChatMember>;
      readonly mission: string;
    }
  | { readonly kind: "board"; readonly mission: string };

function isThreadMember(member: AgentChatMember | null | undefined): member is AgentChatMember {
  return (
    member !== null &&
    member !== undefined &&
    member.threadId !== undefined &&
    member.environmentId !== undefined
  );
}

/** The board mission a room's general chat posts to. */
export function roomMission(room: AgentChatRoom | undefined, roomId: string): string {
  if (!room) return roomId;
  if (room.kind === "swarm") return room.id.slice("swarm:".length);
  return room.projectSlug ?? room.id;
}

/**
 * A message reaches agents' threads when it names a thread member, targets one, or is sent in a
 * DM; otherwise it is a board post for the room's mission.
 */
export function resolveAgentChatSendRoute(
  input: Pick<AgentChatSendInput, "roomId" | "mentionMemberIds" | "targetMember">,
  snapshot: Pick<AgentChatSnapshot, "rooms" | "members">,
): AgentChatSendRoute {
  const room = snapshot.rooms.find((candidate) => candidate.id === input.roomId);
  const mission = roomMission(room, input.roomId);
  const targets = new Map<string, AgentChatMember>();
  if (isThreadMember(input.targetMember)) targets.set(input.targetMember.id, input.targetMember);
  for (const memberId of input.mentionMemberIds) {
    const member = snapshot.members.get(memberId);
    if (isThreadMember(member)) targets.set(member.id, member);
  }
  if (targets.size === 0 && room?.kind === "dm") {
    const member = snapshot.members.get(room.memberIds[0] ?? "");
    if (isThreadMember(member)) targets.set(member.id, member);
  }
  return targets.size > 0
    ? { kind: "threads", targets: [...targets.values()], mission }
    : { kind: "board", mission };
}

function matchesSignal(message: AgentChatMessage, filter: AgentChatSignalFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "needs-you":
      return message.roomIds.includes(NEEDS_YOU_ROOM_ID);
    case "verifiers":
      return message.verifier !== undefined || message.kind === "verifier";
    case "audits":
      return message.audit !== undefined || message.kind === "audit";
    case "pointers":
      return message.pointer !== undefined || message.kind === "pointer";
    case "media":
      return message.media !== undefined;
  }
}

/** A room's visible messages: routine heartbeats fold away, then signal filter and text search. */
export function filterRoomMessages(
  messages: ReadonlyArray<AgentChatMessage>,
  roomId: string,
  filter: AgentChatSignalFilter,
  searchQuery: string,
): ReadonlyArray<AgentChatMessage> {
  const query = searchQuery.trim().toLowerCase();
  return messages.filter((message) => {
    if (message.isRoutineHeartbeat) return false;
    if (!message.roomIds.includes(roomId)) return false;
    if (!matchesSignal(message, filter)) return false;
    if (query.length === 0) return true;
    return (
      message.body.toLowerCase().includes(query) ||
      message.senderName.toLowerCase().includes(query) ||
      (message.mission?.toLowerCase().includes(query) ?? false) ||
      (message.pointer?.title.toLowerCase().includes(query) ?? false)
    );
  });
}

const MAX_BOARD_FEED_ENTRIES = 500;

export interface BoardFeedState {
  readonly entries: ReadonlyArray<BoardEntry>;
  readonly handoffs: ReadonlyArray<BoardHandoffMeta>;
  readonly telemetry: BoardHostTelemetry | null;
  readonly cursor: number;
  readonly connected: boolean;
}

export const EMPTY_BOARD_FEED: BoardFeedState = Object.freeze({
  entries: Object.freeze([]),
  handoffs: Object.freeze([]),
  telemetry: null,
  cursor: 0,
  connected: false,
});

function appendEntries(
  current: ReadonlyArray<BoardEntry>,
  incoming: ReadonlyArray<BoardEntry>,
): ReadonlyArray<BoardEntry> {
  if (incoming.length === 0) return current;
  const merged = dedupeBoardEntries([...current, ...incoming]);
  return merged.length > MAX_BOARD_FEED_ENTRIES ? merged.slice(-MAX_BOARD_FEED_ENTRIES) : merged;
}

function handoffKey(handoff: BoardHandoffMeta): string {
  return handoff.handoffPath;
}

/** Adds new handoffs and replaces any with the same source key in place, so updates land. */
function upsertHandoffs(
  current: ReadonlyArray<BoardHandoffMeta>,
  incoming: ReadonlyArray<BoardHandoffMeta>,
): ReadonlyArray<BoardHandoffMeta> {
  if (incoming.length === 0) return current;
  const byKey = new Map(current.map((handoff) => [handoffKey(handoff), handoff] as const));
  for (const handoff of incoming) byKey.set(handoffKey(handoff), handoff);
  return [...byKey.values()];
}

/** A full or since-cursor snapshot: `replace` drops what the feed held, as after a reset. */
export interface ApplyBoardStreamOptions {
  readonly replace?: boolean;
}

/**
 * True when an entry skips past the next cursor: the server's bus dropped events, so the feed
 * must resync from a snapshot rather than advance over the hole.
 */
export function boardStreamHasGap(state: BoardFeedState, event: BoardStreamEvent): boolean {
  return event.type === "entry" && state.cursor > 0 && event.cursor > state.cursor + 1;
}

/**
 * Folds one `/api/board/stream` event into an environment's feed. The cursor is the server's
 * ordered sequence across every source: it only moves forward, except a reset, which restarts it.
 */
export function applyBoardStreamEvent(
  state: BoardFeedState,
  event: BoardStreamEvent,
  options: ApplyBoardStreamOptions = {},
): BoardFeedState {
  switch (event.type) {
    case "snapshot":
      return {
        entries: appendEntries(options.replace ? [] : state.entries, event.snapshot.entries),
        // The server sends every live handoff in each snapshot, so one it removed disappears.
        handoffs: upsertHandoffs([], event.snapshot.handoffs),
        telemetry: event.snapshot.telemetry,
        cursor: options.replace
          ? event.snapshot.cursor
          : Math.max(state.cursor, event.snapshot.cursor),
        connected: true,
      };
    case "entry":
      return {
        ...state,
        entries: appendEntries(state.entries, [event.entry]),
        cursor: Math.max(state.cursor, event.cursor),
        connected: true,
      };
    case "handoff":
      return { ...state, handoffs: upsertHandoffs(state.handoffs, [event.handoff]) };
    case "telemetry":
      return { ...state, telemetry: event.telemetry };
    case "reset":
      // The server's sequence restarted or moved behind us: drop what we hold, resume from 0 and
      // let the replacement snapshot fill the feed.
      return { ...state, entries: [], handoffs: [], cursor: 0 };
  }
}

/** Every environment's feed as one input for `buildAgentChatSnapshot`. */
export function mergeBoardFeeds(feeds: ReadonlyArray<BoardFeedState>): {
  readonly entries: ReadonlyArray<BoardEntry>;
  readonly handoffs: ReadonlyArray<BoardHandoffMeta>;
  readonly telemetry: ReadonlyArray<BoardHostTelemetry>;
  readonly connected: boolean;
} {
  const telemetryByHost = new Map<string, BoardHostTelemetry>();
  for (const feed of feeds) {
    if (feed.telemetry) telemetryByHost.set(feed.telemetry.hostname, feed.telemetry);
  }
  return {
    entries: dedupeBoardEntries(feeds.flatMap((feed) => feed.entries)),
    handoffs: feeds.reduce<ReadonlyArray<BoardHandoffMeta>>(
      (all, feed) => upsertHandoffs(all, feed.handoffs),
      [],
    ),
    telemetry: [...telemetryByHost.values()],
    connected: feeds.some((feed) => feed.connected),
  };
}

/** Resolves after `ms`, or at once when `signal` aborts; never leaves a listener behind. */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** The same message to the same thread is the same command, however often it is retried. */
export function deliveryCommandId(messageId: MessageId): CommandId {
  return CommandId.make(`agent-chat:${messageId}`);
}

/**
 * One draft sent to several agents. When a later target fails, a retry of the same draft skips
 * the targets that already have it and reuses each target's message id (and so its command id),
 * so the server's command receipt drops a resend and nobody gets it twice.
 */
export interface DeliveryBatch {
  readonly messageIds: Map<string, MessageId>;
  readonly delivered: Set<string>;
}

/**
 * Sends the draft to every target the batch has not delivered to. `send` resolves `true` only
 * once the thread accepted the turn; an interrupted send stops the run and stays pending, so the
 * result is `false` and a retry sends it again with the same ids. A thrown failure propagates.
 */
export async function deliverToTargets<T extends { readonly id: string }>(
  batch: DeliveryBatch,
  targets: ReadonlyArray<T>,
  send: (target: T, messageId: MessageId) => Promise<boolean>,
  makeMessageId: () => MessageId,
): Promise<boolean> {
  for (const target of targets) {
    if (batch.delivered.has(target.id)) continue;
    let messageId = batch.messageIds.get(target.id);
    if (messageId === undefined) {
      messageId = makeMessageId();
      batch.messageIds.set(target.id, messageId);
    }
    if (!(await send(target, messageId))) return false;
    batch.delivered.add(target.id);
  }
  return true;
}
