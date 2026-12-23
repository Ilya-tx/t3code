import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  deriveResumableRunId,
  deriveThreadStructureRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import { deriveThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { trimMessageText } from "@t3tools/shared/model";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { ArrowUpIcon, ChevronDownIcon, PauseIcon, PlayIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { cn } from "~/lib/utils";
import { useQuietThreadProjection } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button, InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

const VISIBLE_ROWS = 3;

/** The first readable line of a queued message, with composer tokens flattened. */
function queuedPreview(text: string): string {
  if (isAttachmentOnlyBootstrapPrompt(text)) return "";
  const plain = assistantCitationsToPlainText(
    trimMessageText(
      composerFileLinksToPlainText(
        replaceComposerContextReferences(text, (reference) => reference.label),
      ),
    ),
  );
  return (
    plain
      .split(/\r?\n/)
      .find((line) => line.trim())
      ?.trim() ?? ""
  );
}

interface AgentQueueTarget<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

type AgentQueueCommand<Input> = (
  target: AgentQueueTarget<Input>,
) => Promise<AtomCommandResult<unknown, unknown>>;

/** The queue facts the drawer reads; `deriveThreadQueueWorkflowState` returns a superset. */
export interface AgentQueueWorkflow {
  readonly activeRun: { readonly id: RunId } | null;
  readonly queuedRuns: ReadonlyArray<{
    readonly run: { readonly id: RunId };
    readonly text: string;
    readonly stopBlocksPromotion: boolean;
    readonly startsOwnTurn: boolean;
  }>;
  readonly isHeld: boolean;
  readonly canSendNow: boolean;
  readonly canPromoteToSteer: boolean;
  readonly promoteSkipsCompaction: boolean;
}

export interface AgentQueueCommands {
  readonly promote: AgentQueueCommand<{
    readonly threadId: ThreadId;
    readonly queuedRunId: RunId;
    readonly targetRunId: RunId;
  }>;
  readonly resume: AgentQueueCommand<{ readonly threadId: ThreadId; readonly runId?: RunId }>;
  readonly cancel: AgentQueueCommand<{ readonly threadId: ThreadId; readonly runId: RunId }>;
}

/** One agent's user queue, for a narrow profile drawer. Every action names this host and thread. */
export function AgentQueue({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const messages = useMessages();
  const projection = useQuietThreadProjection(scopeThreadRef(environmentId, threadId))?.projection;
  const environment = useEnvironment(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const commands: AgentQueueCommands = {
    promote: useOrchestrationCommand(threadEnvironment.promoteQueuedRun, { reportFailure: false }),
    resume: useOrchestrationCommand(threadEnvironment.resumeThreadQueue, { reportFailure: false }),
    cancel: useOrchestrationCommand(threadEnvironment.cancelQueuedRun, { reportFailure: false }),
  };
  if (!projection) return null;
  const workflow = deriveThreadQueueWorkflowState(projection, messages);
  return (
    <AgentQueueView
      environmentId={environmentId}
      threadId={threadId}
      workflow={workflow}
      // An interrupted turn resumes from the thread itself, with its model and settings.
      runResumePending={
        workflow.isHeld &&
        deriveResumableRunId(projection, deriveThreadStructureRuntime(projection)) !== null
      }
      connected={environment?.connection.phase === "connected"}
      canOperate={canOperate}
      commands={commands}
    />
  );
}

export function AgentQueueView({
  environmentId,
  threadId,
  workflow,
  runResumePending,
  connected,
  canOperate,
  commands,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workflow: AgentQueueWorkflow;
  readonly runResumePending: boolean;
  readonly connected: boolean;
  readonly canOperate: boolean;
  readonly commands: AgentQueueCommands;
}) {
  const gt = useGT();
  const messages = useMessages();
  const threadKey = scopedThreadKey(scopeThreadRef(environmentId, threadId));
  // Keyed by thread so a send in flight, or an expanded list, never carries to another agent.
  const [busy, setBusy] = useState<{ readonly threadKey: string; readonly id: string } | null>(
    null,
  );
  const [expandedThreadKey, setExpandedThreadKey] = useState<string | null>(null);
  const showAll = expandedThreadKey === threadKey;
  const { promote, resume, cancel } = commands;

  const queued = workflow.queuedRuns;
  if (queued.length === 0 && !workflow.isHeld) return null;

  const isBusy = busy?.threadKey === threadKey;
  const disconnectedReason = gt`Reconnect to this agent's host to change its queue`;
  const activeRun = workflow.activeRun;
  const canSendRun = (startsOwnTurn: boolean, stopBlocksPromotion: boolean) =>
    workflow.canSendNow ||
    (workflow.canPromoteToSteer &&
      !stopBlocksPromotion &&
      (!startsOwnTurn || workflow.promoteSkipsCompaction));

  const run = async (
    id: string,
    action: () => Promise<AtomCommandResult<unknown, unknown> | null>,
  ) => {
    setBusy({ threadKey, id });
    const result = await action();
    setBusy((current) => (current?.threadKey === threadKey && current.id === id ? null : current));
    if (result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: messages(msg("That action did not go through")),
        description:
          errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          messages(msg("An error occurred.")),
      });
    }
  };

  const sendNow = (runId: RunId) =>
    run(runId, () =>
      workflow.canSendNow
        ? resume({ environmentId, input: { threadId, runId } })
        : activeRun !== null
          ? promote({
              environmentId,
              input: { threadId, queuedRunId: runId, targetRunId: activeRun.id },
            })
          : Promise.resolve(null),
    );

  const remove = async (runId: RunId, preview: string) => {
    const confirmed = await requestConfirmDialog(
      preview
        ? gt`Remove "${{ message: preview }}" from this agent's queue? It will not be sent.`
        : gt`Remove this message from this agent's queue? It will not be sent.`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    await run(runId, () => cancel({ environmentId, input: { threadId, runId } }));
  };

  const resumeQueue = () =>
    run("resume-queue", () => resume({ environmentId, input: { threadId } }));

  const collapsible = queued.length > VISIBLE_ROWS;
  const visible = collapsible && !showAll ? queued.slice(0, VISIBLE_ROWS - 1) : queued;
  const resumeDisabledReason = !connected
    ? disconnectedReason
    : runResumePending
      ? gt`Resume the interrupted turn from the agent's thread`
      : null;

  return (
    <div data-agent-queue className="flex min-w-0 flex-col gap-2 px-4 py-2">
      <div className="flex min-w-0 items-center gap-2 text-xs">
        <span className="text-muted-foreground">
          {gt`${plural(
            { count: queued.length },
            {
              one: part`${{ count: queued.length }} queued`,
              other: part`${{ count: queued.length }} queued`,
            },
          )}`}
        </span>
        {workflow.isHeld ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-warning/30 px-1.5 text-2xs text-warning-foreground">
            <PauseIcon aria-hidden className="size-3" />
            <T>Paused</T>
          </span>
        ) : null}
        {workflow.isHeld && canOperate ? (
          <SharedTooltipTrigger
            className="ms-auto"
            render={<span className="flex shrink-0" />}
            label={resumeDisabledReason ?? gt`Let this agent take its queued messages again`}
          >
            <Button
              size="xs"
              variant="outline"
              disabled={isBusy || resumeDisabledReason !== null}
              aria-busy={busy?.threadKey === threadKey && busy.id === "resume-queue"}
              onClick={() => void resumeQueue()}
              aria-label={gt`Resume queue`}
            >
              <PlayIcon aria-hidden />
              <T>Resume</T>
            </Button>
          </SharedTooltipTrigger>
        ) : null}
      </div>
      {queued.length > 0 ? (
        <ol className="flex min-w-0 flex-col gap-1">
          {visible.map((entry, index) => {
            const preview = queuedPreview(entry.text);
            const label = preview || messages(msg("Queued message"));
            const sendBlockedReason = !connected
              ? disconnectedReason
              : entry.stopBlocksPromotion && !workflow.canSendNow
                ? gt`Waits until the requested stop finishes`
                : !canSendRun(entry.startsOwnTurn, entry.stopBlocksPromotion)
                  ? gt`Sends when the current turn finishes`
                  : null;
            return (
              <li
                key={entry.run.id}
                className="flex min-w-0 items-start gap-2 rounded-md border border-dashed border-muted-foreground/30 px-2 py-1.5 text-xs"
              >
                <span aria-hidden className="w-3 shrink-0 text-muted-foreground tabular-nums">
                  {index + 1}
                </span>
                <span
                  className={cn(
                    "min-w-0 flex-1 line-clamp-2 wrap-anywhere",
                    preview ? "text-foreground" : "text-muted-foreground italic",
                  )}
                >
                  {label}
                </span>
                {canOperate ? (
                  <SharedTooltipTrigger
                    render={<span className="flex shrink-0" />}
                    label={sendBlockedReason ?? gt`Send now`}
                  >
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Send now: ${{ message: label }}`}
                      disabled={isBusy || sendBlockedReason !== null}
                      onClick={() => void sendNow(entry.run.id)}
                    >
                      <ArrowUpIcon />
                    </Button>
                  </SharedTooltipTrigger>
                ) : null}
                {canOperate ? (
                  <SharedTooltipTrigger
                    render={<span className="flex shrink-0" />}
                    label={connected ? gt`Remove from queue` : disconnectedReason}
                  >
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Remove from queue: ${{ message: label }}`}
                      disabled={isBusy || !connected}
                      onClick={() => void remove(entry.run.id, preview)}
                    >
                      <XIcon />
                    </Button>
                  </SharedTooltipTrigger>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
      {collapsible ? (
        <div className="self-start text-xs">
          <InlineButton
            tone="muted"
            className="self-start"
            aria-expanded={showAll}
            onClick={() => setExpandedThreadKey(showAll ? null : threadKey)}
          >
            {showAll
              ? gt`Show fewer`
              : gt`${plural(
                  { count: queued.length },
                  {
                    one: part`Show all ${{ count: queued.length }} queued`,
                    other: part`Show all ${{ count: queued.length }} queued`,
                  },
                )}`}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                showAll && "rotate-180",
              )}
            />
          </InlineButton>
        </div>
      ) : null}
    </div>
  );
}
