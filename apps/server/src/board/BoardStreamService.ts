// @effect-diagnostics nodeBuiltinImport:off - Low-level fs.watch, O_NOFOLLOW/O_NONBLOCK fstat, bounded pread, O_APPEND fsync, and optional nvidia-smi probe require Node builtins directly.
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
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

const MAX_CACHED_ENTRIES = 500;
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
}

interface CachedEntryRecord {
  readonly sourceId: string;
  readonly entry: BoardEntry;
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const rel = NodePath.relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

interface PinnedRoot {
  readonly path: string;
  readonly dev?: number | undefined;
  readonly ino?: number | undefined;
}

function pinAllowedRoots(allowedRoots: ReadonlyArray<string>): ReadonlyArray<PinnedRoot> {
  return allowedRoots
    .filter((root) => root.length > 0)
    .map((root) => {
      const abs = NodePath.resolve(root);
      if (!NodeFS.existsSync(abs)) return { path: abs };
      const real = NodeFS.realpathSync(abs);
      const st = NodeFS.lstatSync(real);
      return { path: real, dev: st.dev, ino: st.ino };
    });
}

function assertPinnedRootUnchanged(root: PinnedRoot): void {
  if (root.dev === undefined || root.ino === undefined) return;
  if (!NodeFS.existsSync(root.path)) {
    throw new BoardPathValidationError({ message: "Pinned allowed root no longer exists." });
  }
  const st = NodeFS.lstatSync(root.path);
  if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== root.dev || st.ino !== root.ino) {
    throw new BoardPathValidationError({
      message: "Pinned allowed root changed or was redirected.",
    });
  }
}

function resolveNearestExistingRealpath(targetPath: string): string {
  const missingSegments: string[] = [];
  let cursor = targetPath;
  while (!NodeFS.existsSync(cursor)) {
    const parent = NodePath.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(NodePath.basename(cursor));
    cursor = parent;
  }
  const baseReal = NodeFS.existsSync(cursor) ? NodeFS.realpathSync(cursor) : cursor;
  return missingSegments.length === 0 ? baseReal : NodePath.join(baseReal, ...missingSegments);
}

/**
 * Walks every directory component beneath the matching pinned root, rejecting any symlink
 * ancestor component (and optionally creating missing subdirectories step-by-step).
 */
function ensureNoSymlinkAncestors(
  targetPath: string,
  pinnedRoots: ReadonlyArray<PinnedRoot>,
  createMissingDirs: boolean,
): PinnedRoot {
  const matchedRoot = pinnedRoots.find((root) => isWithinRoot(targetPath, root.path));
  if (!matchedRoot) {
    throw new BoardPathValidationError({
      message: "Source path resolves outside allowed workspace directories.",
    });
  }
  assertPinnedRootUnchanged(matchedRoot);
  const rel = NodePath.relative(matchedRoot.path, targetPath);
  const parts = rel.split(NodePath.sep).filter((part) => part.length > 0);
  const dirParts = parts.slice(0, -1);

  let current = matchedRoot.path;
  if (NodeFS.existsSync(current)) {
    const rootStat = NodeFS.lstatSync(current);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new BoardPathValidationError({
        message: "Allowed root directory is invalid or a symbolic link.",
      });
    }
  } else if (createMissingDirs) {
    NodeFS.mkdirSync(current, { recursive: true });
  }

  for (const segment of dirParts) {
    current = NodePath.join(current, segment);
    if (NodeFS.existsSync(current)) {
      const st = NodeFS.lstatSync(current);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new BoardPathValidationError({
          message: "Ancestor path component is a symbolic link or non-directory.",
        });
      }
    } else if (createMissingDirs) {
      NodeFS.mkdirSync(current, { mode: 0o700 });
      const st = NodeFS.lstatSync(current);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new BoardPathValidationError({
          message: "Created ancestor component failed directory verification.",
        });
      }
    } else {
      break;
    }
  }
  return matchedRoot;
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
  const pinnedRoots = pinnedRootsInput ?? pinAllowedRoots(allowedRoots);
  // Walk ancestors on the resolved path against pinned roots before resolving target.
  const resolved = resolveNearestExistingRealpath(normalized);
  ensureNoSymlinkAncestors(resolved, pinnedRoots, false);

  if (NodeFS.existsSync(normalized)) {
    const lstat = NodeFS.lstatSync(normalized);
    if (lstat.isSymbolicLink()) {
      throw new BoardPathValidationError({
        message: "Source path must not be a symbolic link.",
      });
    }
    if (!lstat.isFile()) {
      throw new BoardPathValidationError({
        message: "Source path must point to a regular file.",
      });
    }
  }

  return resolved;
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

export function resolveDefaultBoardPath(stateDir: string): string {
  const fromEnv = process.env.T3_BOARD_PATH?.trim();
  if (fromEnv) return NodePath.resolve(fromEnv);
  const developerBoard = NodePath.join(
    NodeOS.homedir(),
    "Developer",
    "system",
    "board",
    "board.jsonl",
  );
  if (NodeFS.existsSync(developerBoard) || NodeFS.existsSync(NodePath.dirname(developerBoard))) {
    return developerBoard;
  }
  return NodePath.join(stateDir, "board", "board.jsonl");
}

export function resolveDefaultAllowedRoots(
  stateDir: string,
  primaryBoardPath: string,
): ReadonlyArray<string> {
  const roots = new Set<string>([
    NodePath.resolve(stateDir),
    NodePath.dirname(NodePath.resolve(primaryBoardPath)),
  ]);
  const devDir = NodePath.join(NodeOS.homedir(), "Developer");
  if (NodeFS.existsSync(devDir)) {
    roots.add(NodePath.resolve(devDir));
  }
  const extraRoots = process.env.T3_BOARD_ALLOWED_ROOTS?.split(NodePath.delimiter) ?? [];
  for (const root of extraRoots) {
    const trimmed = root.trim();
    if (trimmed) roots.add(NodePath.resolve(trimmed));
  }
  return [...roots];
}

export const makeBoardStreamService = Effect.fn("BoardStreamService.make")(function* (
  options: BoardStreamServiceOptions,
) {
  const services = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(services);
  const pubsub = yield* PubSub.sliding<BoardStreamEvent>(PUBSUB_SLIDING_CAPACITY);
  const sources = new Map<string, WatchedSource>();
  const records: CachedEntryRecord[] = [];
  const seenIds = new Set<string>();
  const pinnedRoots = pinAllowedRoots(options.allowedRoots);
  const authenticatedUserIds = new Set<string>();
  const handoffs = new Map<string, BoardHandoffMeta>();
  let nextSeq = 0;
  let lastResetSeq = 0;

  let gpuCache: {
    sampledAtMs: number;
    usedMiB?: number | undefined;
    totalMiB?: number | undefined;
  } = { sampledAtMs: 0 };

  const primaryPath = validateBoardSourcePath(
    options.primaryBoardPath,
    "board",
    options.allowedRoots,
    pinnedRoots,
  );

  const primarySource: WatchedSource = {
    id: "primary",
    label: clampSourceLabel(NodePath.basename(primaryPath)),
    kind: "board",
    path: primaryPath,
    byteOffset: 0,
    fileIdentity: null,
    updatedAt: null,
    watcher: null,
  };
  sources.set(primarySource.id, primarySource);

  const sampleGpuMemory = (nowMs: number): { usedMiB?: number; totalMiB?: number } => {
    if (options.enableGpuProbe === false || !NodeFS.existsSync("/usr/bin/nvidia-smi")) return {};
    if (nowMs - gpuCache.sampledAtMs < GPU_CACHE_TTL_MS) {
      return {
        ...(gpuCache.usedMiB !== undefined ? { usedMiB: gpuCache.usedMiB } : {}),
        ...(gpuCache.totalMiB !== undefined ? { totalMiB: gpuCache.totalMiB } : {}),
      };
    }
    gpuCache.sampledAtMs = nowMs;
    try {
      const res = NodeChildProcess.spawnSync(
        "nvidia-smi",
        ["--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"],
        { encoding: "utf8", timeout: 1_500 },
      );
      if (res.status === 0 && res.stdout) {
        const firstLine = res.stdout.trim().split("\n")[0] ?? "";
        const parts = firstLine.split(",").map((p) => Number.parseInt(p.trim(), 10));
        const used = parts[0];
        const total = parts[1];
        if (
          used !== undefined &&
          total !== undefined &&
          Number.isFinite(used) &&
          Number.isFinite(total)
        ) {
          gpuCache = { sampledAtMs: nowMs, usedMiB: used, totalMiB: total };
          return { usedMiB: used, totalMiB: total };
        }
      }
    } catch {
      // Non-GPU host or nvidia-smi unavailable.
    }
    return {};
  };

  const sampleTelemetry: Effect.Effect<BoardHostTelemetry> = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const sampledAt = DateTime.formatIso(yield* DateTime.now);
    const totalMem = NodeOS.totalmem();
    const freeMem = NodeOS.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const load1m = NodeOS.loadavg()[0] ?? 0;
    const gpu = sampleGpuMemory(nowMs);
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

  const readJsonlSourceBatch = (
    source: WatchedSource,
    emitEvents: boolean,
    fallbackIso: string,
  ): { readonly events: ReadonlyArray<BoardStreamEvent>; readonly hasMore: boolean } => {
    const emitted: BoardStreamEvent[] = [];
    if (!NodeFS.existsSync(source.path)) {
      if (source.byteOffset > 0) {
        source.byteOffset = 0;
        source.fileIdentity = null;
        evictSourceEntries(source.id);
        lastResetSeq = nextSeq + 1;
        if (emitEvents) {
          emitted.push({ type: "reset", cursor: nextSeq, reason: "source-missing" });
        }
      }
      return { events: emitted, hasMore: false };
    }

    const { fd, stat } = openValidatedFile(
      source.path,
      source.kind,
      options.allowedRoots,
      pinnedRoots,
      "read",
    );
    try {
      const identity = `${stat.dev}:${stat.ino}`;
      const rotated =
        (source.fileIdentity !== null && source.fileIdentity !== identity) ||
        stat.size < source.byteOffset;

      if (rotated) {
        source.byteOffset = 0;
        source.fileIdentity = identity;
        evictSourceEntries(source.id);
        lastResetSeq = nextSeq + 1;
        if (emitEvents) {
          emitted.push({ type: "reset", cursor: nextSeq, reason: "rotated-or-truncated" });
        }
      } else if (source.fileIdentity === null) {
        source.fileIdentity = identity;
      }

      if (stat.size === source.byteOffset) {
        return { events: emitted, hasMore: false };
      }

      const remaining = stat.size - source.byteOffset;
      const chunkLen = Math.min(MAX_READ_CHUNK_BYTES, remaining);
      const buf = Buffer.alloc(chunkLen);
      const bytesRead = NodeFS.readSync(fd, buf, 0, chunkLen, source.byteOffset);
      if (bytesRead <= 0) {
        return { events: emitted, hasMore: false };
      }

      const slice = buf.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        if (bytesRead >= MAX_LINE_BYTES) {
          source.byteOffset += bytesRead;
          return { events: emitted, hasMore: source.byteOffset < stat.size };
        }
        return { events: emitted, hasMore: false };
      }

      const startOffset = source.byteOffset;
      let lineStart = 0;
      let acceptedInBatch = 0;
      let consumedBytes = 0;

      for (let i = 0; i <= lastNewline; i++) {
        if (slice[i] === 0x0a) {
          const lineBuf = slice.subarray(lineStart, i);
          const lineOffset = startOffset + lineStart;
          const lineStr = lineBuf.toString("utf8").replace(/\r$/, "");
          const candidateSeq = nextSeq + 1;
          const entry = parseJsonlLine(
            lineStr,
            source,
            lineOffset,
            candidateSeq,
            fallbackIso,
            authenticatedUserIds,
            options.environmentId,
          );
          consumedBytes = i + 1;
          lineStart = i + 1;
          if (entry && pushEntry(source.id, entry)) {
            nextSeq = candidateSeq;
            acceptedInBatch++;
            if (emitEvents) {
              emitted.push({ type: "entry", entry, cursor: nextSeq });
            }
            if (acceptedInBatch >= MAX_EVENTS_PER_REFRESH) {
              break;
            }
          }
        }
      }

      source.byteOffset = startOffset + consumedBytes;
      source.updatedAt = stat.mtime.toISOString();
      return { events: emitted, hasMore: source.byteOffset < stat.size };
    } finally {
      NodeFS.closeSync(fd);
    }
  };

  const readHandoffSource = (
    source: WatchedSource,
    emitEvents: boolean,
  ): ReadonlyArray<BoardStreamEvent> => {
    if (!NodeFS.existsSync(source.path)) {
      if (handoffs.delete(source.id)) {
        source.updatedAt = null;
        source.byteOffset = 0;
        source.fileIdentity = null;
        return emitEvents ? [{ type: "reset", cursor: nextSeq, reason: "handoff-removed" }] : [];
      }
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

  const refreshSource = Effect.fn("BoardStreamService.refreshSource")(function* (
    source: WatchedSource,
    emitEvents: boolean,
  ) {
    if (source.kind === "handoff") {
      const events = yield* Effect.sync(() => {
        try {
          return readHandoffSource(source, emitEvents);
        } catch {
          return [] as ReadonlyArray<BoardStreamEvent>;
        }
      });
      if (events.length > 0) {
        yield* Effect.forEach(events, (event) => PubSub.publish(pubsub, event), { discard: true });
      }
      return;
    }

    const maxBatches = 16;
    for (let batch = 0; batch < maxBatches; batch++) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const result = yield* Effect.sync(() => {
        try {
          return readJsonlSourceBatch(source, emitEvents, nowIso);
        } catch {
          return { events: [] as ReadonlyArray<BoardStreamEvent>, hasMore: false };
        }
      });
      if (result.events.length > 0) {
        yield* Effect.forEach(result.events, (event) => PubSub.publish(pubsub, event), {
          discard: true,
        });
      }
      if (!result.hasMore) break;
      yield* Effect.yieldNow;
    }
  });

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
        runFork(refreshSource(source, true));
      });
      source.watcher.on("error", () => {
        source.watcher?.close();
        source.watcher = null;
      });
    } catch {
      source.watcher = null;
    }
  };

  yield* refreshAll(false);
  attachWatcher(primarySource);

  const pollMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  yield* Effect.gen(function* () {
    for (const source of sources.values()) {
      if (!source.watcher) attachWatcher(source);
    }
    yield* refreshAll(true);
  }).pipe(Effect.repeat(Schedule.spaced(Duration.millis(pollMs))), Effect.forkScoped);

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
    const limit = Math.min(500, Math.max(1, query?.limit ?? 200));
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
      sliced.length > 0 ? (sliced[sliced.length - 1]?.seq ?? nextSeq) : nextSeq;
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
      Effect.mapError(
        (cause) =>
          new BoardOperationError({
            message: `Failed to serialize board entry: ${String(cause)}`,
          }),
      ),
    );
    if (Buffer.byteLength(serialized, "utf8") > MAX_LINE_BYTES) {
      return yield* new BoardPathValidationError({
        message: `Board entry exceeds maximum size (${MAX_LINE_BYTES} bytes).`,
      });
    }

    // Drain any unread backlog first so the newly appended record is confirmed cleanly in-order.
    yield* refreshSource(targetSource, true);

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
          NodeFS.writeSync(fd, payload, null, "utf8");
          NodeFS.fsyncSync(fd);
        } finally {
          NodeFS.closeSync(fd);
        }
      },
      catch: (cause) =>
        isBoardPathValidationError(cause)
          ? cause
          : new BoardOperationError({
              message: `Failed to append board entry: ${String(cause)}`,
            }),
    });

    attachWatcher(targetSource);
    yield* refreshSource(targetSource, true);

    const matched = records.find((rec) => rec.entry.id === entryId)?.entry;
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
          : new BoardPathValidationError({ message: String(cause) }),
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
        const snap = yield* buildSnapshot(
          sinceCursor !== undefined && sinceCursor > 0 ? { sinceCursor } : undefined,
        );
        const boundaryCursor = snap.cursor;
        const oldestCachedSeq = records[0]?.entry.seq ?? 0;
        const missedRingWindow =
          sinceCursor !== undefined &&
          sinceCursor > 0 &&
          oldestCachedSeq > 0 &&
          sinceCursor + 1 < oldestCachedSeq;
        const missedRotation =
          sinceCursor !== undefined && sinceCursor > 0 && lastResetSeq > sinceCursor;

        const initialEvents: BoardStreamEvent[] = [];
        if (
          (sinceCursor !== undefined && sinceCursor > boundaryCursor) ||
          missedRingWindow ||
          missedRotation
        ) {
          initialEvents.push({
            type: "reset",
            cursor: boundaryCursor,
            reason: missedRotation
              ? "rotated-while-disconnected"
              : missedRingWindow
                ? "cursor-evicted"
                : "cursor-ahead",
          });
          const fullSnap = yield* buildSnapshot();
          initialEvents.push({ type: "snapshot", snapshot: fullSnap });
        } else {
          initialEvents.push({ type: "snapshot", snapshot: snap });
        }

        const tail = Stream.fromSubscription(sub).pipe(
          Stream.filter((event) => {
            if (event.type === "entry" && event.cursor <= boundaryCursor) {
              return false;
            }
            return true;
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
    const primaryBoardPath = resolveDefaultBoardPath(config.stateDir);
    const allowedRoots = resolveDefaultAllowedRoots(config.stateDir, primaryBoardPath);
    return yield* makeBoardStreamService({
      primaryBoardPath,
      allowedRoots,
      environmentId: descriptor.environmentId,
    });
  }),
);
