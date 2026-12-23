import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type AuthSessionState } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { createRef, useImperativeHandle, type Ref } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { buildAgentChatSnapshot, deliveryCommandId } from "../components/agentChat/agentChat.logic";
import type { AgentChatActions, AgentChatMember } from "../components/agentChat/types";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { makeThreadFixture } from "../test-fixtures";
import { useAgentChatActions } from "./agentChat";
import { environmentSession } from "./session";
import { environmentThreadDetails, environmentThreadShells, threadEnvironment } from "./threads";

const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("editor");
const runId = RunId.make("run-1");
const shell = makeThreadFixture({
  environmentId,
  id: threadId,
  title: "Editor",
  projectId: ProjectId.make("drafts"),
});
const running: EnvironmentThreadShell = {
  ...shell,
  runtime: {
    status: "running",
    activeRunId: runId,
    activityStartedAt: shell.updatedAt,
    providerInstanceId: shell.providerInstanceId,
    providerName: null,
    lastError: null,
    updatedAt: shell.updatedAt,
  },
};
const member: AgentChatMember = [
  ...buildAgentChatSnapshot({
    shells: [running],
    projects: [],
    environments: [{ environmentId, label: "Remote", isLocal: false }],
    boardEntries: [],
    boardHandoffs: [],
    telemetryByHost: [],
    nowMs: Date.parse(shell.updatedAt),
  }).members.values(),
][0]!;

const requestId = RuntimeRequestId.make("request-1");
const questionRequest = {
  requestId,
  createdAt: shell.updatedAt,
  responseCapability: "live",
  dismissible: false,
  questions: [
    { id: "title", header: "Title", question: "Which title?", options: [], multiSelect: false },
    {
      id: "review",
      header: "Review",
      question: "Which parts?",
      multiSelect: true,
      required: true,
      allowCustomAnswer: false,
      options: [
        { label: "Copy", value: "copy", description: "Check words" },
        { label: "Style", value: "style", description: "Check formatting" },
      ],
    },
  ],
} as const;
const target = { environmentId, threadId, requestId };

function Actions({ ref }: { readonly ref: Ref<AgentChatActions> }) {
  const actions = useAgentChatActions();
  useImperativeHandle(ref, () => actions);
  return null;
}

function createActionsFixture(
  options: {
    readonly shell?: EnvironmentThreadShell | null;
    readonly pending?: PendingThreadRequests | null;
    readonly permitted?: boolean;
    readonly cached?: boolean;
  } = {},
) {
  const shellAtom = Atom.make<EnvironmentThreadShell | null>(
    "shell" in options ? (options.shell ?? null) : running,
  );
  const pendingAtom = Atom.make<PendingThreadRequests | null>(options.pending ?? null);
  const session = {
    authenticated: true,
    permissions: options.permitted === false ? [] : [AuthOrchestrationOperateScope],
  } as unknown as AuthSessionState;
  const sessionAtom = Atom.make(AsyncResult.success(session));

  const readShell = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(shellAtom);
  const readStatus = vi
    .spyOn(environmentThreadDetails, "statusAtom")
    .mockReturnValue(Atom.make(() => (options.cached ? ("cached" as const) : ("live" as const))));
  const readPending = vi
    .spyOn(environmentThreadDetails, "pendingRequestsAtom")
    .mockReturnValue(pendingAtom);
  const readSession = vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(sessionAtom);
  const startTurn = vi
    .spyOn(threadEnvironment.startTurn, "run")
    .mockReturnValue(Effect.succeed({ sequence: 1 }));
  const interruptTurn = vi
    .spyOn(threadEnvironment.interruptTurn, "run")
    .mockReturnValue(Effect.succeed({ sequence: 1 }));
  const stopSession = vi
    .spyOn(threadEnvironment.stopSession, "run")
    .mockReturnValue(Effect.succeed({ sequence: 1 }));
  const setModelSelection = vi
    .spyOn(threadEnvironment.setModelSelection, "run")
    .mockReturnValue(Effect.succeed({ sequence: 1 }));
  const respondToApproval = vi
    .spyOn(threadEnvironment.respondToApproval, "run")
    .mockReturnValue(Effect.succeed({ sequence: 1 }));
  const respondToUserInput = vi
    .spyOn(threadEnvironment.respondToUserInput, "run")
    .mockReturnValue(Effect.succeed({ sequence: 1 }));

  const spies = [
    readStatus,
    readShell,
    readPending,
    readSession,
    startTurn,
    interruptTurn,
    stopSession,
    setModelSelection,
    respondToApproval,
    respondToUserInput,
  ];

  const totalDispatches = () =>
    startTurn.mock.calls.length +
    interruptTurn.mock.calls.length +
    stopSession.mock.calls.length +
    setModelSelection.mock.calls.length +
    respondToApproval.mock.calls.length +
    respondToUserInput.mock.calls.length;

  return {
    readShell,
    readPending,
    dispatched: {
      startTurn,
      interruptTurn,
      stopSession,
      setModelSelection,
      respondToApproval,
      respondToUserInput,
    },
    totalDispatches,
    setShell: (next: EnvironmentThreadShell | null) => appAtomRegistry.set(shellAtom, next),
    setPending: (next: PendingThreadRequests | null) => appAtomRegistry.set(pendingAtom, next),
    [Symbol.dispose]() {
      for (const spy of spies.toReversed()) spy[Symbol.dispose]();
    },
  };
}

async function mountActions() {
  const ref = createRef<AgentChatActions>();
  const screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Actions ref={ref} />
    </RegistryContext.Provider>,
  );
  return {
    actions: ref.current!,
    [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose](),
  };
}

it("interrupts only the run shown to the user on that worker's machine", async () => {
  using fixture = createActionsFixture();
  await using mounted = await mountActions();
  await mounted.actions.interruptAgent(member);
  expect(fixture.readShell).toHaveBeenCalledWith({ environmentId, threadId });
  expect(fixture.dispatched.interruptTurn).toHaveBeenCalledExactlyOnceWith(appAtomRegistry, {
    environmentId,
    input: { threadId, runId },
  });
});

it("rejects a stale interrupt or session confirmation after a new run starts", async () => {
  using fixture = createActionsFixture({
    shell: {
      ...running,
      runtime: { ...running.runtime!, activeRunId: RunId.make("run-2") },
    },
  });
  await using mounted = await mountActions();
  await expect(mounted.actions.interruptAgent(member)).rejects.toThrow();
  await expect(mounted.actions.stopAgentSession(member)).rejects.toThrow();
  expect(fixture.totalDispatches()).toBe(0);
});

it("refuses cached decisions before sending or interpreting a stale request", async () => {
  using fixture = createActionsFixture({
    cached: true,
    pending: {
      approvals: [
        {
          requestId,
          createdAt: shell.updatedAt,
          requestKind: "command",
          responseCapability: "live",
          detail: "git status",
        },
      ],
      userInputs: [questionRequest],
    },
  });
  await using mounted = await mountActions();
  await expect(
    mounted.actions.respondToApproval({ ...target, decision: "accept" }),
  ).rejects.toThrow();
  await expect(
    mounted.actions.respondToUserInput({ ...target, answers: { title: "New", review: ["copy"] } }),
  ).rejects.toThrow();
  expect(fixture.readPending).not.toHaveBeenCalled();
  expect(fixture.totalDispatches()).toBe(0);
});

it("preserves an empty optional answer when no choices are offered", async () => {
  using fixture = createActionsFixture({
    pending: {
      approvals: [],
      userInputs: [
        {
          ...questionRequest,
          questions: [{ ...questionRequest.questions[0], multiSelect: true, required: false }],
        },
      ],
    },
  });
  await using mounted = await mountActions();
  await mounted.actions.respondToUserInput({ ...target, answers: { title: "" } });
  expect(fixture.dispatched.respondToUserInput).toHaveBeenCalledTimes(1);
});

it("checks operate permission before posting to a board", async () => {
  using fixture = createActionsFixture({ permitted: false });
  await using mounted = await mountActions();
  await expect(
    mounted.actions.postBoardAction({
      environmentId,
      mission: "release",
      kind: "chat",
      msg: "note",
    }),
  ).rejects.toThrow("Read-only access");
  expect(fixture.totalDispatches()).toBe(0);
});

it("sends each question's own answer and selected values, including multiple choices", async () => {
  using fixture = createActionsFixture({
    pending: { approvals: [], userInputs: [questionRequest] },
  });
  await using mounted = await mountActions();
  const answers = { title: "Chapter 1", review: ["copy", "style"] };
  await mounted.actions.respondToUserInput({ ...target, answers });
  expect(fixture.readPending).toHaveBeenCalledWith({ environmentId, threadId });
  expect(fixture.dispatched.respondToUserInput).toHaveBeenCalledExactlyOnceWith(appAtomRegistry, {
    environmentId,
    input: { threadId, requestId, answers },
  });
});

it("never answers an expired question or approves an unoffered decision", async () => {
  using fixture = createActionsFixture({
    pending: {
      approvals: [
        {
          requestId,
          createdAt: shell.updatedAt,
          requestKind: "command",
          responseCapability: "live",
          detail: "View status",
          options: [
            { decision: "decline", label: "Decline" },
            { decision: "accept", label: "Always allow", scope: "project" },
          ],
        },
      ],
      userInputs: [{ ...questionRequest, responseCapability: "not_resumable" }],
    },
  });
  await using mounted = await mountActions();
  await expect(
    mounted.actions.respondToApproval({ ...target, decision: "accept" }),
  ).rejects.toThrow();
  await expect(
    mounted.actions.respondToApproval({
      ...target,
      requestId: "expired",
      decision: "decline",
    }),
  ).rejects.toThrow();
  await expect(
    mounted.actions.respondToUserInput({
      ...target,
      answers: { title: "Chapter 1", review: ["style"] },
    }),
  ).rejects.toThrow();
  expect(fixture.totalDispatches()).toBe(0);
});

it("accepts idle workers with omitted activeRunId and rejects archived or deleted targets across actions", async () => {
  const idleMember: AgentChatMember = { ...member, status: "done", activeRunId: undefined };
  using fixture = createActionsFixture({
    shell,
    pending: {
      approvals: [
        {
          requestId,
          createdAt: shell.updatedAt,
          requestKind: "command",
          responseCapability: "live",
          detail: "View status",
        },
      ],
      userInputs: [questionRequest],
    },
  });
  await using mounted = await mountActions();

  await mounted.actions.stopAgentSession(idleMember);
  expect(fixture.dispatched.stopSession).toHaveBeenCalledExactlyOnceWith(appAtomRegistry, {
    environmentId,
    input: { threadId },
  });

  fixture.setShell({ ...running, archivedAt: shell.updatedAt });
  await expect(mounted.actions.changeAgentModel(member, "other-model")).rejects.toThrow();
  await expect(
    mounted.actions.respondToApproval({ ...target, decision: "accept" }),
  ).rejects.toThrow();
  await expect(
    mounted.actions.respondToUserInput({
      ...target,
      answers: { title: "Chapter 1", review: ["copy"] },
    }),
  ).rejects.toThrow();

  fixture.setShell({ ...running, deletedAt: shell.updatedAt });
  await expect(mounted.actions.changeAgentModel(member, "other-model")).rejects.toThrow();
  await expect(
    mounted.actions.respondToApproval({ ...target, decision: "decline" }),
  ).rejects.toThrow();
  await expect(
    mounted.actions.respondToUserInput({
      ...target,
      answers: { title: "Chapter 1", review: ["copy"] },
    }),
  ).rejects.toThrow();
  expect(fixture.dispatched.setModelSelection).not.toHaveBeenCalled();
  expect(fixture.dispatched.respondToApproval).not.toHaveBeenCalled();
  expect(fixture.dispatched.respondToUserInput).not.toHaveBeenCalled();
});

it("rejects invalid user-input answers before dispatching", async () => {
  using fixture = createActionsFixture({
    pending: { approvals: [], userInputs: [questionRequest] },
  });
  await using mounted = await mountActions();

  await expect(
    mounted.actions.respondToUserInput({
      ...target,
      answers: { title: "   ", review: ["copy"] },
    }),
  ).rejects.toThrow();
  await expect(
    mounted.actions.respondToUserInput({
      ...target,
      answers: { title: "Chapter 1", review: ["unoffered"] },
    }),
  ).rejects.toThrow();
  await expect(
    mounted.actions.respondToUserInput({
      ...target,
      answers: { title: "Chapter 1", review: [] },
    }),
  ).rejects.toThrow();
  await expect(
    mounted.actions.respondToUserInput({
      ...target,
      answers: { title: ["Chapter 1"], review: ["copy"] },
    }),
  ).rejects.toThrow();
  expect(fixture.totalDispatches()).toBe(0);
});

it("preserves room route/message dispatch and enforces operate permission on the worker's host", async () => {
  {
    using fixture = createActionsFixture({ shell });
    await using mounted = await mountActions();
    const idleMember: AgentChatMember = { ...member, status: "done", activeRunId: undefined };
    const routed = await mounted.actions.sendRoomMessage({
      roomId: `dm:${idleMember.id}`,
      text: "  Check the draft  ",
      mode: "steer",
      mentionMemberIds: [],
      targetMember: idleMember,
    });
    expect(routed).toEqual({ routedTo: idleMember.name });
    expect(fixture.dispatched.startTurn).toHaveBeenCalledTimes(1);
    const [, payload] = fixture.dispatched.startTurn.mock.calls[0]!;
    expect(payload.environmentId).toBe(environmentId);
    expect(payload.input).toMatchObject({
      commandId: deliveryCommandId(payload.input.message.messageId),
      threadId,
      message: { role: "user", text: "Check the draft", attachments: [] },
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      dispatchMode: "auto",
    });
  }
  {
    using fixture = createActionsFixture({ permitted: false });
    await using mounted = await mountActions();
    await expect(mounted.actions.interruptAgent(member)).rejects.toThrow();
    expect(fixture.totalDispatches()).toBe(0);
  }
});
