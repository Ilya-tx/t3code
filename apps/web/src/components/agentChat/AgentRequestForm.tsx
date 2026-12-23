import { useAtomValue } from "@effect/atom-react";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  seedUserInputDraftAnswers,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { ApprovalText } from "../chat/ApprovalText";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "../chat/PushHooksApprovalDetails";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { useAgentDraft } from "./AgentDrafts";
import type { AgentChatActions, AgentChatApprovalAction } from "./types";

type Drafts = Record<string, PendingUserInputDraftAnswer>;

function Questions({
  request,
  drafts,
  onChange,
  busy,
  disabled,
  submit,
}: {
  readonly request: ThreadPendingUserInput;
  readonly drafts: Drafts;
  readonly onChange: (answers: Drafts) => void;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly submit: (
    answers: Parameters<AgentChatActions["respondToUserInput"]>[0]["answers"],
  ) => void;
}) {
  const gt = useGT();

  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  return (
    <form
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && !disabled && answers) submit(answers);
      }}
    >
      {request.questions.map((question) => {
        const draft = drafts[question.id];
        const allowCustom =
          question.allowCustomAnswer !== false &&
          !(question.multiSelect && question.required && question.minSelections !== undefined);
        return (
          <fieldset key={question.id} disabled={disabled || busy} className="min-w-0 space-y-2">
            <legend className="pb-1 text-base leading-snug font-medium wrap-anywhere">
              {question.question}
            </legend>
            <div className="flex flex-col items-stretch gap-0.5">
              {question.options.map((option) => {
                const value = option.value ?? option.label;
                const selected = isPendingUserInputOptionSelected(question, draft, value);
                return (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={selected}
                    className="flex min-w-0 items-start gap-2.5 rounded-lg px-2.5 py-2.5 text-left text-sm wrap-anywhere hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60 aria-pressed:bg-muted"
                    onClick={() =>
                      onChange({
                        ...drafts,
                        [question.id]: togglePendingUserInputOptionSelection(
                          question,
                          draft,
                          value,
                        ),
                      })
                    }
                  >
                    <span
                      aria-hidden
                      className={`mt-0.5 grid size-4 shrink-0 place-items-center border ${question.multiSelect ? "rounded" : "rounded-full"} ${selected ? "border-foreground bg-foreground text-background" : "border-muted-foreground/50"}`}
                    >
                      {selected ? <CheckIcon className="size-3" /> : null}
                    </span>
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span>{option.label}</span>
                      {option.description?.trim() &&
                      option.description.trim() !== option.label.trim() ? (
                        <span className="text-xs text-muted-foreground">{option.description}</span>
                      ) : null}
                      {option.preview ? (
                        <span className="text-xs whitespace-pre-wrap">{option.preview}</span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
            {question.multiSelect ? (
              <p className="text-xs text-muted-foreground">
                {question.minSelections
                  ? gt`Minimum selections: ${{ count: question.minSelections }}`
                  : gt`Select all that apply`}
              </p>
            ) : null}
            {allowCustom ? (
              <Textarea
                rows={2}
                size="sm"
                aria-label={question.question}
                placeholder={question.options.length > 0 ? gt`Other answer` : gt`Your answer`}
                value={draft?.customAnswer ?? ""}
                onChange={(event) => {
                  const text = event.currentTarget.value;
                  onChange({
                    ...drafts,
                    [question.id]: setPendingUserInputCustomAnswer(question, draft, text),
                  });
                }}
              />
            ) : null}
          </fieldset>
        );
      })}
      <Button
        type="submit"
        size="sm"
        className="self-start"
        disabled={busy || disabled || !answers}
        aria-busy={busy || undefined}
      >
        {request.questions.length === 1 ? gt`Send answer` : gt`Send answers`}
      </Button>
    </form>
  );
}

export function AgentRequestForm({
  approval,
  actions,
  onResolved,
  fallback,
}: {
  readonly approval: AgentChatApprovalAction;
  readonly actions: AgentChatActions;
  readonly onResolved: (resolution: NonNullable<AgentChatApprovalAction["resolved"]>) => void;
  readonly fallback: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId, requestId } = approval;
  const ref = { environmentId, threadId };
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(ref));
  const live = useAtomValue(environmentThreadDetails.statusAtom(ref)) === "live";
  const permitted = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [draft, updateDraft] = useAgentDraft(approval);
  const busy = draft.busy === true;
  const [error, setError] = useState<string | null>(null);
  const respond = async (
    send: () => Promise<void>,
    resolution: NonNullable<AgentChatApprovalAction["resolved"]>,
  ) => {
    if (!live || !permitted || busy) return;
    updateDraft({ busy: true });
    setError(null);
    try {
      await send();
      updateDraft(null);
      onResolved(resolution);
    } catch (cause) {
      updateDraft({ busy: false });
      setError(cause instanceof Error ? cause.message : gt`That action did not go through`);
    }
  };
  const request =
    approval.kind === "approval"
      ? pending?.approvals.find((entry) => entry.requestId === requestId)
      : null;
  const input =
    approval.kind === "user-input"
      ? pending?.userInputs.find((entry) => entry.requestId === requestId)
      : null;
  if (!live || (!request && !input)) return fallback;
  if (
    request?.responseCapability === "not_resumable" ||
    input?.responseCapability === "not_resumable"
  ) {
    return (
      <div className="space-y-2">
        <p className="text-xs text-muted-foreground">{gt`This request is no longer active.`}</p>
        {fallback}
      </div>
    );
  }
  const options = request?.options?.filter(
    (option) =>
      (option.decision === "accept" || option.decision === "decline") && option.scope !== "project",
  ) ?? [
    { decision: "decline" as const, label: gt`Decline` },
    { decision: "accept" as const, label: gt`Approve` },
  ];
  return (
    <div className="min-w-0 space-y-2">
      {request && (request.detail?.trim() || request.pushHooks) ? (
        <>
          <div data-testid="approval-detail">
            {request.pushHooks ? (
              <>
                <p className="mb-1 text-sm">{m(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
                <PushHooksApprovalDetails pushHooks={request.pushHooks} />
              </>
            ) : (
              <ApprovalText text={request.detail ?? ""} />
            )}
          </div>
          {request.appName ? (
            <p className="text-xs text-muted-foreground">{request.appName}</p>
          ) : null}
          {request.reason ? <p className="text-xs wrap-anywhere">{request.reason}</p> : null}
          {request.fullAccessOverride ? (
            <p className="text-xs text-muted-foreground">
              {fullAccessOverrideExplanation(request.fullAccessOverride, m)}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {options.length ? (
              <ComposerPendingApprovalActions
                environmentId={environmentId}
                requestId={request.requestId}
                options={options}
                disabled={!permitted}
                canRespond={live}
                isResponding={busy}
                onRespondToApproval={async (_, decision) => {
                  if (decision !== "accept" && decision !== "decline") return;
                  await respond(
                    () => actions.respondToApproval({ ...ref, requestId, decision }),
                    decision === "accept" ? "approved" : "declined",
                  );
                }}
              />
            ) : (
              fallback
            )}
          </div>
        </>
      ) : input?.questions.length ? (
        <Questions
          request={input}
          drafts={draft.answers ?? seedUserInputDraftAnswers(input.questions, {})}
          onChange={(answers) => updateDraft({ answers })}
          busy={busy}
          disabled={!permitted}
          submit={(answers) =>
            void respond(
              () => actions.respondToUserInput({ ...ref, requestId, answers }),
              "answered",
            )
          }
        />
      ) : (
        fallback
      )}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
