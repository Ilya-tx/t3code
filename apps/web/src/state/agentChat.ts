import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import {
  type AtomCommandResult,
  createEnvironmentCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { environmentEndpointUrl } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  BOARD_STREAM_PATH,
  BoardStreamEvent,
  type BoardPostRequest,
  type BoardSnapshotQuery,
} from "@t3tools/contracts/agentChat";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { mSource as m, msg } from "gt-react";

import {
  abortableDelay,
  AGENT_CHAT_SELF_SENDER,
  type AgentChatEnvironmentInfo,
  applyBoardStreamEvent,
  type ApplyBoardStreamOptions,
  type BoardFeedState,
  boardReplyRef,
  boardStreamHasGap,
  buildAgentChatSnapshot,
  type DeliveryBatch,
  deliverToTargets,
  EMPTY_BOARD_FEED,
  mergeBoardFeeds,
  resolveAgentChatSendRoute,
  selectAgentChatBadges,
} from "../components/agentChat/agentChat.logic";
import type {
  AgentChatActions,
  AgentChatMember,
  AgentChatSnapshot,
  ComposerDeliveryMode,
} from "../components/agentChat/types";
import { environmentCatalog } from "../connection/catalog";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { connectionAtomRuntime } from "../connection/runtime";
import { newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  buildChangeModelCommand,
  buildInterruptTurnCommand,
  buildRespondToApprovalCommand,
  buildRespondToUserInputCommand,
  buildSteerTurnCommand,
  buildStopSessionCommand,
  isLiveThreadShell,
  resolveMemberThread,
} from "./agentChatActions.logic";
import { readThreadShell } from "./entities";
import { readPrimaryEnvironmentId } from "./environments";
import { environmentSummaries } from "./presentation";
import { environmentProjects } from "./projects";
import { environmentSession, readEnvironmentScope } from "./session";
import { environmentThreadDetails, environmentThreadShells, threadEnvironment } from "./threads";
import { useOrchestrationCommand } from "./use-orchestration-command";

const CLOCK_TICK_MS = 30_000;
const FEED_IDLE_TTL_MS = 30_000;
const STREAM_RETRY_MIN_MS = 2_000;
const STREAM_RETRY_MAX_MS = 30_000;
const SNAPSHOT_POLL_MS = 20_000;
/** A relay snapshot poll that fails backs off 5s, 10s, 20s, then holds at 30s until it recovers. */
const SNAPSHOT_RETRY_MIN_MS = 5_000;
const SNAPSHOT_RETRY_MAX_MS = 30_000;
const BOARD_REQUEST_TIMEOUT_MS = 8_000;

const decodeBoardStreamEvent = Schema.decodeUnknownOption(Schema.fromJsonString(BoardStreamEvent));

const boardSnapshotCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "agent-chat:board-snapshot",
  execute: (query: BoardSnapshotQuery) =>
    executeConnectedEnvironmentHttpRequest({
      group: "board",
      method: "GET",
      url: (urls) => urls.snapshot({ query }),
      timeoutMs: BOARD_REQUEST_TIMEOUT_MS,
      request: ({ client, headers }) => client.snapshot({ headers, query }),
    }),
});

const boardPostCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "agent-chat:board-post",
  execute: (payload: BoardPostRequest) =>
    executeConnectedEnvironmentHttpRequest({
      group: "board",
      method: "POST",
      url: (urls) => urls.post(),
      timeoutMs: BOARD_REQUEST_TIMEOUT_MS,
      request: ({ client, headers }) => client.post({ headers, payload }),
    }),
});

type PreparedValue = typeof environmentSession.preparedConnectionValueAtom extends (
  environmentId: EnvironmentId,
) => Atom.Atom<Option.Option<infer P>>
  ? P
  : never;

/** Where a reconnecting feed resumes, kept across idle disposals of its atom. */
const resumeCursors = new Map<EnvironmentId, number>();

/** What the feed did with an event: `resync` asks for a fresh snapshot connection. */
type BoardFeedEventOutcome = "applied" | "resync";

async function readBoardStream(input: {
  readonly url: string;
  readonly init: RequestInit;
  readonly signal: AbortSignal;
  readonly onEvent: (event: BoardStreamEvent) => void;
}): Promise<"ended" | "unavailable"> {
  const response = await fetch(input.url, {
    ...input.init,
    cache: "no-store",
    headers: { ...(input.init.headers as Record<string, string>), accept: "text/event-stream" },
    signal: input.signal,
  });
  // A server without the board route, or a connection without read scope, stays thread-only.
  if (response.status === 404 || response.status === 401 || response.status === 403) {
    return "unavailable";
  }
  if (!response.ok || response.body === null) throw new Error(String(response.status));
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return "ended";
    buffer += value;
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      if (input.signal.aborted) return "ended";
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data.length === 0) continue;
      const event = decodeBoardStreamEvent(data);
      if (Option.isSome(event)) input.onEvent(event.value);
    }
  }
}

/**
 * Cookie and bearer connections hold `/api/board/stream` open and resume by cursor. DPoP proofs
 * sign each request, which a long-lived fetch cannot refresh, so relay connections poll the
 * snapshot by cursor instead.
 */
async function runBoardFeed(input: {
  readonly environmentId: EnvironmentId;
  readonly prepared: PreparedValue;
  readonly signal: AbortSignal;
  readonly onEvent: (
    event: BoardStreamEvent,
    options: ApplyBoardStreamOptions,
  ) => BoardFeedEventOutcome;
  readonly onDisconnected: () => void;
}): Promise<void> {
  const { environmentId, prepared, signal } = input;
  const authorization = prepared.httpAuthorization;
  if (authorization?._tag === "Dpop") {
    let retryMs = SNAPSHOT_RETRY_MIN_MS;
    while (!signal.aborted) {
      const cursor = resumeCursors.get(environmentId);
      const full = cursor === undefined || cursor === 0;
      const result = await runAtomCommand(
        appAtomRegistry,
        boardSnapshotCommand,
        {
          environmentId,
          input: full ? {} : { sinceCursor: String(cursor) },
        },
        { reportFailure: false, reportDefect: false },
      );
      if (signal.aborted) return;
      if (result._tag === "Success") {
        retryMs = SNAPSHOT_RETRY_MIN_MS;
        if (cursor !== undefined && result.value.cursor < cursor) {
          // The server's sequence restarted: start over from a full snapshot.
          input.onEvent({ type: "reset", cursor: 0, reason: "cursor-ahead" }, {});
          continue;
        }
        // A full snapshot is the whole board: it replaces the cached rows instead of merging.
        input.onEvent({ type: "snapshot", snapshot: result.value }, { replace: full });
        await abortableDelay(SNAPSHOT_POLL_MS, signal);
        continue;
      }
      if (isAtomCommandInterrupted(result)) {
        await abortableDelay(SNAPSHOT_POLL_MS, signal);
        continue;
      }
      // A failed poll is usually a dropped relay or a restarting server: show the feed as
      // disconnected and keep trying.
      input.onDisconnected();
      await abortableDelay(retryMs, signal);
      retryMs = Math.min(retryMs * 2, SNAPSHOT_RETRY_MAX_MS);
    }
    return;
  }
  const init: RequestInit =
    authorization === null
      ? { credentials: "include" }
      : { headers: { authorization: `Bearer ${authorization.token}` } };
  let retryMs = STREAM_RETRY_MIN_MS;
  while (!signal.aborted) {
    const cursor = resumeCursors.get(environmentId);
    const url = `${environmentEndpointUrl(prepared.httpBaseUrl, BOARD_STREAM_PATH)}${
      cursor === undefined ? "" : `?cursor=${cursor}`
    }`;
    // A connection without a cursor opens with the whole board, which replaces the cached rows.
    let replaceNextSnapshot = cursor === undefined || cursor === 0;
    let sawSnapshot = false;
    let resync = false;
    const connection = new AbortController();
    const abortConnection = () => connection.abort();
    signal.addEventListener("abort", abortConnection, { once: true });
    try {
      const outcome = await readBoardStream({
        url,
        init,
        signal: connection.signal,
        onEvent: (event) => {
          retryMs = STREAM_RETRY_MIN_MS;
          const replace = event.type === "snapshot" && replaceNextSnapshot;
          if (event.type === "snapshot") {
            sawSnapshot = true;
            replaceNextSnapshot = false;
          }
          // A reset before the first snapshot is followed by a full one on the same connection;
          // a later reset has no replacement coming, so reconnect for one.
          if (event.type === "reset" && !sawSnapshot) replaceNextSnapshot = true;
          const applied = input.onEvent(event, { replace });
          if (applied === "resync" || (event.type === "reset" && sawSnapshot)) {
            resync = true;
            connection.abort();
          }
        },
      });
      if (outcome === "unavailable") return;
    } catch {
      if (signal.aborted) return;
    } finally {
      signal.removeEventListener("abort", abortConnection);
    }
    if (signal.aborted) return;
    // Resync at once from the last cursor the feed applied; the opening snapshot fills the hole.
    if (resync) continue;
    input.onDisconnected();
    await abortableDelay(retryMs, signal);
    retryMs = Math.min(retryMs * 2, STREAM_RETRY_MAX_MS);
  }
}

const boardFeedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): BoardFeedState => {
    const prepared = Option.getOrNull(
      get(environmentSession.preparedConnectionValueAtom(environmentId)),
    );
    let state = Option.getOrElse(get.self<BoardFeedState>(), () => EMPTY_BOARD_FEED);
    if (prepared === null) return { ...state, connected: false };
    const controller = new AbortController();
    get.addFinalizer(() => controller.abort());
    void runBoardFeed({
      environmentId,
      prepared,
      signal: controller.signal,
      onEvent: (event, options) => {
        if (controller.signal.aborted) return "applied";
        // The server's bus dropped events: resync instead of advancing past the hole.
        if (boardStreamHasGap(state, event)) return "resync";
        state = applyBoardStreamEvent(state, event, options);
        resumeCursors.set(environmentId, state.cursor);
        get.setSelf(state);
        return "applied";
      },
      onDisconnected: () => {
        if (controller.signal.aborted || !state.connected) return;
        state = { ...state, connected: false };
        get.setSelf(state);
      },
    });
    return state;
  }).pipe(Atom.setIdleTTL(FEED_IDLE_TTL_MS), Atom.withLabel(`agent-chat-board:${environmentId}`)),
);

const agentChatEnvironmentsAtom = Atom.make((get): ReadonlyArray<AgentChatEnvironmentInfo> => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const previous = Option.getOrUndefined(get.self<ReadonlyArray<AgentChatEnvironmentInfo>>());
  const next: Array<AgentChatEnvironmentInfo> = [];
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    const entry = catalog.entries.get(environmentId);
    if (!entry) continue;
    next.push({
      environmentId,
      label: entry.target.label,
      isLocal:
        entry.target._tag === "PrimaryConnectionTarget" ||
        isDesktopLocalConnectionTarget(entry.target),
    });
  }
  const same =
    previous !== undefined &&
    previous.length === next.length &&
    previous.every(
      (env, index) =>
        env.environmentId === next[index]!.environmentId &&
        env.label === next[index]!.label &&
        env.isLocal === next[index]!.isLocal,
    );
  return same ? previous : next;
}).pipe(Atom.withLabel("agent-chat-environments"));

const boardFeedsAtom = Atom.make((get): ReadonlyArray<BoardFeedState> => {
  const previous = Option.getOrUndefined(get.self<ReadonlyArray<BoardFeedState>>()) ?? [];
  const next = get(agentChatEnvironmentsAtom).map((env) => get(boardFeedAtom(env.environmentId)));
  return arrayElementsEqual(previous, next) ? previous : next;
}).pipe(Atom.withLabel("agent-chat-board-feeds"));

const clockAtom = Atom.make((get): number => {
  const timer = setInterval(() => get.setSelf(Date.now()), CLOCK_TICK_MS);
  get.addFinalizer(() => clearInterval(timer));
  return Date.now();
}).pipe(Atom.withLabel("agent-chat-clock"));

const agentChatSnapshotAtom = Atom.make((get): AgentChatSnapshot => {
  const board = mergeBoardFeeds(get(boardFeedsAtom));
  const connected = new Set(get(environmentSummaries.connectedEnvironmentIdsAtom));
  return buildAgentChatSnapshot({
    shells: get(environmentThreadShells.threadShellsAtom),
    projects: get(environmentProjects.projectsAtom),
    environments: get(agentChatEnvironmentsAtom).map((env) => ({
      ...env,
      connected: connected.has(env.environmentId),
    })),
    boardEntries: board.entries,
    boardHandoffs: board.handoffs,
    telemetryByHost: board.telemetry,
    nowMs: get(clockAtom),
    boardConnected: board.connected,
  });
}).pipe(Atom.withLabel("agent-chat-snapshot"));

type AgentChatBadges = { readonly runningCount: number; readonly needsYouCount: number };

/** Thread shells only: a sidebar badge should not open a board stream to every host. */
const agentChatBadgesAtom = Atom.make((get): AgentChatBadges => {
  const next = selectAgentChatBadges(
    get(environmentThreadShells.quietThreadShellsAtom),
    [],
    Date.now(),
  );
  const previous = Option.getOrUndefined(get.self<AgentChatBadges>());
  return previous &&
    previous.runningCount === next.runningCount &&
    previous.needsYouCount === next.needsYouCount
    ? previous
    : next;
}).pipe(Atom.withLabel("agent-chat-badges"));

export function useAgentChatSnapshot(): AgentChatSnapshot {
  return useAtomValue(agentChatSnapshotAtom);
}

export function useAgentChatBadges(): AgentChatBadges {
  return useAtomValue(agentChatBadgesAtom);
}

function unwrap<A, E>(result: AtomCommandResult<A, E>): A {
  if (result._tag === "Success") return result.value;
  if (isAtomCommandInterrupted(result)) throw new Error(m(msg("The command was interrupted.")));
  const error = squashAtomCommandFailure(result);
  throw new Error(thrownErrorMessage(error, m) ?? m(msg("The command failed.")));
}

const deliveryBatches = new Map<string, DeliveryBatch>();

function readMemberShell(member: AgentChatMember) {
  return readThreadShell(resolveMemberThread(member));
}

function deliveryBatchKey(roomId: string, mode: ComposerDeliveryMode, text: string): string {
  return `${roomId}\u0000${mode}\u0000${text}`;
}

function boardEnvironmentId(preferred?: EnvironmentId): EnvironmentId {
  const environmentId = preferred ?? readPrimaryEnvironmentId();
  if (!environmentId) throw new Error(m(msg("No environment is connected.")));
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    throw new Error(m(msg("Read-only access")));
  }
  return environmentId;
}

function readRequestState(ref: ScopedThreadRef) {
  const shell = readThreadShell(ref);
  const live =
    isLiveThreadShell(shell) &&
    appAtomRegistry.get(environmentThreadDetails.statusAtom(ref)) === "live";
  return {
    shell,
    pending: live ? appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(ref)) : null,
  };
}

export function useAgentChatActions(): AgentChatActions {
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    label: "agent chat send",
  });
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    label: "agent chat interrupt",
  });
  const stopSession = useOrchestrationCommand(threadEnvironment.stopSession, {
    label: "agent chat stop",
  });
  const setModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    label: "agent chat change model",
  });
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    label: "agent chat approval",
  });
  const respondToUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    label: "agent chat answer",
  });

  const postBoard = async (
    payload: Omit<BoardPostRequest, "from">,
    options: {
      readonly environmentId?: EnvironmentId | undefined;
      readonly reportFailure?: boolean;
    } = {},
  ) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      boardPostCommand,
      {
        environmentId: boardEnvironmentId(options.environmentId),
        input: { ...payload, from: AGENT_CHAT_SELF_SENDER },
      },
      { reportFailure: options.reportFailure ?? true },
    );
    unwrap(result);
  };

  /** Resolves `true` once the thread accepted the turn, `false` when the send was interrupted. */
  const steerAgent = async (
    member: AgentChatMember,
    text: string,
    mode: ComposerDeliveryMode = "steer",
    messageId: MessageId = newMessageId(),
  ): Promise<boolean> => {
    const command = buildSteerTurnCommand({
      member,
      shell: readMemberShell(member),
      text,
      mode,
      messageId,
    });
    const result = await startTurn(command);
    if (isAtomCommandInterrupted(result)) return false;
    unwrap(result);
    return true;
  };

  return {
    sendRoomMessage: async (input) => {
      const text = input.text.trim();
      if (text.length === 0) return { routedTo: "" };
      const route = resolveAgentChatSendRoute(input, appAtomRegistry.get(agentChatSnapshotAtom));
      if (route.kind === "board") {
        await postBoard({ mission: route.mission, kind: "chat", msg: text, room: input.roomId });
        return { routedTo: route.mission };
      }
      const batchKey = deliveryBatchKey(input.roomId, input.mode, text);
      const batch: DeliveryBatch = deliveryBatches.get(batchKey) ?? {
        messageIds: new Map(),
        delivered: new Set(),
      };
      deliveryBatches.set(batchKey, batch);
      const sent = await deliverToTargets(
        batch,
        route.targets,
        (target, messageId) => steerAgent(target, text, input.mode, messageId),
        newMessageId,
      );
      // An interrupted send was not delivered: keep the batch so a retry resends only the rest.
      if (!sent) throw new Error(m(msg("The command failed.")));
      deliveryBatches.delete(batchKey);
      const first = route.targets[0]!;
      // The thread already has the message; the board copy only keeps the room's history whole.
      await postBoard(
        {
          mission: route.mission,
          kind: "chat",
          msg: text,
          room: input.roomId,
          ...(first.threadId ? { threadId: first.threadId } : {}),
        },
        {
          reportFailure: false,
          ...(first.environmentId ? { environmentId: first.environmentId } : {}),
        },
      ).catch(() => undefined);
      return { routedTo: route.targets.map((target) => target.name).join(", ") };
    },
    steerAgent: async (member, text, mode) => {
      if (!(await steerAgent(member, text, mode))) {
        throw new Error(m(msg("The command was interrupted.")));
      }
    },
    interruptAgent: async (member) => {
      const command = buildInterruptTurnCommand({ member, shell: readMemberShell(member) });
      unwrap(await interruptTurn(command));
    },
    stopAgentSession: async (member) => {
      const command = buildStopSessionCommand({ member, shell: readMemberShell(member) });
      unwrap(await stopSession(command));
    },
    changeAgentModel: async (member, model) => {
      const command = buildChangeModelCommand({ member, shell: readMemberShell(member), model });
      unwrap(await setModelSelection(command));
    },
    respondToApproval: async ({ environmentId, threadId, requestId, decision }) => {
      const command = buildRespondToApprovalCommand({
        environmentId,
        threadId,
        requestId,
        decision,
        ...readRequestState({ environmentId, threadId }),
      });
      unwrap(await respondToApproval(command));
    },
    respondToUserInput: async ({ environmentId, threadId, requestId, answers }) => {
      const command = buildRespondToUserInputCommand({
        environmentId,
        threadId,
        requestId,
        answers,
        ...readRequestState({ environmentId, threadId }),
      });
      unwrap(await respondToUserInput(command));
    },
    postBoardAction: async (input) => {
      await postBoard(
        {
          mission: input.mission,
          kind: input.kind,
          msg: input.msg,
          ...(input.replyTo ? { replyTo: boardReplyRef(input.replyTo) } : {}),
        },
        { environmentId: input.environmentId },
      );
    },
  };
}
