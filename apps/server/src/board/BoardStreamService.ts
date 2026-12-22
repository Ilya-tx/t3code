// oxlint-disable effecttsgo/node-builtin-import -- Low-level fs.watch, O_NOFOLLOW/O_NONBLOCK fstat, bounded pread, O_APPEND fsync, and optional nvidia-smi probe require Node builtins directly.
import {
  type AgentOrgTier,
  type BoardAuditMeta,
  type BoardAuthorKind,
  type BoardBestOfTwoMeta,
  type BoardBreakerMeta,
  type BoardEntry,
  type BoardEntryKind,
  type BoardHandoffMeta,
  type BoardHostTelemetry,
  type BoardMediaMeta,
  type BoardPointerMeta,
  type BoardPostRequest,
  type BoardPostResponse,
  type BoardRegisterSourceRequest,
  type BoardRegisterSourceResponse,
  type BoardRegisteredSource,
  type BoardSnapshotResponse,
  type BoardStreamEvent,
  type BoardVerifierMeta,
  type EnvironmentId,
  BoardAuditMeta as BoardAuditMetaSchema,
  BoardBestOfTwoMeta as BoardBestOfTwoMetaSchema,
  BoardBreakerMeta as BoardBreakerMetaSchema,
  BoardHandoffMeta as BoardHandoffMetaSchema,
  BoardMediaMeta as BoardMediaMetaSchema,
  BoardPointerMeta as BoardPointerMetaSchema,
  BoardVerifierMeta as BoardVerifierMetaSchema,
} from "@t3tools/contracts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

const MAX_CACHED_ENTRIES = 500;
const DEFAULT_SNAPSHOT_LIMIT = 200;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_READ_CHUNK_BYTES = 256 * 1024;
const MAX_EVENTS_PER_REFRESH = 128;
const MAX_REGISTERED_SOURCES = 32;
const MAX_HANDOFF_BYTES = 256 * 1024;
const MAX_SOURCE_LABEL_LENGTH = 160;
const PUBSUB_SLIDING_CAPACITY = 256;
const POLL_INTERVAL_MS = 1_500;
const GPU_CACHE_TTL_MS = 10_000;

const VALID_KINDS: ReadonlySet<BoardEntryKind> = new Set([
  "status",
  "pointer",
  "verifier",
  "audit",
  "blocker",
  "approval",
  "breaker",
  "best-of-2",
  "handoff",
  "done",
  "chat",
  "heartbeat",
]);

const VALID_TIERS: ReadonlySet<AgentOrgTier> = new Set([
  "chief-orch",
  "sub-orch",
  "senior-lead",
  "helper",
  "reader",
  "contractor",
  "solo",
]);

const VALID_AUTHOR_KINDS: ReadonlySet<BoardAuthorKind> = new Set(["user", "agent", "system"]);

const decodePointer = Schema.decodeUnknownOption(BoardPointerMetaSchema);
const decodeVerifier = Schema.decodeUnknownOption(BoardVerifierMetaSchema);
const decodeAudit = Schema.decodeUnknownOption(BoardAuditMetaSchema);
const decodeBreaker = Schema.decodeUnknownOption(BoardBreakerMetaSchema);
const decodeBestOfTwo = Schema.decodeUnknownOption(BoardBestOfTwoMetaSchema);
const decodeHandoff = Schema.decodeUnknownOption(BoardHandoffMetaSchema);
const decodeMedia = Schema.decodeUnknownOption(BoardMediaMetaSchema);
const encodeJsonLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export class BoardPathValidationError extends Schema.TaggedError<BoardPathValidationError>()(
  "BoardPathValidationError",
  { message: Schema.String },
) {}

const isBoardPathValidationError = Schema.is(BoardPathValidationError);

export class BoardOperationError extends Schema.TaggedError<BoardOperationError>()(
  "BoardOperationError",
  { message: Schema.String },
) {}

export interface BoardSnapshotOptions {
  readonly mission?: string | undefined;
  readonly kind?: BoardEntryKind | undefined;
  readonly limit?: number | undefined;
  readonly sinceCursor?: number | undefined;
}

export interface BoardPostOptions {
  readonly authorKind?: BoardAuthorKind | undefined;
}

export interface BoardStreamServiceOptions {
  readonly primaryBoardPath: string;
  readonly stateDir?: string | undefined;
  readonly allowedRoots: ReadonlyArray<string>;
  readonly environmentId?: EnvironmentId | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly enableGpuProbe?: boolean | undefined;
}

export class BoardStreamService extends Context.Service<
  BoardStreamService,
  {
    readonly snapshot: (
      options?: BoardSnapshotOptions,
    ) => Effect.Effect<BoardSnapshotResponse, BoardOperationError>;
    readonly post: (
      input: BoardPostRequest,
      postOptions?: BoardPostOptions,
    ) => Effect.Effect<BoardPostResponse, BoardPathValidationError | BoardOperationError>;
    readonly registerSource: (
      input: BoardRegisterSourceRequest,
    ) => Effect.Effect<BoardRegisterSourceResponse, BoardPathValidationError | BoardOperationError>;
    readonly subscribe: (
      sinceCursor?: number,
    ) => Effect.Effect<Stream.Stream<BoardStreamEvent>, BoardOperationError>;
    readonly telemetry: Effect.Effect<BoardHostTelemetry>;
  }
>()("t3/board/BoardStreamService") {}

interface WatchedSource {
  readonly id: string;
  readonly label: string;
  readonly kind: "board" | "warroom" | "handoff";
  readonly path: string;
  readonly mission?: string | undefined;
  byteOffset: number;
  fileIdentity: string | null;
  updatedAt: string | null;
  watcher: NodeFS.FSWatcher | null;
  readonly lock: Semaphore.Semaphore;
  discardingLine: boolean;
}

interface CachedEntryRecord {
  readonly sourceId: string;
  readonly entry: BoardEntry;
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const rel = NodePath.relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

export interface BoardPathEnvironment {
  readonly platform?: NodeJS.Platform | undefined;
  readonly homeDir?: string | undefined;
  readonly tmpDir?: string | undefined;
  readonly darwinAliases?: ReadonlyArray<readonly [alias: string, target: string]> | undefined;
}

const DEFAULT_DARWIN_OS_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["/tmp", "/private/tmp"],
  ["/var", "/private/var"],
];

interface DirectoryIdentity {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

interface PinnedRoot {
  readonly rawPath: string;
  readonly path: string;
  // On a fresh install only the parent exists. Advance the pin when the board folder appears.
  anchor: DirectoryIdentity;
}

function tryLstat(path: string): NodeFS.Stats | null {
  try {
    return NodeFS.lstatSync(path, { throwIfNoEntry: false }) ?? null;
  } catch {
    throw new BoardPathValidationError({ message: "Source path could not be verified." });
  }
}

function tryRealpath(path: string): string | null {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return null;
  }
}

function pathEntryExists(path: string) {
  try {
    return tryLstat(path) !== null;
  } catch {
    return true;
  }
}

function validAbsolutePath(path: string) {
  return NodePath.isAbsolute(path) && !path.includes("\0") && !path.split(/[\\/]+/).includes("..");
}

function pinDirectory(path: string): DirectoryIdentity {
  const stat = tryLstat(path);
  if (!stat?.isDirectory() || tryRealpath(path) !== path) {
    throw new BoardPathValidationError({
      message: "Allowed directory is missing or was redirected.",
    });
  }
  return { path, dev: stat.dev, ino: stat.ino };
}

function assertPinnedRootUnchanged({ anchor }: PinnedRoot): void {
  const current = pinDirectory(anchor.path);
  if (anchor.dev !== current.dev || anchor.ino !== current.ino) {
    throw new BoardPathValidationError({ message: "Allowed directory was replaced." });
  }
}

// Never create through a link. Verify one component before touching the next.
function walkDirectories(base: string, target: string, create = false): string {
  if (!isWithinRoot(target, base)) {
    throw new BoardPathValidationError({ message: "Source path escapes its allowed directory." });
  }
  let path = base;
  for (const segment of NodePath.relative(base, target).split(NodePath.sep)) {
    if (!segment) continue;
    const next = NodePath.join(path, segment);
    let stat = tryLstat(next);
    if (!stat && create) {
      try {
        NodeFS.mkdirSync(next, { mode: 0o700 });
      } catch (error) {
        if (!(typeof error === "object" && error && "code" in error && error.code === "EEXIST")) {
          throw new BoardPathValidationError({ message: "Board directory could not be created." });
        }
      }
      stat = tryLstat(next);
      if (!stat || tryRealpath(next) !== next) {
        throw new BoardPathValidationError({
          message: "Created board directory could not be verified.",
        });
      }
    }
    if (!stat) break;
    if (!stat.isDirectory()) {
      throw new BoardPathValidationError({ message: "Ancestor is a symlink or non-directory." });
    }
    path = next;
  }
  return path;
}

function pinAllowedRoots(
  allowedRoots: ReadonlyArray<string>,
  env?: BoardPathEnvironment,
  stateDir?: string,
): ReadonlyArray<PinnedRoot> {
  // Only these trusted bases may have an alias. The state directory itself is never a board.
  const blocked = new Set<string>();
  const bases = new Map<string, string>();
  const trustBase = (base: string, expected?: string) => {
    if (!validAbsolutePath(base)) return;
    const raw = NodePath.resolve(base);
    const real = tryRealpath(raw);
    blocked.add(raw);
    if (real) blocked.add(real);
    if (expected) blocked.add(expected);
    if (real && (!expected || real === expected)) bases.set(raw, real);
  };
  trustBase(env?.homeDir ?? NodeOS.homedir());
  trustBase(env?.tmpDir ?? NodeOS.tmpdir());
  if (stateDir) trustBase(stateDir);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The synchronous path validator also runs outside the server runtime.
  if ((env?.platform ?? NodeOS.platform()) === "darwin") {
    for (const [alias, target] of env?.darwinAliases ?? DEFAULT_DARWIN_OS_ALIASES) {
      trustBase(alias, target);
    }
  }
  const trusted = [...bases].toSorted(([a], [b]) => b.length - a.length);
  const pins: PinnedRoot[] = [];
  for (const selected of new Set(allowedRoots)) {
    if (!validAbsolutePath(selected)) continue;
    const rawPath = NodePath.resolve(selected);
    const volume = NodePath.parse(rawPath).root;
    if (rawPath === volume || blocked.has(rawPath)) continue;
    const [rawBase, realBase] = trusted.find(([base]) => isWithinRoot(rawPath, base)) ?? [
      volume,
      volume,
    ];
    const path = NodePath.join(realBase, NodePath.relative(rawBase, rawPath));
    if (path === NodePath.parse(path).root || blocked.has(path)) continue;
    try {
      const existing = walkDirectories(realBase, path);
      pins.push({ rawPath, path, anchor: pinDirectory(existing) });
    } catch {
      // One invalid configured source must not prevent unrelated sources from working.
    }
  }
  return pins.sort((a, b) => b.path.length - a.path.length);
}

function mapPathToPinnedRoot(normalized: string, roots: ReadonlyArray<PinnedRoot>) {
  for (const root of roots) {
    if (isWithinRoot(normalized, root.path)) return normalized;
    if (isWithinRoot(normalized, root.rawPath))
      return NodePath.join(root.path, NodePath.relative(root.rawPath, normalized));
  }
  return null;
}

function ensureNoSymlinkAncestors(
  targetPath: string,
  pinnedRoots: ReadonlyArray<PinnedRoot>,
  create: boolean,
): PinnedRoot {
  const root = pinnedRoots.find((item) => isWithinRoot(targetPath, item.path));
  if (!root || root.path === targetPath) {
    throw new BoardPathValidationError({
      message: "Source path resolves outside allowed workspace directories.",
    });
  }
  assertPinnedRootUnchanged(root);
  if (root.anchor.path !== root.path) {
    const existing = walkDirectories(root.anchor.path, root.path, create);
    if (existing !== root.anchor.path) root.anchor = pinDirectory(existing);
    if (existing !== root.path) return root;
  }
  walkDirectories(root.path, NodePath.dirname(targetPath), create);
  return root;
}

/**
 * Validates that a registered board/warroom/handoff path is absolute, contains no null bytes
 * or traversal segments, uses an expected filename/extension, has no symlink ancestors beneath
 * a pinned allowed root, and if it exists is a regular file.
 */
export function validateBoardSourcePath(
  rawPath: string,
  kind: "board" | "warroom" | "handoff",
  allowedRoots: ReadonlyArray<string>,
  pinnedRootsInput?: ReadonlyArray<PinnedRoot>,
  env?: BoardPathEnvironment,
): string {
  if (!rawPath || rawPath.includes("\0")) {
    throw new BoardPathValidationError({ message: "Source path is empty or contains null bytes." });
  }
  if (!NodePath.isAbsolute(rawPath)) {
    throw new BoardPathValidationError({ message: "Source path must be an absolute path." });
  }
  const segments = rawPath.split(/[\\/]+/);
  if (segments.some((segment) => segment === "..")) {
    throw new BoardPathValidationError({
      message: "Source path must not contain parent traversal segments.",
    });
  }

  const lowerName = NodePath.basename(rawPath).toLowerCase();
  if (kind === "handoff") {
    if (!lowerName.endsWith(".json")) {
      throw new BoardPathValidationError({ message: "Handoff source must be a .json file." });
    }
  } else if (!lowerName.endsWith(".jsonl")) {
    throw new BoardPathValidationError({
      message: "Board or warroom source must be a .jsonl file.",
    });
  }

  const normalized = NodePath.resolve(rawPath);
  const pinnedRoots = pinnedRootsInput ?? pinAllowedRoots(allowedRoots, env);
  const candidate = mapPathToPinnedRoot(normalized, pinnedRoots);
  if (!candidate) {
    throw new BoardPathValidationError({
      message: "Source path resolves outside allowed workspace directories.",
    });
  }
  ensureNoSymlinkAncestors(candidate, pinnedRoots, false);

  let targetStat: NodeFS.Stats | null;
  try {
    targetStat = tryLstat(candidate);
  } catch {
    throw new BoardPathValidationError({
      message: "Source path could not be verified.",
    });
  }
  if (targetStat !== null) {
    if (targetStat.isSymbolicLink()) {
      throw new BoardPathValidationError({
        message: "Source path must not be a symbolic link.",
      });
    }
    if (!targetStat.isFile()) {
      throw new BoardPathValidationError({
        message: "Source path must point to a regular file.",
      });
    }
  }

  return candidate;
}

/**
 * Re-verifies every ancestor beneath the pinned root without following symlinks, opens with
 * O_NOFOLLOW | O_NONBLOCK (preventing FIFO stalls and final-component symlinks), verifies
 * fstat().isFile(), and re-verifies the opened descriptor inode matches the realpath inside root.
 */
function openValidatedFile(
  targetPath: string,
  kind: "board" | "warroom" | "handoff",
  allowedRoots: ReadonlyArray<string>,
  pinnedRoots: ReadonlyArray<PinnedRoot>,
  mode: "read" | "append",
): { readonly fd: number; readonly stat: NodeFS.Stats } {
  const verifiedPath = validateBoardSourcePath(targetPath, kind, allowedRoots, pinnedRoots);
  const pinnedRoot = ensureNoSymlinkAncestors(verifiedPath, pinnedRoots, mode === "append");

  const noFollow = NodeFS.constants.O_NOFOLLOW ?? 0;
  const nonBlock = NodeFS.constants.O_NONBLOCK ?? 0;
  const flags =
    mode === "read"
      ? NodeFS.constants.O_RDONLY | noFollow | nonBlock
      : NodeFS.constants.O_WRONLY |
        NodeFS.constants.O_APPEND |
        NodeFS.constants.O_CREAT |
        noFollow |
        nonBlock;

  const fd = NodeFS.openSync(verifiedPath, flags, 0o600);
  try {
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile()) {
      throw new BoardPathValidationError({
        message: "Opened board target is not a regular file.",
      });
    }
    assertPinnedRootUnchanged(pinnedRoot);
    const postReal = NodeFS.realpathSync(verifiedPath);
    if (!isWithinRoot(postReal, pinnedRoot.path)) {
      throw new BoardPathValidationError({
        message: "Opened target resolved outside pinned allowed root.",
      });
    }
    const pathStat = NodeFS.lstatSync(postReal);
    if (pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) {
      throw new BoardPathValidationError({
        message: "Target file changed concurrently during open.",
      });
    }
    return { fd, stat };
  } catch (error) {
    NodeFS.closeSync(fd);
    throw error;
  }
}

function normalizeKind(raw: unknown): BoardEntryKind {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (VALID_KINDS.has(lower as BoardEntryKind)) return lower as BoardEntryKind;
    if (lower === "alert" || lower === "error" || lower === "blocked") return "blocker";
    if (lower === "info" || lower === "update" || lower === "progress") return "status";
    if (lower === "decision") return "approval";
  }
  return "status";
}

function normalizeTier(raw: unknown): AgentOrgTier | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  return VALID_TIERS.has(lower as AgentOrgTier) ? (lower as AgentOrgTier) : undefined;
}

function normalizeAuthorKind(raw: unknown): BoardAuthorKind | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  return VALID_AUTHOR_KINDS.has(lower as BoardAuthorKind) ? (lower as BoardAuthorKind) : undefined;
}

function safeString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function makeUserAuthToken(id: string, from: string, msg: string, ts: string): string {
  const digest = NodeCrypto.createHash("sha256")
    .update(`${id}\0${from}\0${msg}\0${ts}`)
    .digest("hex")
    .slice(0, 16);
  return `${id}:${digest}`;
}

function makeDeterministicEntryId(sourceId: string, byteOffset: number, line: string): string {
  const hash = NodeCrypto.createHash("sha256")
    .update(`${sourceId}:${byteOffset}:${line}`)
    .digest("hex")
    .slice(0, 12);
  return `${sourceId}:${byteOffset}:${hash}`;
}

function parseJsonlLine(
  line: string,
  source: WatchedSource,
  byteOffset: number,
  seq: number,
  fallbackIso: string,
  authenticatedUserIds: ReadonlySet<string>,
  environmentId?: EnvironmentId,
): BoardEntry | null {
  if (!line.trim() || Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) return null;
  const decoded = decodeJsonLine(line);
  if (decoded._tag === "None") return null;
  const parsed = decoded.value;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const msg = safeString(obj.msg ?? obj.message ?? obj.body, 16_000);
  if (!msg) return null;

  const ts = safeString(obj.ts ?? obj.timestamp, 64) ?? fallbackIso;
  const host = safeString(obj.host, 120) ?? NodeOS.hostname().split(".")[0] ?? "local";
  const mission = safeString(obj.mission, 120) ?? source.mission ?? "general";
  const from = safeString(obj.from ?? obj.sender ?? obj.author, 120) ?? "agent";
  const id = safeString(obj.id, 160) ?? makeDeterministicEntryId(source.id, byteOffset, line);

  // Never trust an imported JSONL record claiming authorKind user unless minted by authenticated HTTP post.
  const rawAuthorKind = normalizeAuthorKind(obj.authorKind);
  const authorKind: BoardAuthorKind | undefined =
    rawAuthorKind === "user"
      ? authenticatedUserIds.has(makeUserAuthToken(id, from, msg, ts))
        ? "user"
        : "agent"
      : rawAuthorKind;

  const kind = normalizeKind(obj.kind);
  const projectSlug = safeString(obj.projectSlug ?? obj.project, 120);
  const room = safeString(obj.room, 120);
  const tier = normalizeTier(obj.tier);
  const model = safeString(obj.model, 120);
  const threadId = safeString(obj.threadId, 160);
  const replyTo = safeString(obj.replyTo, 160);

  const locks = Array.isArray(obj.locks)
    ? obj.locks
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .slice(0, 24)
        .map((item) => item.trim().slice(0, 260))
    : undefined;

  const pointerOpt = obj.pointer !== undefined ? decodePointer(obj.pointer) : undefined;
  const verifierOpt = obj.verifier !== undefined ? decodeVerifier(obj.verifier) : undefined;
  const auditOpt = obj.audit !== undefined ? decodeAudit(obj.audit) : undefined;
  const breakerOpt = obj.breaker !== undefined ? decodeBreaker(obj.breaker) : undefined;
  const bestOfTwoOpt = obj.bestOfTwo !== undefined ? decodeBestOfTwo(obj.bestOfTwo) : undefined;
  const handoffOpt = obj.handoff !== undefined ? decodeHandoff(obj.handoff) : undefined;
  const mediaOpt = obj.media !== undefined ? decodeMedia(obj.media) : undefined;

  return {
    id,
    ts,
    host,
    mission,
    from,
    ...(authorKind !== undefined ? { authorKind } : {}),
    kind,
    msg,
    sourceLabel: source.label,
    byteOffset,
    seq,
    ...(projectSlug !== undefined ? { projectSlug } : {}),
    ...(room !== undefined ? { room } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(environmentId !== undefined ? { environmentId } : {}),
    ...(replyTo !== undefined ? { replyTo } : {}),
    ...(locks !== undefined && locks.length > 0 ? { locks } : {}),
    ...(pointerOpt && pointerOpt._tag === "Some"
      ? { pointer: pointerOpt.value as BoardPointerMeta }
      : {}),
    ...(verifierOpt && verifierOpt._tag === "Some"
      ? { verifier: verifierOpt.value as BoardVerifierMeta }
      : {}),
    ...(auditOpt && auditOpt._tag === "Some" ? { audit: auditOpt.value as BoardAuditMeta } : {}),
    ...(breakerOpt && breakerOpt._tag === "Some"
      ? { breaker: breakerOpt.value as BoardBreakerMeta }
      : {}),
    ...(bestOfTwoOpt && bestOfTwoOpt._tag === "Some"
      ? { bestOfTwo: bestOfTwoOpt.value as BoardBestOfTwoMeta }
      : {}),
    ...(handoffOpt && handoffOpt._tag === "Some"
      ? { handoff: handoffOpt.value as BoardHandoffMeta }
      : {}),
    ...(mediaOpt && mediaOpt._tag === "Some" ? { media: mediaOpt.value as BoardMediaMeta } : {}),
  };
}

function parseHandoffFd(
  fd: number,
  stat: NodeFS.Stats,
  source: WatchedSource,
): BoardHandoffMeta | null {
  if (stat.size === 0 || stat.size > MAX_HANDOFF_BYTES) return null;
  const buf = Buffer.alloc(stat.size);
  const bytesRead = NodeFS.readSync(fd, buf, 0, stat.size, 0);
  const raw = buf.subarray(0, bytesRead).toString("utf8");
  const decoded = decodeJsonLine(raw);
  if (decoded._tag === "None") return null;
  const parsed = decoded.value;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const retiredAgent =
    safeString(obj.retiredAgent ?? obj.agent ?? obj.from ?? obj.role, 120) ??
    source.label.slice(0, 120);
  const contextUsedK =
    typeof obj.contextUsedK === "number" &&
    Number.isFinite(obj.contextUsedK) &&
    obj.contextUsedK >= 0
      ? Math.round(obj.contextUsedK)
      : undefined;
  const contextLimitK =
    typeof obj.contextLimitK === "number" &&
    Number.isFinite(obj.contextLimitK) &&
    obj.contextLimitK >= 0
      ? Math.round(obj.contextLimitK)
      : undefined;
  const nextOwner = safeString(obj.nextOwner ?? obj.next ?? obj.owner, 120);
  const summary = safeString(obj.summary ?? obj.status ?? obj.note, 600);
  const ts = safeString(obj.ts ?? obj.updatedAt, 64) ?? stat.mtime.toISOString();
  return {
    retiredAgent,
    handoffPath: source.label,
    ...(contextUsedK !== undefined ? { contextUsedK } : {}),
    ...(contextLimitK !== undefined ? { contextLimitK } : {}),
    ...(nextOwner !== undefined ? { nextOwner } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ts,
  };
}

function clampSourceLabel(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= MAX_SOURCE_LABEL_LENGTH) return trimmed;
  return trimmed.slice(-MAX_SOURCE_LABEL_LENGTH);
}

export function resolveDefaultBoardConfig(stateDir: string, env?: BoardPathEnvironment) {
  const stateBoard = NodePath.join(stateDir, "board");
  const homeBoard = NodePath.join(env?.homeDir ?? NodeOS.homedir(), "Developer", "system", "board");
  const configured = process.env.T3_BOARD_PATH?.trim();
  const primaryBoardPath =
    configured || NodePath.join(pathEntryExists(homeBoard) ? homeBoard : stateBoard, "board.jsonl");
  const candidates = [
    stateBoard,
    ...(process.env.T3_BOARD_ALLOWED_ROOTS?.split(NodePath.delimiter).map((root) => root.trim()) ??
      []),
  ];
  if (validAbsolutePath(primaryBoardPath) && primaryBoardPath.toLowerCase().endsWith(".jsonl")) {
    try {
      const file = tryLstat(primaryBoardPath);
      if (!file || file.isFile()) candidates.push(NodePath.dirname(primaryBoardPath));
    } catch {
      // Startup validates the primary separately and can disable just the board.
    }
  }
  const allowedRoots = pinAllowedRoots(candidates, env, stateDir).map((root) => root.rawPath);
  return { primaryBoardPath, allowedRoots, stateDir };
}

function parseNvidiaSmiOutput(stdout: string): { usedMiB?: number; totalMiB?: number } {
  const firstLine = stdout.trim().split("\n")[0] ?? "";
  const parts = firstLine.split(",").map((p) => Number.parseInt(p.trim(), 10));
  const used = parts[0];
  const total = parts[1];
  if (
    used !== undefined &&
    total !== undefined &&
    Number.isFinite(used) &&
    Number.isFinite(total) &&
    used >= 0 &&
    total >= 0
  ) {
    return { usedMiB: used, totalMiB: total };
  }
  return {};
}

export const makeBoardStreamService = Effect.fn("BoardStreamService.make")(function* (
  options: BoardStreamServiceOptions,
) {
  const pending = new Set<WatchedSource>();
  const changes = yield* Queue.dropping<WatchedSource>(MAX_REGISTERED_SOURCES);
  const pubsub = yield* PubSub.sliding<BoardStreamEvent>(PUBSUB_SLIDING_CAPACITY);
  const sources = new Map<string, WatchedSource>();
  const records: CachedEntryRecord[] = [];
  const seenIds = new Set<string>();
  const pinnedRoots = pinAllowedRoots(options.allowedRoots, undefined, options.stateDir);
  const authenticatedUserIds = new Set<string>();
  const handoffs = new Map<string, BoardHandoffMeta>();
  let nextSeq = 0;
  let lastResetSeq = 0;

  let gpuCache: {
    sampledAtMs: number;
    usedMiB?: number | undefined;
    totalMiB?: number | undefined;
  } = { sampledAtMs: 0 };
  let gpuProbeInFlight: Promise<{ usedMiB?: number; totalMiB?: number }> | null = null;
  let gpuProbeChild: NodeChildProcess.ChildProcess | null = null;
  let gpuProbeWaiters = 0;

  const sampleGpuMemory = (
    nowMs: number,
  ): Effect.Effect<{ usedMiB?: number; totalMiB?: number }> => {
    if (options.enableGpuProbe === false || !NodeFS.existsSync("/usr/bin/nvidia-smi")) {
      return Effect.succeed({});
    }
    if (nowMs - gpuCache.sampledAtMs < GPU_CACHE_TTL_MS) {
      return Effect.succeed({
        ...(gpuCache.usedMiB !== undefined ? { usedMiB: gpuCache.usedMiB } : {}),
        ...(gpuCache.totalMiB !== undefined ? { totalMiB: gpuCache.totalMiB } : {}),
      });
    }
    return Effect.callback<{ usedMiB?: number; totalMiB?: number }>((resume) => {
      let settled = false;
      gpuProbeWaiters++;
      const finish = (result: { usedMiB?: number; totalMiB?: number }) => {
        if (settled) return;
        settled = true;
        gpuProbeWaiters = Math.max(0, gpuProbeWaiters - 1);
        resume(Effect.succeed(result));
      };

      if (!gpuProbeInFlight) {
        gpuProbeInFlight = new Promise<{ usedMiB?: number; totalMiB?: number }>((resolve) => {
          try {
            gpuProbeChild = NodeChildProcess.execFile(
              "/usr/bin/nvidia-smi",
              ["--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"],
              { encoding: "utf8", timeout: 1_500, maxBuffer: 64 * 1024 },
              (error, stdout) => {
                const parsed = !error && stdout ? parseNvidiaSmiOutput(stdout) : {};
                gpuCache = {
                  sampledAtMs: nowMs,
                  ...(parsed.usedMiB !== undefined ? { usedMiB: parsed.usedMiB } : {}),
                  ...(parsed.totalMiB !== undefined ? { totalMiB: parsed.totalMiB } : {}),
                };
                gpuProbeChild = null;
                gpuProbeInFlight = null;
                resolve(parsed);
              },
            );
          } catch {
            gpuCache = { sampledAtMs: nowMs };
            gpuProbeChild = null;
            gpuProbeInFlight = null;
            resolve({});
          }
        });
      }

      void gpuProbeInFlight.then(finish, () => finish({}));

      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          gpuProbeWaiters = Math.max(0, gpuProbeWaiters - 1);
          if (gpuProbeWaiters === 0) {
            gpuProbeChild?.kill();
          }
        }
      });
    });
  };

  const sampleTelemetry: Effect.Effect<BoardHostTelemetry> = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const sampledAt = DateTime.formatIso(yield* DateTime.now);
    const totalMem = NodeOS.totalmem();
    const freeMem = NodeOS.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const load1m = NodeOS.loadavg()[0] ?? 0;
    const gpu = yield* sampleGpuMemory(nowMs);
    return {
      hostname: NodeOS.hostname().split(".")[0] ?? "local",
      memoryUsedBytes: Math.round(usedMem),
      memoryTotalBytes: Math.round(totalMem),
      loadAvg1m: Math.round(load1m * 100) / 100,
      ...(gpu.usedMiB !== undefined ? { gpuMemoryUsedMiB: gpu.usedMiB } : {}),
      ...(gpu.totalMiB !== undefined ? { gpuMemoryTotalMiB: gpu.totalMiB } : {}),
      sampledAt,
    };
  });

  const primaryValidation = yield* Effect.try({
    try: () =>
      validateBoardSourcePath(options.primaryBoardPath, "board", options.allowedRoots, pinnedRoots),
    catch: (cause) =>
      isBoardPathValidationError(cause)
        ? cause
        : new BoardPathValidationError({ message: "Primary board path failed validation." }),
  }).pipe(Effect.result);

  if (primaryValidation._tag === "Failure") {
    const validationError = primaryValidation.failure;
    const unavailableError = new BoardOperationError({
      message: `Board is unavailable: ${validationError.message}`,
    });
    yield* Effect.logWarning(
      "BoardStreamService disabled because primary board path failed validation.",
      { reason: validationError.message },
    );
    return {
      snapshot: () => Effect.fail(unavailableError),
      post: () => Effect.fail(validationError),
      registerSource: () => Effect.fail(validationError),
      subscribe: () => Effect.fail(unavailableError),
      telemetry: sampleTelemetry,
    };
  }
  const primaryPath = primaryValidation.success;

  const primarySource: WatchedSource = {
    id: "primary",
    label: clampSourceLabel(NodePath.basename(primaryPath)),
    kind: "board",
    path: primaryPath,
    byteOffset: 0,
    fileIdentity: null,
    updatedAt: null,
    watcher: null,
    lock: Semaphore.makeUnsafe(1),
    discardingLine: false,
  };
  sources.set(primarySource.id, primarySource);

  const evictSourceEntries = (sourceId: string) => {
    for (let i = records.length - 1; i >= 0; i--) {
      const rec = records[i];
      if (rec && rec.sourceId === sourceId) {
        seenIds.delete(rec.entry.id);
        records.splice(i, 1);
      }
    }
  };

  const pushEntry = (sourceId: string, entry: BoardEntry): boolean => {
    if (seenIds.has(entry.id)) return false;
    seenIds.add(entry.id);
    records.push({ sourceId, entry });
    while (records.length > MAX_CACHED_ENTRIES) {
      const removed = records.shift();
      if (removed) seenIds.delete(removed.entry.id);
    }
    return true;
  };

  const forgetSource = (source: WatchedSource, reason: string, emitEvents: boolean) => {
    if (source.fileIdentity === null && source.byteOffset === 0) return;
    source.byteOffset = 0;
    source.fileIdentity = null;
    source.updatedAt = null;
    source.discardingLine = false;
    evictSourceEntries(source.id);
    handoffs.delete(source.id);
    lastResetSeq = ++nextSeq;
    if (emitEvents) PubSub.publishUnsafe(pubsub, { type: "reset", cursor: nextSeq, reason });
  };

  const readError = (cause: unknown) =>
    isBoardPathValidationError(cause)
      ? cause
      : new BoardOperationError({ message: "Failed to read board source." });

  // Read a fixed snapshot of the file. A hot writer must not move this pass's finish line.
  const ingest = Effect.fnUntraced(function* (
    source: WatchedSource,
    fd: number,
    stat: NodeFS.Stats,
    emitEvents: boolean,
    confirmId?: string,
  ) {
    const identity = `${stat.dev}:${stat.ino}`;
    if (
      (source.fileIdentity !== null && source.fileIdentity !== identity) ||
      stat.size < source.byteOffset
    ) {
      forgetSource(source, "rotated-or-truncated", emitEvents);
    }
    source.fileIdentity = identity;
    if (source.byteOffset === stat.size) return;
    const fallbackIso = DateTime.formatIso(yield* DateTime.now);
    const buffer = Buffer.alloc(Math.min(MAX_READ_CHUNK_BYTES, stat.size - source.byteOffset));
    let confirmed: BoardEntry | undefined;
    while (source.byteOffset < stat.size) {
      const start = source.byteOffset;
      const count = yield* Effect.try({
        try: () =>
          NodeFS.readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - start), start),
        catch: readError,
      });
      if (!count) break;
      const bytes = buffer.subarray(0, count);
      let from = 0;
      let batch = 0;
      while (from < count) {
        const end = bytes.indexOf(0x0a, from);
        if (end === -1) {
          // Preserve an incomplete record, but never parse the suffix of a rejected one.
          if (source.discardingLine || count - from > MAX_LINE_BYTES + 1) {
            source.discardingLine = true;
            source.byteOffset = start + count;
          }
          break;
        }
        const offset = start + from;
        source.byteOffset = start + end + 1;
        const line = source.discardingLine
          ? ""
          : bytes.toString("utf8", from, end).replace(/\r$/, "");
        source.discardingLine = false;
        from = end + 1;
        const entry = parseJsonlLine(
          line,
          source,
          offset,
          nextSeq + 1,
          fallbackIso,
          authenticatedUserIds,
          options.environmentId,
        );
        if (entry && pushEntry(source.id, entry)) {
          nextSeq++;
          if (entry.id === confirmId) confirmed = entry;
          if (emitEvents) yield* PubSub.publish(pubsub, { type: "entry", entry, cursor: nextSeq });
        }
        if (++batch === MAX_EVENTS_PER_REFRESH) {
          batch = 0;
          yield* Effect.yieldNow;
        }
      }
      source.updatedAt = stat.mtime.toISOString();
      if (source.byteOffset === start || start + count === stat.size) break;
      yield* Effect.yieldNow;
    }
    return confirmed;
  });

  const readHandoffSource = (
    source: WatchedSource,
    emitEvents: boolean,
  ): ReadonlyArray<BoardStreamEvent> => {
    if (!NodeFS.existsSync(source.path)) {
      if (handoffs.has(source.id)) forgetSource(source, "handoff-removed", emitEvents);
      return [];
    }
    const { fd, stat } = openValidatedFile(
      source.path,
      "handoff",
      options.allowedRoots,
      pinnedRoots,
      "read",
    );
    try {
      const mtime = stat.mtime.toISOString();
      const identity = `${stat.dev}:${stat.ino}`;
      if (
        source.updatedAt === mtime &&
        source.byteOffset === stat.size &&
        source.fileIdentity === identity
      ) {
        return [];
      }
      const parsed = parseHandoffFd(fd, stat, source);
      source.updatedAt = mtime;
      source.byteOffset = stat.size;
      source.fileIdentity = identity;
      if (!parsed) return [];
      handoffs.set(source.id, parsed);
      return emitEvents ? [{ type: "handoff", handoff: parsed }] : [];
    } finally {
      NodeFS.closeSync(fd);
    }
  };

  const scanSource = Effect.fn("BoardStreamService.refreshSource")(function* (
    source: WatchedSource,
    emitEvents: boolean,
    confirmId?: string,
  ) {
    if (source.kind === "handoff") {
      const events = yield* Effect.try({
        try: () => readHandoffSource(source, emitEvents),
        catch: readError,
      }).pipe(
        Effect.orElseSucceed((error) => {
          if (isBoardPathValidationError(error)) forgetSource(source, "source-missing", emitEvents);
          return [];
        }),
      );
      if (events.length) yield* PubSub.publishAll(pubsub, events);
      return;
    }

    if (!NodeFS.existsSync(source.path)) {
      forgetSource(source, "source-missing", emitEvents);
      return;
    }
    return yield* Effect.acquireUseRelease(
      Effect.try({
        try: () =>
          openValidatedFile(source.path, source.kind, options.allowedRoots, pinnedRoots, "read"),
        catch: readError,
      }),
      ({ fd, stat }) => ingest(source, fd, stat, emitEvents, confirmId),
      ({ fd }) => Effect.sync(() => NodeFS.closeSync(fd)),
    ).pipe(
      Effect.orElseSucceed((error) => {
        if (isBoardPathValidationError(error)) forgetSource(source, "source-missing", emitEvents);
        return undefined;
      }),
    );
  });

  const refreshSource = (source: WatchedSource, emitEvents: boolean) =>
    source.lock.withPermits(1)(scanSource(source, emitEvents));

  const refreshAll = (emitEvents: boolean) =>
    Effect.forEach([...sources.values()], (source) => refreshSource(source, emitEvents), {
      discard: true,
    });

  const attachWatcher = (source: WatchedSource) => {
    if (source.watcher) return;
    const dir = NodePath.dirname(source.path);
    const base = NodePath.basename(source.path);
    if (!NodeFS.existsSync(dir)) return;
    try {
      source.watcher = NodeFS.watch(dir, (_eventType, filename) => {
        if (filename && filename.toString() !== base) return;
        if (pending.has(source)) return;
        pending.add(source);
        Queue.offerUnsafe(changes, source);
      });
      source.watcher.on("error", () => {
        source.watcher?.close();
        source.watcher = null;
      });
    } catch {
      source.watcher = null;
    }
  };

  yield* Effect.gen(function* () {
    const source = yield* Queue.take(changes);
    pending.delete(source);
    yield* refreshSource(source, true);
  }).pipe(Effect.forever, Effect.forkScoped);

  yield* refreshAll(false);
  attachWatcher(primarySource);

  const pollMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  yield* Effect.gen(function* () {
    for (const source of sources.values()) {
      if (source.watcher) continue;
      attachWatcher(source);
      yield* refreshSource(source, true);
    }
  }).pipe(Effect.repeat(Schedule.spaced(Duration.millis(pollMs))), Effect.forkScoped);
  // Watched files report their own changes; this catches one a watcher missed.
  yield* refreshAll(true).pipe(
    Effect.delay(Duration.minutes(1)),
    Effect.forever,
    Effect.forkScoped,
  );

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const source of sources.values()) {
        source.watcher?.close();
        source.watcher = null;
      }
    }),
  );

  const buildSourcesList = (): ReadonlyArray<BoardRegisteredSource> =>
    [...sources.values()].map((source) => ({
      id: source.id,
      label: source.label,
      kind: source.kind,
      ...(source.mission !== undefined ? { mission: source.mission } : {}),
      byteOffset: source.byteOffset,
      updatedAt: source.updatedAt,
    }));

  const buildSnapshot = Effect.fn("BoardStreamService.snapshot")(function* (
    query?: BoardSnapshotOptions,
  ) {
    yield* refreshAll(true);
    const telemetry = yield* sampleTelemetry;
    let filtered = records.map((rec) => rec.entry);
    if (query?.mission) {
      const target = query.mission.toLowerCase();
      filtered = filtered.filter(
        (entry) =>
          entry.mission.toLowerCase() === target ||
          entry.projectSlug?.toLowerCase() === target ||
          entry.room?.toLowerCase() === target,
      );
    }
    if (query?.kind) {
      filtered = filtered.filter((entry) => entry.kind === query.kind);
    }
    if (query?.sinceCursor !== undefined && Number.isFinite(query.sinceCursor)) {
      const minSeq = Math.max(0, Math.floor(query.sinceCursor));
      filtered = filtered.filter((entry) => entry.seq === undefined || entry.seq > minSeq);
    }
    const limit = Math.min(MAX_CACHED_ENTRIES, Math.max(1, query?.limit ?? DEFAULT_SNAPSHOT_LIMIT));
    const isCatchUp =
      query?.sinceCursor !== undefined &&
      Number.isFinite(query.sinceCursor) &&
      query.sinceCursor > 0;
    const sliced =
      filtered.length > limit
        ? isCatchUp
          ? filtered.slice(0, limit)
          : filtered.slice(-limit)
        : filtered;
    const snapshotCursor =
      isCatchUp && sliced.length < filtered.length ? (sliced.at(-1)?.seq ?? nextSeq) : nextSeq;
    return {
      entries: sliced,
      cursor: snapshotCursor,
      sources: buildSourcesList(),
      handoffs: [...handoffs.values()],
      telemetry,
    };
  });

  const post = Effect.fn("BoardStreamService.post")(function* (
    input: BoardPostRequest,
    postOptions?: BoardPostOptions,
  ) {
    if (!input.msg.trim()) {
      return yield* new BoardPathValidationError({ message: "A board message cannot be blank." });
    }
    const targetSource = input.sourceId ? sources.get(input.sourceId) : primarySource;
    if (!targetSource || targetSource.kind === "handoff") {
      return yield* new BoardPathValidationError({
        message: `Unknown or non-appendable board source: ${input.sourceId ?? "primary"}`,
      });
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const host = NodeOS.hostname().split(".")[0] ?? "local";
    const kind: BoardEntryKind = input.kind ?? "chat";
    const authorKind: BoardAuthorKind = postOptions?.authorKind ?? "agent";
    const entryId = `srv:${NodeCrypto.randomUUID()}`;
    if (authorKind === "user") {
      authenticatedUserIds.add(makeUserAuthToken(entryId, input.from, input.msg, nowIso));
      while (authenticatedUserIds.size > MAX_CACHED_ENTRIES * 2) {
        const oldest = authenticatedUserIds.values().next().value;
        if (oldest === undefined) break;
        authenticatedUserIds.delete(oldest);
      }
    }

    const rawRecord: Record<string, unknown> = {
      id: entryId,
      ts: nowIso,
      host,
      mission: input.mission,
      from: input.from,
      authorKind,
      kind,
      msg: input.msg,
      ...(input.projectSlug !== undefined ? { projectSlug: input.projectSlug } : {}),
      ...(input.room !== undefined ? { room: input.room } : {}),
      ...(input.tier !== undefined ? { tier: input.tier } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
      ...(input.locks !== undefined ? { locks: input.locks } : {}),
      ...(input.pointer !== undefined ? { pointer: input.pointer } : {}),
      ...(input.verifier !== undefined ? { verifier: input.verifier } : {}),
      ...(input.audit !== undefined ? { audit: input.audit } : {}),
      ...(input.breaker !== undefined ? { breaker: input.breaker } : {}),
      ...(input.bestOfTwo !== undefined ? { bestOfTwo: input.bestOfTwo } : {}),
      ...(input.handoff !== undefined ? { handoff: input.handoff } : {}),
      ...(input.media !== undefined ? { media: input.media } : {}),
    };

    const serialized = yield* encodeJsonLine(rawRecord).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to serialize board entry.", { errorTag: cause._tag }),
      ),
      Effect.mapError(
        () =>
          new BoardOperationError({
            message: "Failed to serialize board entry.",
          }),
      ),
    );
    if (Buffer.byteLength(serialized, "utf8") > MAX_LINE_BYTES) {
      return yield* new BoardPathValidationError({
        message: `Board entry exceeds maximum size (${MAX_LINE_BYTES} bytes).`,
      });
    }

    return yield* targetSource.lock.withPermits(1)(
      appendAndConfirm(targetSource, serialized, entryId),
    );
  });

  const appendAndConfirm = Effect.fnUntraced(function* (
    targetSource: WatchedSource,
    serialized: string,
    entryId: string,
  ) {
    yield* Effect.try({
      try: () => {
        let needsLeadingNewline = false;
        if (NodeFS.existsSync(targetSource.path)) {
          const check = openValidatedFile(
            targetSource.path,
            targetSource.kind,
            options.allowedRoots,
            pinnedRoots,
            "read",
          );
          try {
            if (check.stat.size > 0) {
              const tail = Buffer.alloc(1);
              const readCount = NodeFS.readSync(check.fd, tail, 0, 1, check.stat.size - 1);
              if (readCount === 1 && tail[0] !== 0x0a) {
                needsLeadingNewline = true;
              }
            }
          } finally {
            NodeFS.closeSync(check.fd);
          }
        }

        const { fd } = openValidatedFile(
          targetSource.path,
          targetSource.kind,
          options.allowedRoots,
          pinnedRoots,
          "append",
        );
        try {
          const payload = needsLeadingNewline ? `\n${serialized}\n` : `${serialized}\n`;
          NodeFS.writeFileSync(fd, payload, "utf8");
          NodeFS.fsyncSync(fd);
        } finally {
          NodeFS.closeSync(fd);
        }
      },
      catch: (cause) =>
        isBoardPathValidationError(cause)
          ? cause
          : new BoardOperationError({
              message: "Failed to append board entry.",
            }),
    });

    attachWatcher(targetSource);
    const matched = yield* scanSource(targetSource, true, entryId);
    if (!matched) {
      return yield* new BoardOperationError({
        message: "Posted board entry was not confirmed in the ingested feed.",
      });
    }

    return {
      ok: true as const,
      entry: matched,
      cursor: matched.seq ?? nextSeq,
    };
  });

  const registerSource = Effect.fn("BoardStreamService.registerSource")(function* (
    input: BoardRegisterSourceRequest,
  ) {
    const resolved = yield* Effect.try({
      try: () => validateBoardSourcePath(input.path, input.kind, options.allowedRoots, pinnedRoots),
      catch: (cause) =>
        isBoardPathValidationError(cause)
          ? cause
          : new BoardPathValidationError({ message: "Source path validation failed." }),
    });

    const existing = [...sources.values()].find((source) => source.path === resolved);
    if (existing) {
      yield* refreshSource(existing, true);
      return {
        ok: true as const,
        source: {
          id: existing.id,
          label: existing.label,
          kind: existing.kind,
          ...(existing.mission !== undefined ? { mission: existing.mission } : {}),
          byteOffset: existing.byteOffset,
          updatedAt: existing.updatedAt,
        },
      };
    }

    if (sources.size >= MAX_REGISTERED_SOURCES) {
      return yield* new BoardPathValidationError({
        message: `Maximum registered board sources (${MAX_REGISTERED_SOURCES}) reached.`,
      });
    }

    const id = `${input.kind}-${NodeCrypto.createHash("sha256").update(resolved).digest("hex").slice(0, 10)}`;
    const rawLabel =
      input.label?.trim() ||
      `${NodePath.basename(NodePath.dirname(resolved))}/${NodePath.basename(resolved)}`;
    const label = clampSourceLabel(rawLabel);

    const watched: WatchedSource = {
      id,
      label,
      kind: input.kind,
      path: resolved,
      ...(input.mission !== undefined ? { mission: input.mission } : {}),
      byteOffset: 0,
      fileIdentity: null,
      updatedAt: null,
      watcher: null,
      lock: Semaphore.makeUnsafe(1),
      discardingLine: false,
    };
    sources.set(id, watched);
    attachWatcher(watched);
    yield* refreshSource(watched, true);

    return {
      ok: true as const,
      source: {
        id: watched.id,
        label: watched.label,
        kind: watched.kind,
        ...(watched.mission !== undefined ? { mission: watched.mission } : {}),
        byteOffset: watched.byteOffset,
        updatedAt: watched.updatedAt,
      },
    };
  });

  const subscribe = (
    sinceCursor?: number,
  ): Effect.Effect<Stream.Stream<BoardStreamEvent>, BoardOperationError> => {
    const liveStream = Stream.unwrap(
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(pubsub);
        const snap = yield* buildSnapshot({ limit: MAX_CACHED_ENTRIES });
        const oldest = snap.entries[0]?.seq ?? 0;
        const since = sinceCursor ?? 0;
        const initialEvents: BoardStreamEvent[] = [];
        const resetReason =
          since <= 0
            ? null
            : since > snap.cursor
              ? "cursor-ahead"
              : lastResetSeq > since
                ? "rotated-while-disconnected"
                : since + 1 < oldest
                  ? "cursor-evicted"
                  : null;
        if (resetReason)
          initialEvents.push({ type: "reset", cursor: snap.cursor, reason: resetReason });
        const entries =
          since > 0 && !resetReason
            ? snap.entries.filter((entry) => (entry.seq ?? 0) > since)
            : snap.entries.slice(-DEFAULT_SNAPSHOT_LIMIT);
        initialEvents.push({ type: "snapshot", snapshot: { ...snap, entries } });

        // Subscribe before reading. Suppress everything already reflected in this snapshot,
        // and tell a stalled client to resync if the sliding queue has overtaken it.
        let cursor = snap.cursor;
        const tail = Stream.fromSubscription(sub).pipe(
          Stream.filter((event) => !("cursor" in event) || event.cursor > cursor),
          Stream.map((event): BoardStreamEvent => {
            if (!("cursor" in event)) return event;
            const missed = event.cursor !== cursor + 1;
            cursor = event.cursor;
            return missed && event.type === "entry"
              ? { type: "reset", cursor, reason: "cursor-evicted" }
              : event;
          }),
        );
        return Stream.concat(Stream.fromIterable(initialEvents), tail);
      }),
    );

    return Effect.succeed(liveStream);
  };

  return {
    snapshot: buildSnapshot,
    post,
    registerSource,
    subscribe,
    telemetry: sampleTelemetry,
  };
});

export const layer = Layer.effect(
  BoardStreamService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const serverEnv = yield* ServerEnvironment.ServerEnvironment;
    const descriptor = yield* serverEnv.getDescriptor;
    const boardConfig = resolveDefaultBoardConfig(config.stateDir);
    return yield* makeBoardStreamService({
      ...boardConfig,
      environmentId: descriptor.environmentId,
    });
  }),
);
