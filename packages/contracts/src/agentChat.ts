import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  type ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  OrchestratorMcpEnvironmentTarget,
  type OrchestratorMcpTaskRole,
} from "./orchestratorMcp.ts";
import { THREAD_TAG_MAX_LENGTH } from "./threadTags.ts";

export const BOARD_SNAPSHOT_PATH = "/api/board/snapshot";
export const BOARD_STREAM_PATH = "/api/board/stream";
export const BOARD_POST_PATH = "/api/board/post";
export const BOARD_REGISTER_PATH = "/api/board/register";

export const AgentOrgTier = Schema.Literals([
  "chief-orch",
  "sub-orch",
  "senior-lead",
  "helper",
  "reader",
  "contractor",
  "solo",
]);
export type AgentOrgTier = typeof AgentOrgTier.Type;

/**
 * A tag about one thread alone. Subagents and forks start with a copy of their parent's tags, so
 * it names its thread and means nothing on any other.
 */
export const ownThreadTag = (name: string, threadId: ThreadId): string =>
  `${name}:${threadId.slice(name.length + 1 - THREAD_TAG_MAX_LENGTH)}`;

/** The tag a delegated thread keeps its role under, so a client can tell a review from a build. */
export const delegateRoleTag = (role: OrchestratorMcpTaskRole, threadId: ThreadId) =>
  ownThreadTag(`delegate-role:${role}`, threadId);

export const SwarmPhase = Schema.Literals(["explore", "build", "integrate", "audit", "idle"]);
export type SwarmPhase = typeof SwarmPhase.Type;

export const SwarmScaleMode = Schema.Literals(["wide", "balanced", "narrow", "surgical"]);
export type SwarmScaleMode = typeof SwarmScaleMode.Type;

export const BoardAuthorKind = Schema.Literals(["user", "agent", "system"]);
export type BoardAuthorKind = typeof BoardAuthorKind.Type;

export const BoardEntryKind = Schema.Literals([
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
export type BoardEntryKind = typeof BoardEntryKind.Type;

export const BoardPointerMeta = Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(200)),
  summaryLines: Schema.Array(Schema.String.check(Schema.isMaxLength(400))).check(
    Schema.isMaxLength(6),
  ),
  path: Schema.String.check(Schema.isMaxLength(500)),
  sha256: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
  sizeBytes: Schema.optional(NonNegativeInt),
});
export type BoardPointerMeta = typeof BoardPointerMeta.Type;

export const BoardVerifierMeta = Schema.Struct({
  command: Schema.String.check(Schema.isMaxLength(240)),
  exitCode: Schema.Int,
  passedCount: Schema.optional(NonNegativeInt),
  totalCount: Schema.optional(NonNegativeInt),
  durationMs: Schema.optional(NonNegativeInt),
});
export type BoardVerifierMeta = typeof BoardVerifierMeta.Type;

export const BoardAuditFinding = Schema.Struct({
  id: Schema.String.check(Schema.isMaxLength(64)),
  severity: Schema.Literals(["P0", "P1", "P2"]),
  location: Schema.String.check(Schema.isMaxLength(260)),
  summary: Schema.String.check(Schema.isMaxLength(600)),
  assignedTo: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
});
export type BoardAuditFinding = typeof BoardAuditFinding.Type;

export const BoardAuditMeta = Schema.Struct({
  round: NonNegativeInt,
  maxRounds: NonNegativeInt,
  verdict: Schema.Literals(["PASS", "FAIL"]),
  blindContext: Schema.Boolean,
  counts: Schema.Struct({
    p0: NonNegativeInt,
    p1: NonNegativeInt,
    p2: NonNegativeInt,
  }),
  findings: Schema.Array(BoardAuditFinding).check(Schema.isMaxLength(50)),
});
export type BoardAuditMeta = typeof BoardAuditMeta.Type;

export const BoardBreakerMeta = Schema.Struct({
  kind: Schema.Literals(["runtime-cap", "identical-fail", "audit-cap", "context-cap"]),
  current: Schema.Number,
  limit: Schema.Number,
  unit: Schema.String.check(Schema.isMaxLength(32)),
  agentRef: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  summary: Schema.String.check(Schema.isMaxLength(400)),
});
export type BoardBreakerMeta = typeof BoardBreakerMeta.Type;

export const BoardBestOfTwoCandidate = Schema.Struct({
  id: Schema.String.check(Schema.isMaxLength(64)),
  label: Schema.String.check(Schema.isMaxLength(120)),
  headline: Schema.String.check(Schema.isMaxLength(200)),
  summary: Schema.String.check(Schema.isMaxLength(600)),
  metrics: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(80))).check(Schema.isMaxLength(6)),
  ),
  picked: Schema.optional(Schema.Boolean),
});
export type BoardBestOfTwoCandidate = typeof BoardBestOfTwoCandidate.Type;

export const BoardBestOfTwoMeta = Schema.Struct({
  decisionId: Schema.String.check(Schema.isMaxLength(120)),
  prompt: Schema.String.check(Schema.isMaxLength(400)),
  candidates: Schema.Array(BoardBestOfTwoCandidate).check(Schema.isMaxLength(4)),
  pickedId: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
});
export type BoardBestOfTwoMeta = typeof BoardBestOfTwoMeta.Type;

export const BoardHandoffMeta = Schema.Struct({
  retiredAgent: Schema.String.check(Schema.isMaxLength(120)),
  handoffPath: Schema.String.check(Schema.isMaxLength(500)),
  contextUsedK: Schema.optional(NonNegativeInt),
  contextLimitK: Schema.optional(NonNegativeInt),
  nextOwner: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  summary: Schema.optional(Schema.String.check(Schema.isMaxLength(600))),
  ts: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
});
export type BoardHandoffMeta = typeof BoardHandoffMeta.Type;

export const BoardMediaMeta = Schema.Struct({
  kind: Schema.Literals(["image", "diff", "artifact"]),
  title: Schema.String.check(Schema.isMaxLength(200)),
  caption: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
  path: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  url: Schema.optional(Schema.String.check(Schema.isMaxLength(2000))),
  badge: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
  diffPreview: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(400))).check(Schema.isMaxLength(40)),
  ),
});
export type BoardMediaMeta = typeof BoardMediaMeta.Type;

export const BoardEntry = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  ts: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  host: Schema.String.check(Schema.isMaxLength(120)),
  mission: Schema.String.check(Schema.isMaxLength(120)),
  projectSlug: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  room: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  from: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  authorKind: Schema.optional(BoardAuthorKind),
  kind: BoardEntryKind,
  msg: Schema.String.check(Schema.isMaxLength(16_000)),
  tier: Schema.optional(AgentOrgTier),
  model: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  threadId: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  environmentId: Schema.optional(EnvironmentId),
  replyTo: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  locks: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(260))).check(Schema.isMaxLength(24)),
  ),
  pointer: Schema.optional(BoardPointerMeta),
  verifier: Schema.optional(BoardVerifierMeta),
  audit: Schema.optional(BoardAuditMeta),
  breaker: Schema.optional(BoardBreakerMeta),
  bestOfTwo: Schema.optional(BoardBestOfTwoMeta),
  handoff: Schema.optional(BoardHandoffMeta),
  media: Schema.optional(BoardMediaMeta),
  sourceLabel: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  byteOffset: Schema.optional(NonNegativeInt),
  seq: Schema.optional(NonNegativeInt),
});
export type BoardEntry = typeof BoardEntry.Type;

export const BoardHostTelemetry = Schema.Struct({
  hostname: Schema.String.check(Schema.isMaxLength(120)),
  memoryUsedBytes: NonNegativeInt,
  memoryTotalBytes: NonNegativeInt,
  loadAvg1m: Schema.Number,
  gpuMemoryUsedMiB: Schema.optional(NonNegativeInt),
  gpuMemoryTotalMiB: Schema.optional(NonNegativeInt),
  sampledAt: Schema.String.check(Schema.isMaxLength(64)),
});
export type BoardHostTelemetry = typeof BoardHostTelemetry.Type;

export const BoardRegisteredSource = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  kind: Schema.Literals(["board", "warroom", "handoff"]),
  mission: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  byteOffset: NonNegativeInt,
  updatedAt: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
});
export type BoardRegisteredSource = typeof BoardRegisteredSource.Type;

export const BoardSnapshotQuery = Schema.Struct({
  mission: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  kind: Schema.optional(BoardEntryKind),
  limit: Schema.optional(Schema.String.check(Schema.isMaxLength(16))),
  sinceCursor: Schema.optional(Schema.String.check(Schema.isMaxLength(24))),
  includePeers: Schema.optional(Schema.String.check(Schema.isMaxLength(8))),
});
export type BoardSnapshotQuery = typeof BoardSnapshotQuery.Type;

export const BoardSnapshotResponse = Schema.Struct({
  entries: Schema.Array(BoardEntry),
  cursor: NonNegativeInt,
  sources: Schema.Array(BoardRegisteredSource),
  handoffs: Schema.Array(BoardHandoffMeta),
  telemetry: BoardHostTelemetry,
});
export type BoardSnapshotResponse = typeof BoardSnapshotResponse.Type;

export const BoardPostRequest = Schema.Struct({
  mission: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  from: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  kind: Schema.optional(BoardEntryKind),
  msg: TrimmedNonEmptyString.check(Schema.isMaxLength(16_000)),
  projectSlug: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  room: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  tier: Schema.optional(AgentOrgTier),
  model: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  threadId: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  replyTo: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  locks: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(260))).check(Schema.isMaxLength(24)),
  ),
  sourceId: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  pointer: Schema.optional(BoardPointerMeta),
  verifier: Schema.optional(BoardVerifierMeta),
  audit: Schema.optional(BoardAuditMeta),
  breaker: Schema.optional(BoardBreakerMeta),
  bestOfTwo: Schema.optional(BoardBestOfTwoMeta),
  handoff: Schema.optional(BoardHandoffMeta),
  media: Schema.optional(BoardMediaMeta),
});
export type BoardPostRequest = typeof BoardPostRequest.Type;

export const BoardPostResponse = Schema.Struct({
  ok: Schema.Literal(true),
  entry: BoardEntry,
  cursor: NonNegativeInt,
});
export type BoardPostResponse = typeof BoardPostResponse.Type;

export const BoardRegisterSourceRequest = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  kind: Schema.Literals(["warroom", "handoff"]),
  mission: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  label: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
});
export type BoardRegisterSourceRequest = typeof BoardRegisterSourceRequest.Type;

export const BoardRegisterSourceResponse = Schema.Struct({
  ok: Schema.Literal(true),
  source: BoardRegisteredSource,
});
export type BoardRegisterSourceResponse = typeof BoardRegisterSourceResponse.Type;

export const BoardStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    snapshot: BoardSnapshotResponse,
  }),
  Schema.Struct({
    type: Schema.Literal("entry"),
    entry: BoardEntry,
    cursor: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("handoff"),
    handoff: BoardHandoffMeta,
  }),
  Schema.Struct({
    type: Schema.Literal("telemetry"),
    telemetry: BoardHostTelemetry,
  }),
  Schema.Struct({
    type: Schema.Literal("reset"),
    cursor: NonNegativeInt,
    reason: Schema.String.check(Schema.isMaxLength(120)),
  }),
]);
export type BoardStreamEvent = typeof BoardStreamEvent.Type;

export const BoardMcpPostInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  mission: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  from: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  kind: Schema.optional(BoardEntryKind),
  msg: TrimmedNonEmptyString.check(Schema.isMaxLength(16_000)),
  projectSlug: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  room: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  tier: Schema.optional(AgentOrgTier),
  model: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  threadId: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  replyTo: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  locks: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(260))).check(Schema.isMaxLength(24)),
  ),
  pointer: Schema.optional(BoardPointerMeta),
  verifier: Schema.optional(BoardVerifierMeta),
  audit: Schema.optional(BoardAuditMeta),
  breaker: Schema.optional(BoardBreakerMeta),
  bestOfTwo: Schema.optional(BoardBestOfTwoMeta),
  handoff: Schema.optional(BoardHandoffMeta),
  media: Schema.optional(BoardMediaMeta),
});
export type BoardMcpPostInput = typeof BoardMcpPostInput.Type;

export const BoardMcpPostResult = BoardPostResponse;
export type BoardMcpPostResult = typeof BoardMcpPostResult.Type;

export const BoardMcpReadInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  mission: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  kind: Schema.optional(BoardEntryKind),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  sinceCursor: Schema.optional(NonNegativeInt),
});
export type BoardMcpReadInput = typeof BoardMcpReadInput.Type;

export const BoardMcpReadResult = BoardSnapshotResponse;
export type BoardMcpReadResult = typeof BoardMcpReadResult.Type;
