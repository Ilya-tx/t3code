import { RegistryContext } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { environmentSession } from "~/state/session";
import { render } from "../../../test/render";
import { ContextStrip } from "./ContextStrip";
import { MessageCards } from "./InlineCards";
import { MentionComposer } from "./MentionComposer";
import { ThreadDrawer } from "./ThreadDrawer";
import type {
  AgentChatActions,
  AgentChatMember,
  AgentChatMessage,
  AgentChatRoomContext,
} from "./types";

const LOCAL = EnvironmentId.make("env-local");
const REMOTE = EnvironmentId.make("env-remote");
const READ_ONLY = EnvironmentId.make("env-read-only");

const OPERATOR = {
  authenticated: true,
  permissions: [AuthOrchestrationOperateScope],
} as unknown as AuthSessionState;
const VIEWER = { authenticated: true, permissions: [] } as unknown as AuthSessionState;

// The test origin has no primary host, so an entry without a host has nowhere safe to post.
function registry() {
  const sessions: ReadonlyArray<readonly [EnvironmentId, AuthSessionState]> = [
    [LOCAL, OPERATOR],
    [REMOTE, OPERATOR],
    [READ_ONLY, VIEWER],
  ];
  const seeded: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A) => {
    seeded.push(atom);
    return Atom.initialValue(atom, value);
  };
  const created = AtomRegistry.make({
    initialValues: sessions.map(([id, session]) =>
      seed(environmentSession.sessionStateAtom(id), AsyncResult.success(session)),
    ),
  });
  for (const atom of seeded) created.mount(atom);
  return created;
}

function withRegistry(ui: ReactNode) {
  return <RegistryContext.Provider value={registry()}>{ui}</RegistryContext.Provider>;
}

function fakeActions() {
  return {
    sendRoomMessage: vi.fn<AgentChatActions["sendRoomMessage"]>(async () => ({ routedTo: "x" })),
    steerAgent: vi.fn<AgentChatActions["steerAgent"]>(async () => {}),
    interruptAgent: vi.fn<AgentChatActions["interruptAgent"]>(async () => {}),
    stopAgentSession: vi.fn<AgentChatActions["stopAgentSession"]>(async () => {}),
    changeAgentModel: vi.fn<AgentChatActions["changeAgentModel"]>(async () => {}),
    respondToApproval: vi.fn<AgentChatActions["respondToApproval"]>(async () => {}),
    respondToUserInput: vi.fn<AgentChatActions["respondToUserInput"]>(async () => {}),
    postBoardAction: vi.fn<AgentChatActions["postBoardAction"]>(async () => {}),
  } satisfies AgentChatActions;
}

function member(id: string, overrides: Partial<AgentChatMember> = {}): AgentChatMember {
  return {
    id,
    key: id,
    name: id,
    initials: id.slice(0, 2).toUpperCase(),
    tier: "helper",
    roleLabel: "Helper",
    model: "model",
    hostLabel: "host",
    environmentId: LOCAL,
    threadId: ThreadId.make(`thread-${id}`),
    status: "running",
    needsAttention: false,
    isContractor: false,
    isRemote: false,
    lastSyncAgoSec: null,
    locks: [],
    ...overrides,
  };
}

function message(overrides: Partial<AgentChatMessage> = {}): AgentChatMessage {
  return {
    id: "board:m1",
    ts: "2026-01-01T09:00:00.000Z",
    timeLabel: "09:00",
    roomIds: ["live"],
    senderId: "worker",
    senderName: "Worker",
    senderInitials: "WO",
    senderTier: "helper",
    senderRoleLabel: "Helper",
    hostLabel: "host",
    isSelf: false,
    isContractor: false,
    isRoutineHeartbeat: false,
    kind: "status",
    body: "Status.",
    replyCount: 0,
    ...overrides,
  };
}

const BREAKER = {
  kind: "runtime-cap",
  current: 30,
  limit: 30,
  unit: "min",
  summary: "Out of time.",
} as const;

const BEST_OF_TWO = {
  decisionId: "d1",
  prompt: "Pick one.",
  candidates: [
    { id: "a", label: "A", headline: "Option A", summary: "First." },
    { id: "b", label: "B", headline: "Option B", summary: "Second." },
  ],
};

function cards(actions: AgentChatActions, overrides: Partial<AgentChatMessage>) {
  return (
    <MessageCards
      message={message({ breaker: BREAKER, bestOfTwo: BEST_OF_TWO, ...overrides })}
      actions={actions}
      fallbackMission="release"
      onAssignFix={() => {}}
    />
  );
}

it("posts breaker and best-of-two actions to the message's own remote host", async () => {
  const actions = fakeActions();
  await using screen = await render(withRegistry(cards(actions, { environmentId: REMOTE })));
  await userEvent.click(screen.getByRole("button", { name: "Extend 10m" }));
  await expect.poll(() => actions.postBoardAction.mock.calls.length).toBe(1);
  expect(actions.postBoardAction).toHaveBeenLastCalledWith(
    expect.objectContaining({ environmentId: REMOTE, kind: "breaker" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Select A" }));
  await expect.poll(() => actions.postBoardAction.mock.calls.length).toBe(2);
  expect(actions.postBoardAction).toHaveBeenLastCalledWith(
    expect.objectContaining({ environmentId: REMOTE, kind: "best-of-2" }),
  );
});

it("disables card actions on a read-only host and on an unknown host with no primary", async () => {
  const actions = fakeActions();
  {
    await using screen = await render(withRegistry(cards(actions, { environmentId: READ_ONLY })));
    await expect.element(screen.getByRole("button", { name: "Extend 10m" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: /Swap via HANDOFF/ })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Select A" })).toBeDisabled();
  }
  {
    await using screen = await render(withRegistry(cards(actions, {})));
    await expect.element(screen.getByRole("button", { name: "Extend 10m" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Select B" })).toBeDisabled();
  }
  expect(actions.postBoardAction).not.toHaveBeenCalled();
});

function drawer(actions: AgentChatActions, parent: AgentChatMessage) {
  return (
    <ThreadDrawer
      parent={parent}
      replies={[]}
      handlers={{
        onOpenProfile: () => {},
        onMention: () => {},
        onOpenThread: () => {},
        onAssignFix: () => {},
      }}
      actions={actions}
      fallbackMission="release"
      onClose={() => {}}
    />
  );
}

it("replies in a thread on the parent's remote host", async () => {
  const actions = fakeActions();
  await using screen = await render(
    withRegistry(drawer(actions, message({ environmentId: REMOTE }))),
  );
  await userEvent.fill(screen.getByRole("textbox", { name: "Reply in thread" }), "Agreed");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => actions.postBoardAction.mock.calls.length).toBe(1);
  expect(actions.postBoardAction).toHaveBeenCalledWith(
    expect.objectContaining({ environmentId: REMOTE, msg: "Agreed", replyTo: "m1" }),
  );
});

it("does not reply in a thread on a read-only host", async () => {
  const actions = fakeActions();
  await using screen = await render(
    withRegistry(drawer(actions, message({ environmentId: READ_ONLY }))),
  );
  await userEvent.fill(screen.getByRole("textbox", { name: "Reply in thread" }), "Agreed");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("button", { name: "Send reply" })).toBeDisabled();
  expect(actions.postBoardAction).not.toHaveBeenCalled();
});

function composer(
  actions: AgentChatActions,
  members: ReadonlyArray<AgentChatMember>,
  targetMember: AgentChatMember | null = null,
) {
  return (
    <MentionComposer
      roomId="live"
      roomLabel="live"
      members={members}
      actions={actions}
      targetMember={targetMember}
    />
  );
}

it("blocks a composer send when any mentioned agent's host is read-only", async () => {
  const actions = fakeActions();
  const viewer = member("viewer", { environmentId: READ_ONLY });
  await using screen = await render(withRegistry(composer(actions, [member("writer"), viewer])));
  const box = screen.getByRole("combobox");
  await userEvent.fill(box, "@writer @viewer ship it");
  await expect.element(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  await userEvent.click(box);
  await userEvent.keyboard("{End}{Enter}");
  expect(actions.sendRoomMessage).not.toHaveBeenCalled();
});

it("blocks a direct message to an agent on a read-only host", async () => {
  const actions = fakeActions();
  const viewer = member("viewer", { environmentId: READ_ONLY });
  await using screen = await render(withRegistry(composer(actions, [viewer], viewer)));
  await userEvent.fill(screen.getByRole("combobox"), "hello");
  await expect.element(screen.getByRole("button", { name: "Send" })).toBeDisabled();
});

it("sends a room message to agents on an operable remote host", async () => {
  const actions = fakeActions();
  const remote = member("far", { environmentId: REMOTE });
  await using screen = await render(withRegistry(composer(actions, [remote])));
  await userEvent.fill(screen.getByRole("combobox"), "@far ship it");
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  await expect.poll(() => actions.sendRoomMessage.mock.calls.length).toBe(1);
  expect(actions.sendRoomMessage).toHaveBeenCalledWith(
    expect.objectContaining({ mentionMemberIds: ["far"] }),
  );
});

it("blocks a plain room post when no primary host is known", async () => {
  const actions = fakeActions();
  await using screen = await render(withRegistry(composer(actions, [])));
  await userEvent.fill(screen.getByRole("combobox"), "room note");
  await expect.element(screen.getByRole("button", { name: "Send" })).toBeDisabled();
});

const CONTEXT: AgentChatRoomContext = {
  phase: "build",
  scaleMode: "balanced",
  activeCount: 2,
  projectCount: 1,
  locks: [],
  silentMembers: [
    { memberId: "ghost", name: "Ghost", silentSec: 900 },
    { memberId: "viewer", name: "Viewer", silentSec: 900 },
    { memberId: "far", name: "Far", silentSec: 900 },
  ],
  capAlerts: [
    { memberId: "far", name: "Far", label: "30/30 min" },
    { memberId: "viewer", name: "Viewer", label: "30/30 min" },
  ],
  foldedHeartbeats: [],
  retiredHandoffs: [],
};

it("nudges and extends only operable thread members, on their own host", async () => {
  const actions = fakeActions();
  const members = new Map(
    [
      member("ghost", { environmentId: undefined, threadId: undefined }),
      member("viewer", { environmentId: READ_ONLY }),
      member("far", { environmentId: REMOTE }),
    ].map((entry) => [entry.id, entry] as const),
  );
  await using screen = await render(
    withRegistry(
      <ContextStrip
        context={CONTEXT}
        members={members}
        boardConnected
        open
        mission="release"
        actions={actions}
        onToggle={() => {}}
        onOpenProfile={() => {}}
      />,
    ),
  );
  const nudges = screen.getByRole("button", { name: "Nudge" });
  await expect.element(nudges.nth(0)).toBeDisabled();
  await expect.element(nudges.nth(1)).toBeDisabled();
  await expect.element(nudges.nth(2)).toBeEnabled();
  const extends_ = screen.getByRole("button", { name: "Extend 10m" });
  await expect.element(extends_.nth(1)).toBeDisabled();
  await userEvent.click(extends_.nth(0));
  await expect.poll(() => actions.postBoardAction.mock.calls.length).toBe(1);
  expect(actions.postBoardAction).toHaveBeenCalledWith(
    expect.objectContaining({ environmentId: REMOTE, kind: "breaker" }),
  );
});
