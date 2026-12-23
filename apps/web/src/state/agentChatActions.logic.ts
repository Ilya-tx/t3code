import {
  normalizeSelectedOptionValues,
  type PendingUserInputAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  PendingThreadRequests,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  type EnvironmentId,
  type MessageId,
  NodeId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { mSource as m, msg } from "gt-react";

import { deliveryCommandId, threadIsRunning } from "../components/agentChat/agentChat.logic";
import type { AgentChatMember, ComposerDeliveryMode } from "../components/agentChat/types";

type UserInputQuestion = ThreadPendingUserInput["questions"][number];

export function isLiveThreadShell(
  shell: EnvironmentThreadShell | null,
): shell is EnvironmentThreadShell {
  return shell !== null && shell.archivedAt === null && shell.deletedAt === null;
}

function matchesScopedLiveShell(
  shell: EnvironmentThreadShell | null,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): shell is EnvironmentThreadShell {
  return isLiveThreadShell(shell) && shell.environmentId === environmentId && shell.id === threadId;
}

export function resolveMemberThread(member: AgentChatMember): {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
} {
  if (member.environmentId === undefined || member.threadId === undefined) {
    throw new Error(m(msg`${{ name: member.name }} has no thread to message.`));
  }
  return { environmentId: member.environmentId, threadId: member.threadId };
}

function resolveCurrentWorker(
  member: AgentChatMember,
  shell: EnvironmentThreadShell | null,
): {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly shell: EnvironmentThreadShell;
} {
  const ref = resolveMemberThread(member);
  if (!matchesScopedLiveShell(shell, ref.environmentId, ref.threadId)) {
    throw new Error(m(msg`${{ name: member.name }} is not loaded on this device.`));
  }
  if (
    (shell.runtime?.activeRunId ?? null) !== (member.activeRunId ?? null) ||
    shell.modelSelection.instanceId !== member.providerInstanceId
  ) {
    throw new Error(m(msg("The worker changed. Review its current activity and try again.")));
  }
  return { ...ref, shell };
}

export function buildSteerTurnCommand(input: {
  readonly member: AgentChatMember;
  readonly shell: EnvironmentThreadShell | null;
  readonly text: string;
  readonly mode: ComposerDeliveryMode;
  readonly messageId: MessageId;
}) {
  const ref = resolveCurrentWorker(input.member, input.shell);
  const { shell } = ref;
  const running = threadIsRunning(shell);
  const dispatchMode: "auto" | "restart" | "queue" | "steer" = !running
    ? "auto"
    : input.mode === "interrupt"
      ? "restart"
      : input.mode === "queue"
        ? "queue"
        : "steer";
  return {
    environmentId: ref.environmentId,
    input: {
      commandId: deliveryCommandId(input.messageId),
      threadId: ref.threadId,
      message: {
        messageId: input.messageId,
        role: "user" as const,
        text: input.text,
        attachments: [],
      },
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      dispatchMode,
    },
  };
}

export function buildInterruptTurnCommand(input: {
  readonly member: AgentChatMember;
  readonly shell: EnvironmentThreadShell | null;
}) {
  const ref = resolveCurrentWorker(input.member, input.shell);
  const runId = input.member.activeRunId ?? null;
  const subagentId = input.member.activeSubagentId?.trim() || null;
  if (!runId && !subagentId) {
    throw new Error(m(msg("This worker has no active run to interrupt.")));
  }
  return {
    environmentId: ref.environmentId,
    input: {
      threadId: ref.threadId,
      ...(runId ? { runId } : {}),
      ...(subagentId ? { subagentId: NodeId.make(subagentId) } : {}),
    },
  };
}

export function buildStopSessionCommand(input: {
  readonly member: AgentChatMember;
  readonly shell: EnvironmentThreadShell | null;
}) {
  const ref = resolveCurrentWorker(input.member, input.shell);
  return {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId },
  };
}

export function buildChangeModelCommand(input: {
  readonly member: AgentChatMember;
  readonly shell: EnvironmentThreadShell | null;
  readonly model: string;
}) {
  const ref = resolveMemberThread(input.member);
  const { shell } = input;
  if (!matchesScopedLiveShell(shell, ref.environmentId, ref.threadId)) {
    throw new Error(m(msg`${{ name: input.member.name }} is not loaded on this device.`));
  }
  // The picker lists one provider's models; a thread that moved provider since must re-pick.
  if (
    input.member.providerInstanceId === undefined ||
    shell.modelSelection.instanceId !== input.member.providerInstanceId
  ) {
    throw new Error(m(msg`${{ name: input.member.name }} changed provider. Pick the model again.`));
  }
  return {
    environmentId: ref.environmentId,
    input: {
      threadId: ref.threadId,
      modelSelection: { ...shell.modelSelection, model: input.model },
    },
  };
}

export function buildRespondToApprovalCommand(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly decision: "accept" | "decline";
  readonly shell: EnvironmentThreadShell | null;
  readonly pending: PendingThreadRequests | null;
}) {
  const { environmentId, threadId, requestId, decision, shell, pending } = input;
  const request = pending?.approvals.find((entry) => entry.requestId === requestId);
  if (
    !matchesScopedLiveShell(shell, environmentId, threadId) ||
    (decision !== "accept" && decision !== "decline") ||
    !request ||
    request.responseCapability !== "live" ||
    (!request.detail?.trim() && !request.pushHooks) ||
    (request.options !== undefined &&
      !request.options.some((option) => option.decision === decision && option.scope !== "project"))
  ) {
    throw new Error(m(msg("Review the current approval in the thread.")));
  }
  return {
    environmentId,
    input: { threadId, requestId: request.requestId, decision },
  };
}

function isExactOfferedOption(question: UserInputQuestion, value: string): boolean {
  const normalized = normalizeSelectedOptionValues(question, [value]);
  return normalized.length === 1 && normalized[0] === value;
}

function isValidCustomText(question: UserInputQuestion, value: string): boolean {
  return question.initialAnswer !== undefined ? value.length > 0 : value.trim().length > 0;
}

function isValidQuestionAnswer(
  question: UserInputQuestion,
  hasAnswer: boolean,
  answer: PendingUserInputAnswer | undefined,
): boolean {
  if (!hasAnswer) {
    return question.required === false;
  }
  if (answer === "" && question.required === false && question.options.length === 0) return true;
  if (question.multiSelect) {
    const selectionsRequired = question.required === true && question.minSelections !== undefined;
    if (Array.isArray(answer)) {
      if (!answer.every((entry) => typeof entry === "string")) return false;
      if (answer.length === 0) return question.required !== true;
      if (answer.length < (question.minSelections ?? 1)) return false;
      const normalized = normalizeSelectedOptionValues(question, answer);
      return (
        normalized.length === answer.length &&
        normalized.every((value, index) => value === answer[index])
      );
    }
    if (typeof answer !== "string") return false;
    if (question.allowCustomAnswer === false || selectionsRequired) return false;
    return isValidCustomText(question, answer);
  }
  if (typeof answer !== "string") return false;
  if (isExactOfferedOption(question, answer)) return true;
  if (question.allowCustomAnswer === false) return false;
  return isValidCustomText(question, answer);
}

export function buildRespondToUserInputCommand(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly answers: Readonly<Record<string, PendingUserInputAnswer>>;
  readonly shell: EnvironmentThreadShell | null;
  readonly pending: PendingThreadRequests | null;
}) {
  const { environmentId, threadId, requestId, answers, shell, pending } = input;
  const request = pending?.userInputs.find((entry) => entry.requestId === requestId);
  if (
    !matchesScopedLiveShell(shell, environmentId, threadId) ||
    !request ||
    (request.responseCapability !== "live" && request.responseCapability !== "message") ||
    request.questions.length === 0
  ) {
    throw new Error(m(msg("That question is no longer waiting for an answer.")));
  }
  const questionIds = new Set(request.questions.map((question) => question.id));
  if (
    Object.keys(answers).some((id) => !questionIds.has(id)) ||
    request.questions.some(
      (question) =>
        !isValidQuestionAnswer(question, Object.hasOwn(answers, question.id), answers[question.id]),
    )
  ) {
    throw new Error(m(msg("That question is no longer waiting for an answer.")));
  }
  return {
    environmentId,
    input: { threadId, requestId: request.requestId, answers },
  };
}
