import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { buildAgentChatSnapshot, deliveryCommandId } from "../components/agentChat/agentChat.logic";
import type { AgentChatMember } from "../components/agentChat/types";
import { makeThreadFixture } from "../test-fixtures";
import {
  buildChangeModelCommand,
  buildInterruptTurnCommand,
  buildRespondToApprovalCommand,
  buildRespondToUserInputCommand,
  buildSteerTurnCommand,
  buildStopSessionCommand,
} from "./agentChatActions.logic";

const environmentId = EnvironmentId.make("remote");
const otherEnvironmentId = EnvironmentId.make("other-host");
const threadId = ThreadId.make("editor");
const runId = RunId.make("run-1");
const requestId = RuntimeRequestId.make("request-1");

const idleShell = makeThreadFixture({
  environmentId,
  id: threadId,
  title: "Editor",
  projectId: ProjectId.make("drafts"),
});

const runningShell: EnvironmentThreadShell = {
  ...idleShell,
  runtime: {
    status: "running",
    activeRunId: runId,
    activityStartedAt: idleShell.updatedAt,
    providerInstanceId: idleShell.providerInstanceId,
    providerName: null,
    lastError: null,
    updatedAt: idleShell.updatedAt,
  },
};

function memberFrom(shell: EnvironmentThreadShell): AgentChatMember {
  return [
    ...buildAgentChatSnapshot({
      shells: [shell],
      projects: [],
      environments: [{ environmentId: shell.environmentId, label: "Remote", isLocal: false }],
      boardEntries: [],
      boardHandoffs: [],
      telemetryByHost: [],
      nowMs: Date.parse(shell.updatedAt),
    }).members.values(),
  ][0]!;
}

const runningMember = memberFrom(runningShell);
const idleMember = memberFrom(idleShell);

describe("worker commands", () => {
  it("scopes interrupt to the worker's machine and active run or subagent", () => {
    expect(buildInterruptTurnCommand({ member: runningMember, shell: runningShell })).toEqual({
      environmentId,
      input: { threadId, runId },
    });

    expect(
      buildInterruptTurnCommand({
        member: { ...runningMember, activeSubagentId: "sub-1" },
        shell: runningShell,
      }),
    ).toEqual({
      environmentId,
      input: { threadId, runId, subagentId: NodeId.make("sub-1") },
    });

    expect(() => buildInterruptTurnCommand({ member: idleMember, shell: idleShell })).toThrow(
      /no active run/i,
    );
  });

  it("normalizes omitted activeRunId to null for idle workers and rejects stale run or provider changes", () => {
    const omittedIdle: AgentChatMember = { ...idleMember, activeRunId: undefined };
    const messageId = MessageId.make("msg-1");

    expect(
      buildSteerTurnCommand({
        member: omittedIdle,
        shell: idleShell,
        text: "Continue",
        mode: "steer",
        messageId,
      }),
    ).toEqual({
      environmentId,
      input: {
        commandId: deliveryCommandId(messageId),
        threadId,
        message: { messageId, role: "user", text: "Continue", attachments: [] },
        runtimeMode: idleShell.runtimeMode,
        interactionMode: idleShell.interactionMode,
        dispatchMode: "auto",
      },
    });
    expect(buildStopSessionCommand({ member: omittedIdle, shell: idleShell })).toEqual({
      environmentId,
      input: { threadId },
    });

    // Idle snapshot becomes stale once a run starts.
    expect(() => buildStopSessionCommand({ member: omittedIdle, shell: runningShell })).toThrow(
      /worker changed/i,
    );
    // Running snapshot becomes stale when a different run starts or provider instance changes.
    const nextRunShell: EnvironmentThreadShell = {
      ...runningShell,
      runtime: { ...runningShell.runtime!, activeRunId: RunId.make("run-2") },
    };
    expect(() => buildInterruptTurnCommand({ member: runningMember, shell: nextRunShell })).toThrow(
      /worker changed/i,
    );
    expect(() => buildStopSessionCommand({ member: runningMember, shell: nextRunShell })).toThrow(
      /worker changed/i,
    );
    const movedProviderShell: EnvironmentThreadShell = {
      ...runningShell,
      modelSelection: {
        ...runningShell.modelSelection,
        instanceId: ProviderInstanceId.make("other-provider"),
      },
    };
    expect(() =>
      buildInterruptTurnCommand({ member: runningMember, shell: movedProviderShell }),
    ).toThrow(/worker changed/i);
    expect(() =>
      buildChangeModelCommand({
        member: runningMember,
        shell: movedProviderShell,
        model: "next-model",
      }),
    ).toThrow(/changed provider/i);
  });

  it("maps running delivery modes to steer, queue, and restart", () => {
    const messageId = MessageId.make("msg-2");
    expect(
      buildSteerTurnCommand({
        member: runningMember,
        shell: runningShell,
        text: "Steer",
        mode: "steer",
        messageId,
      }).input.dispatchMode,
    ).toBe("steer");
    expect(
      buildSteerTurnCommand({
        member: runningMember,
        shell: runningShell,
        text: "Queue",
        mode: "queue",
        messageId,
      }).input.dispatchMode,
    ).toBe("queue");
    expect(
      buildSteerTurnCommand({
        member: runningMember,
        shell: runningShell,
        text: "Interrupt",
        mode: "interrupt",
        messageId,
      }).input.dispatchMode,
    ).toBe("restart");
  });

  it("rejects archived, deleted, missing, or mismatched-host shells across worker actions", () => {
    const archivedShell: EnvironmentThreadShell = {
      ...runningShell,
      archivedAt: runningShell.updatedAt,
    };
    const deletedShell: EnvironmentThreadShell = {
      ...runningShell,
      deletedAt: runningShell.updatedAt,
    };
    const wrongEnvShell: EnvironmentThreadShell = {
      ...runningShell,
      environmentId: otherEnvironmentId,
    };

    for (const badShell of [null, archivedShell, deletedShell, wrongEnvShell]) {
      expect(() =>
        buildSteerTurnCommand({
          member: runningMember,
          shell: badShell,
          text: "Hi",
          mode: "steer",
          messageId: MessageId.make("msg-3"),
        }),
      ).toThrow(/not loaded/i);
      expect(() => buildInterruptTurnCommand({ member: runningMember, shell: badShell })).toThrow(
        /not loaded/i,
      );
      expect(() => buildStopSessionCommand({ member: runningMember, shell: badShell })).toThrow(
        /not loaded/i,
      );
      expect(() =>
        buildChangeModelCommand({ member: runningMember, shell: badShell, model: "m2" }),
      ).toThrow(/not loaded/i);
    }

    expect(
      buildChangeModelCommand({ member: runningMember, shell: runningShell, model: "m2" }),
    ).toEqual({
      environmentId,
      input: {
        threadId,
        modelSelection: { ...runningShell.modelSelection, model: "m2" },
      },
    });
  });
});

describe("approval command validation", () => {
  const baseApproval: ThreadPendingApproval = {
    requestId,
    createdAt: runningShell.updatedAt,
    requestKind: "command",
    responseCapability: "live",
    detail: "git status",
  };

  const pendingWith = (approval: ThreadPendingApproval): PendingThreadRequests => ({
    approvals: [approval],
    userInputs: [],
  });

  it("builds a scoped command for live approvals with detail or pushHooks and offered decisions", () => {
    expect(
      buildRespondToApprovalCommand({
        environmentId,
        threadId,
        requestId,
        decision: "accept",
        shell: runningShell,
        pending: pendingWith(baseApproval),
      }),
    ).toEqual({
      environmentId,
      input: { threadId, requestId, decision: "accept" },
    });

    expect(
      buildRespondToApprovalCommand({
        environmentId,
        threadId,
        requestId,
        decision: "decline",
        shell: runningShell,
        pending: pendingWith({
          requestId,
          createdAt: runningShell.updatedAt,
          requestKind: "command",
          responseCapability: "live",
          pushHooks: { branch: "main", files: [".husky/pre-push"], commands: [] },
          options: [{ decision: "decline", label: "Decline" }],
        }),
      }),
    ).toEqual({
      environmentId,
      input: { threadId, requestId, decision: "decline" },
    });
  });

  it("rejects expired, detail-less, unoffered, project-scoped, widened, or archived/deleted approvals", () => {
    const projectOnlyAccept = pendingWith({
      ...baseApproval,
      options: [
        { decision: "decline", label: "Decline" },
        { decision: "accept", label: "Always allow", scope: "project" },
      ],
    });
    expect(() =>
      buildRespondToApprovalCommand({
        environmentId,
        threadId,
        requestId,
        decision: "accept",
        shell: runningShell,
        pending: projectOnlyAccept,
      }),
    ).toThrow(/review the current approval/i);

    expect(() =>
      buildRespondToApprovalCommand({
        environmentId,
        threadId,
        requestId,
        decision: "acceptForSession" as unknown as "accept",
        shell: runningShell,
        pending: pendingWith(baseApproval),
      }),
    ).toThrow(/review the current approval/i);

    expect(() =>
      buildRespondToApprovalCommand({
        environmentId,
        threadId,
        requestId,
        decision: "accept",
        shell: runningShell,
        pending: pendingWith({ ...baseApproval, responseCapability: "not_resumable" }),
      }),
    ).toThrow(/review the current approval/i);

    expect(() =>
      buildRespondToApprovalCommand({
        environmentId,
        threadId,
        requestId,
        decision: "accept",
        shell: runningShell,
        pending: pendingWith({ ...baseApproval, detail: "   " }),
      }),
    ).toThrow(/review the current approval/i);

    expect(() =>
      buildRespondToApprovalCommand({
        environmentId,
        threadId,
        requestId: "expired",
        decision: "decline",
        shell: runningShell,
        pending: pendingWith(baseApproval),
      }),
    ).toThrow(/review the current approval/i);

    expect(() =>
      buildRespondToApprovalCommand({
        environmentId,
        threadId,
        requestId,
        decision: "accept",
        shell: { ...runningShell, archivedAt: runningShell.updatedAt },
        pending: pendingWith(baseApproval),
      }),
    ).toThrow(/review the current approval/i);

    expect(() =>
      buildRespondToApprovalCommand({
        environmentId,
        threadId,
        requestId,
        decision: "accept",
        shell: { ...runningShell, deletedAt: runningShell.updatedAt },
        pending: pendingWith(baseApproval),
      }),
    ).toThrow(/review the current approval/i);
  });
});

describe("user-input command validation", () => {
  const multiQuestionRequest: ThreadPendingUserInput = {
    requestId,
    createdAt: runningShell.updatedAt,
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
        minSelections: 2,
        allowCustomAnswer: false,
        options: [
          { label: "Copy", value: "copy", description: "Check words" },
          { label: "Style", value: "style", description: "Check formatting" },
          { label: "Facts", value: "facts", description: "Check claims" },
        ],
      },
      {
        id: "notes",
        header: "Notes",
        question: "Any notes?",
        options: [],
        multiSelect: false,
        required: false,
      },
      {
        id: "extras",
        header: "Extras",
        question: "Optional checks?",
        options: [
          { label: "Lint", description: "Run lint" },
          { label: "Tests", description: "Run tests" },
        ],
        multiSelect: true,
      },
    ],
  };

  const pending: PendingThreadRequests = { approvals: [], userInputs: [multiQuestionRequest] };

  it("accepts valid multi-question, multi-select, optional blank, and message-mode answers", () => {
    const answers = {
      title: "Chapter 1",
      review: ["copy", "style"],
      notes: "",
      extras: [],
    };
    expect(
      buildRespondToUserInputCommand({
        environmentId,
        threadId,
        requestId,
        answers,
        shell: runningShell,
        pending,
      }),
    ).toEqual({
      environmentId,
      input: { threadId, requestId, answers },
    });

    // Optional single-choice / text may be omitted, and multi-select with custom allowed accepts text.
    const messageAnswers = {
      title: "Chapter 2",
      review: ["copy", "facts"],
      extras: "Custom check",
    };
    expect(
      buildRespondToUserInputCommand({
        environmentId,
        threadId,
        requestId,
        answers: messageAnswers,
        shell: runningShell,
        pending: {
          approvals: [],
          userInputs: [{ ...multiQuestionRequest, responseCapability: "message" }],
        },
      }),
    ).toEqual({
      environmentId,
      input: { threadId, requestId, answers: messageAnswers },
    });
  });

  it("rejects expired, unknown-key, missing-required, blank, unoffered, duplicate, under-minimum, wrong-shape, or archived/deleted user inputs", () => {
    const invalidAnswersList = [
      { title: "   ", review: ["copy", "style"], extras: [] },
      { title: "Ch 1", review: ["copy"], extras: [] },
      { title: "Ch 1", review: [], extras: [] },
      { title: "Ch 1", review: ["copy", "copy"], extras: [] },
      { title: "Ch 1", review: ["copy", "unknown"], extras: [] },
      { title: "Ch 1", review: "copy", extras: [] },
      { title: ["Ch 1"], review: ["copy", "style"], extras: [] },
      { title: "Ch 1", review: ["copy", "style"], extras: [], unexpected: "x" },
      { title: "Ch 1", extras: [] },
      { title: "Ch 1", review: ["copy", "style"], extras: "   " },
    ];

    for (const answers of invalidAnswersList) {
      expect(() =>
        buildRespondToUserInputCommand({
          environmentId,
          threadId,
          requestId,
          answers,
          shell: runningShell,
          pending,
        }),
      ).toThrow(/no longer waiting/i);
    }

    const validAnswers = { title: "Ch 1", review: ["copy", "style"], extras: [] };
    expect(() =>
      buildRespondToUserInputCommand({
        environmentId,
        threadId,
        requestId,
        answers: validAnswers,
        shell: runningShell,
        pending: {
          approvals: [],
          userInputs: [{ ...multiQuestionRequest, responseCapability: "not_resumable" }],
        },
      }),
    ).toThrow(/no longer waiting/i);

    expect(() =>
      buildRespondToUserInputCommand({
        environmentId,
        threadId,
        requestId,
        answers: validAnswers,
        shell: { ...runningShell, archivedAt: runningShell.updatedAt },
        pending,
      }),
    ).toThrow(/no longer waiting/i);

    expect(() =>
      buildRespondToUserInputCommand({
        environmentId,
        threadId,
        requestId,
        answers: validAnswers,
        shell: { ...runningShell, deletedAt: runningShell.updatedAt },
        pending,
      }),
    ).toThrow(/no longer waiting/i);
  });
});
