import type { PendingUserInputAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import type {
  AgentOrgTier,
  BoardAuditMeta,
  BoardBestOfTwoMeta,
  BoardBreakerMeta,
  BoardEntryKind,
  BoardHandoffMeta,
  BoardMediaMeta,
  BoardPointerMeta,
  BoardVerifierMeta,
  SwarmPhase,
  SwarmScaleMode,
} from "@t3tools/contracts/agentChat";
import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";

export type RoomKind = "live" | "needs-you" | "project" | "swarm" | "dm";

export type AgentChatSignalFilter =
  | "all"
  | "needs-you"
  | "verifiers"
  | "audits"
  | "pointers"
  | "media";

export type AgentChatTab = "chat" | "visuals" | "workers" | "seats" | "map";

export type ComposerDeliveryMode = "steer" | "queue" | "interrupt";

export type AgentMemberStatus =
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "interrupted"
  | "retired";

export interface AgentChatRoom {
  readonly id: string;
  readonly kind: RoomKind;
  readonly label: string;
  readonly subtitle: string;
  readonly projectSlug?: string | undefined;
  readonly parentRoomId?: string | undefined;
  readonly memberKey?: string | undefined;
  readonly unreadCount: number;
  readonly urgentCount: number;
  readonly activeCount: number;
  readonly memberIds: ReadonlyArray<string>;
  readonly isNested?: boolean | undefined;
}

export interface AgentChatMember {
  readonly id: string;
  /** The `@handle`; unique across every machine. */
  readonly key: string;
  /** The handle before a host or id suffix was added to tell two same-named agents apart. */
  readonly baseKey?: string | undefined;
  readonly name: string;
  readonly initials: string;
  readonly tier: AgentOrgTier;
  readonly roleLabel: string;
  readonly model: string;
  /** The provider instance the thread runs on; a model switch stays within it. */
  readonly providerInstanceId?: string | undefined;
  readonly hostLabel: string;
  readonly projectId?: ProjectId | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly projectSlug?: string | undefined;
  readonly branch?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly status: AgentMemberStatus;
  readonly needsAttention: boolean;
  readonly isContractor: boolean;
  readonly isRemote: boolean;
  readonly lastSyncAgoSec: number | null;
  readonly runtimeUsedMin?: number | undefined;
  readonly runtimeCapMin?: number | undefined;
  readonly contextUsedK?: number | undefined;
  readonly contextLimitK?: number | undefined;
  readonly locks: ReadonlyArray<string>;
  readonly currentGoal?: string | undefined;
  readonly latestError?: string | null | undefined;
  readonly activeRunId?: RunId | null | undefined;
  readonly activeSubagentId?: string | null | undefined;
  readonly pendingApprovalId?: string | null | undefined;
  readonly pendingApprovalSummary?: string | null | undefined;
  /** The exact command or permission the approval grants; without it, approve in the thread. */
  readonly pendingApprovalDetail?: string | null | undefined;
  readonly pendingUserInputId?: string | null | undefined;
  readonly pendingUserInputQuestion?: string | null | undefined;
  readonly latestCheckExitCode?: number | null | undefined;
}

export interface AgentChatApprovalAction {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly kind: "approval" | "user-input";
  readonly summary: string;
  /** The exact command or permission. One-click approve shows only when this is known. */
  readonly detail?: string | undefined;
  readonly resolved?: "approved" | "declined" | "answered" | undefined;
}

export interface AgentChatMessage {
  readonly id: string;
  readonly ts: string;
  readonly timeLabel: string;
  readonly roomIds: ReadonlyArray<string>;
  readonly projectSlug?: string | undefined;
  readonly mission?: string | undefined;
  readonly senderId: string;
  readonly senderName: string;
  readonly senderInitials: string;
  readonly senderTier: AgentOrgTier;
  readonly senderRoleLabel: string;
  readonly hostLabel: string;
  readonly isSelf: boolean;
  readonly isContractor: boolean;
  readonly isRoutineHeartbeat: boolean;
  readonly kind:
    | BoardEntryKind
    | "thread-turn"
    | "thread-error"
    | "approval-request"
    | "user-input-request"
    | "system-divider";
  readonly body: string;
  readonly routeNote?: string | undefined;
  readonly replyTo?: string | undefined;
  readonly replyCount: number;
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly pointer?: BoardPointerMeta | undefined;
  readonly verifier?: BoardVerifierMeta | undefined;
  readonly audit?: BoardAuditMeta | undefined;
  readonly breaker?: BoardBreakerMeta | undefined;
  readonly bestOfTwo?: BoardBestOfTwoMeta | undefined;
  readonly handoff?: BoardHandoffMeta | undefined;
  readonly media?: BoardMediaMeta | undefined;
  readonly approvalAction?: AgentChatApprovalAction | undefined;
}

export interface AgentChatRoomContext {
  readonly phase: SwarmPhase;
  readonly scaleMode: SwarmScaleMode;
  readonly activeCount: number;
  readonly projectCount: number;
  readonly hostMemoryLabel?: string | undefined;
  readonly hostVramLabel?: string | undefined;
  readonly locks: ReadonlyArray<{
    readonly path: string;
    readonly ownerId: string;
    readonly ownerName: string;
  }>;
  readonly silentMembers: ReadonlyArray<{
    readonly memberId: string;
    readonly name: string;
    readonly silentSec: number;
  }>;
  readonly capAlerts: ReadonlyArray<{
    readonly memberId: string;
    readonly name: string;
    readonly label: string;
  }>;
  readonly foldedHeartbeats: ReadonlyArray<AgentChatMessage>;
  readonly retiredHandoffs: ReadonlyArray<BoardHandoffMeta>;
}

export interface AgentChatSnapshot {
  readonly rooms: ReadonlyArray<AgentChatRoom>;
  readonly members: ReadonlyMap<string, AgentChatMember>;
  readonly messages: ReadonlyArray<AgentChatMessage>;
  readonly context: AgentChatRoomContext;
  readonly hostCount: number;
  readonly connectedHosts: ReadonlyArray<string>;
  readonly needsYouCount: number;
  readonly activeAgentCount: number;
  readonly boardConnected: boolean;
}

export interface AgentChatSendInput {
  readonly roomId: string;
  readonly text: string;
  readonly mode: ComposerDeliveryMode;
  readonly mentionMemberIds: ReadonlyArray<string>;
  readonly targetMember?: AgentChatMember | null | undefined;
}

export interface AgentChatActions {
  readonly sendRoomMessage: (input: AgentChatSendInput) => Promise<{ readonly routedTo: string }>;
  readonly steerAgent: (
    member: AgentChatMember,
    text: string,
    mode?: ComposerDeliveryMode,
  ) => Promise<void>;
  readonly interruptAgent: (member: AgentChatMember) => Promise<void>;
  readonly stopAgentSession: (member: AgentChatMember) => Promise<void>;
  readonly changeAgentModel: (member: AgentChatMember, model: string) => Promise<void>;
  readonly respondToApproval: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly requestId: string;
    readonly decision: "accept" | "decline";
  }) => Promise<void>;
  readonly respondToUserInput: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly requestId: string;
    readonly answers: Readonly<Record<string, PendingUserInputAnswer>>;
  }) => Promise<void>;
  readonly postBoardAction: (input: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly mission: string;
    readonly kind: BoardEntryKind;
    readonly msg: string;
    readonly replyTo?: string | undefined;
  }) => Promise<void>;
}
