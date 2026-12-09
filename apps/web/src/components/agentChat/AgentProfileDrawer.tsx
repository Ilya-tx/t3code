import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleStopIcon,
  LockIcon,
  MessageCircleIcon,
  PauseIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentProviders } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import { ActionButton, type GT, reportActionError, ReviewInThreadButton } from "./InlineCards";
import { deliveryModeLabel, MemberAvatar, StatusDot, statusLabel, tierLabel } from "./MessageRow";
import { DrawerShell } from "./ThreadDrawer";
import type { AgentChatActions, AgentChatMember, ComposerDeliveryMode } from "./types";

const STALE_SYNC_SEC = 5 * 60;

function syncLabel(gt: GT, seconds: number | null): string {
  if (seconds === null) return gt`No check-in yet`;
  if (seconds < 60) return gt`${{ seconds: Math.max(0, Math.round(seconds)) }}s ago`;
  if (seconds < 3600) return gt`${{ minutes: Math.round(seconds / 60) }}m ago`;
  return gt`${{ hours: Math.round(seconds / 3600) }}h ago`;
}

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-2xs text-muted-foreground">{label}</dt>
      <dd className="truncate text-sm text-foreground">{children}</dd>
    </div>
  );
}

function Section({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <section className="border-t border-border/70 px-4 py-3">
      <h3 className="mb-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
        {label}
      </h3>
      {children}
    </section>
  );
}

function Meter({
  label,
  used,
  limit,
  valueText,
}: {
  readonly label: string;
  readonly used: number;
  readonly limit: number;
  readonly valueText: string;
}) {
  const ratio = limit > 0 ? Math.min(1, used / limit) : 0;
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-2xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono text-foreground/80">{valueText}</span>
      </div>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={used}
        aria-valuetext={valueText}
        className="mt-1 h-1 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn(
            "h-full rounded-full",
            ratio >= 0.85 ? "bg-destructive" : ratio >= 0.66 ? "bg-warning" : "bg-foreground/45",
          )}
          style={{ width: `${ratio * 100}%` }}
        />
      </div>
    </div>
  );
}

/** Only the thread's own provider instance: a model switch never carries a slug across providers. */
function useModelOptions(member: AgentChatMember) {
  const providers = useEnvironmentProviders();
  const instanceId = member.providerInstanceId;
  const entries =
    member.environmentId && instanceId
      ? (providers.get(member.environmentId) ?? []).filter(
          (provider) => provider.instanceId === instanceId,
        )
      : [];
  const seen = new Set<string>();
  const options: Array<{ readonly slug: string; readonly label: string }> = [];
  for (const provider of entries) {
    for (const model of provider.models) {
      if (seen.has(model.slug)) continue;
      seen.add(model.slug);
      options.push({ slug: model.slug, label: getTriggerDisplayModelName(model, provider.driver) });
    }
  }
  return options;
}

function ModelSwitcher({
  member,
  actions,
}: {
  readonly member: AgentChatMember;
  readonly actions: AgentChatActions;
}) {
  const gt = useGT();
  const options = useModelOptions(member);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const current = options.find(
    (option) => option.slug === member.model || option.label === member.model,
  );
  const canSwitch = options.length > 0 && member.threadId !== undefined;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={!canSwitch || busy}
        render={
          <Button
            variant="outline"
            size="sm"
            className="w-full justify-between"
            aria-label={gt`Model: ${{ model: current?.label ?? member.model }}`}
          />
        }
      >
        <span className="min-w-0 truncate">{current?.label ?? member.model}</span>
        <ChevronDownIcon />
      </PopoverTrigger>
      <PopoverPopup align="start" padding="none" className="w-64">
        <div
          role="menu"
          aria-label={gt`Switch model`}
          className="max-h-72 overflow-y-auto overscroll-contain p-1"
        >
          {options.map((option) => {
            const selected = option.slug === current?.slug;
            return (
              <button
                key={option.slug}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => {
                  setOpen(false);
                  if (selected) return;
                  setBusy(true);
                  actions
                    .changeAgentModel(member, option.slug)
                    .then(() =>
                      toastManager.add({
                        type: "success",
                        title: gt`${{ name: member.name }} now runs ${{ model: option.label }}`,
                      }),
                    )
                    .catch((error: unknown) => reportActionError(gt, error))
                    .finally(() => setBusy(false));
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent"
              >
                <CheckIcon
                  className={cn("size-3.5 shrink-0", selected ? "text-primary" : "invisible")}
                />
                <span className="min-w-0 truncate">{option.label}</span>
              </button>
            );
          })}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function SteerBox({
  member,
  actions,
}: {
  readonly member: AgentChatMember;
  readonly actions: AgentChatActions;
}) {
  const gt = useGT();
  const [text, setText] = useState("");
  const [mode, setMode] = useState<ComposerDeliveryMode>("steer");
  const [sending, setSending] = useState(false);
  const send = () => {
    const message = text.trim();
    if (message.length === 0 || sending) return;
    setSending(true);
    actions
      .steerAgent(member, message, mode)
      .then(() => {
        setText("");
        toastManager.add({ type: "success", title: gt`Sent to ${{ name: member.name }}` });
      })
      .catch((error: unknown) => reportActionError(gt, error))
      .finally(() => setSending(false));
  };
  return (
    <div className="flex flex-col gap-2">
      <textarea
        value={text}
        rows={2}
        aria-label={gt`Steer ${{ name: member.name }}`}
        placeholder={gt`Tell ${{ name: member.name }} what to do next`}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            send();
          }
        }}
        className="max-h-32 min-h-16 w-full resize-none rounded-md border border-input bg-background px-2.5 py-2 text-sm text-foreground outline-none field-sizing-content placeholder:text-muted-foreground focus-visible:border-ring"
      />
      <div className="flex items-center gap-2">
        <ToggleGroup
          aria-label={gt`Delivery mode`}
          value={[mode]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "steer" || value === "queue" || value === "interrupt") setMode(value);
          }}
        >
          <Toggle value="steer">{deliveryModeLabel(gt, "steer")}</Toggle>
          <Toggle value="queue">{deliveryModeLabel(gt, "queue")}</Toggle>
          <Toggle value="interrupt">{deliveryModeLabel(gt, "interrupt")}</Toggle>
        </ToggleGroup>
        <Button
          size="xs"
          className="ml-auto"
          disabled={sending || text.trim().length === 0}
          aria-busy={sending || undefined}
          onClick={send}
        >
          {gt`Send`}
        </Button>
      </div>
    </div>
  );
}

function PendingGate({
  member,
  actions,
}: {
  readonly member: AgentChatMember;
  readonly actions: AgentChatActions;
}) {
  const gt = useGT();
  const [answer, setAnswer] = useState("");
  const { environmentId, threadId } = member;
  if (!environmentId || !threadId) return null;
  const approvalId = member.pendingApprovalId;
  const inputId = member.pendingUserInputId;
  if (!approvalId && !inputId) return null;
  const approvalDetail = member.pendingApprovalDetail?.trim() ?? "";
  return (
    <section className="mx-4 mb-3 rounded-md border border-border/70 border-l-2 border-l-primary bg-primary/4 px-3 py-2.5">
      <div className="text-xs font-medium text-primary">
        {approvalId ? gt`Waiting on your approval` : gt`Waiting on your answer`}
      </div>
      <p className="mt-1 text-sm leading-snug text-foreground">
        {approvalId ? member.pendingApprovalSummary : member.pendingUserInputQuestion}
      </p>
      {approvalId && approvalDetail.length > 0 ? (
        <pre
          data-testid="approval-detail"
          className="mt-1.5 max-h-40 overflow-auto rounded bg-muted/60 px-2 py-1.5 font-mono text-xs break-words whitespace-pre-wrap text-foreground/85"
        >
          {approvalDetail}
        </pre>
      ) : null}
      {approvalId && approvalDetail.length === 0 ? (
        <div className="mt-2 flex gap-2">
          <ReviewInThreadButton environmentId={environmentId} threadId={threadId} />
        </div>
      ) : approvalId ? (
        <div className="mt-2 flex gap-2">
          <ActionButton
            variant="default"
            onAction={() =>
              actions.respondToApproval({
                environmentId,
                threadId,
                requestId: approvalId,
                decision: "accept",
              })
            }
          >
            {gt`Approve`}
          </ActionButton>
          <ActionButton
            onAction={() =>
              actions.respondToApproval({
                environmentId,
                threadId,
                requestId: approvalId,
                decision: "decline",
              })
            }
          >
            {gt`Decline`}
          </ActionButton>
        </div>
      ) : inputId ? (
        <div className="mt-2 flex gap-2">
          <input
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            aria-label={gt`Your answer`}
            placeholder={gt`Type your answer`}
            className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring"
          />
          <ActionButton
            variant="default"
            disabled={answer.trim().length === 0}
            onAction={() =>
              actions
                .respondToUserInput({
                  environmentId,
                  threadId,
                  requestId: inputId,
                  answer: answer.trim(),
                })
                .then(() => setAnswer(""))
            }
          >
            {gt`Send answer`}
          </ActionButton>
        </div>
      ) : null}
    </section>
  );
}

export interface AgentProfileDrawerProps {
  readonly member: AgentChatMember;
  readonly actions: AgentChatActions;
  readonly onClose: () => void;
  readonly onOpenDm: (member: AgentChatMember) => void;
}

/** Who an agent is, what it holds, and the controls to steer, switch, pause, or stop it. */
export function AgentProfileDrawer({
  member,
  actions,
  onClose,
  onOpenDm,
}: AgentProfileDrawerProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const [confirmStop, setConfirmStop] = useState(false);
  const stale = member.lastSyncAgoSec !== null && member.lastSyncAgoSec > STALE_SYNC_SEC;
  const { environmentId, threadId } = member;
  const live = member.status === "running" || member.status === "waiting";

  return (
    <DrawerShell
      testId="agent-chat-profile-drawer"
      title={gt`Agent profile`}
      closeLabel={gt`Close profile`}
      onClose={onClose}
    >
      <div className="flex items-start gap-3 px-4 pt-4 pb-3">
        <MemberAvatar initials={member.initials} tier={member.tier} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-base font-semibold text-foreground">{member.name}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span
              className={cn(
                "rounded px-1.5 py-px font-medium",
                member.isContractor
                  ? "border border-dashed border-success text-success-foreground"
                  : "bg-muted text-foreground/80",
              )}
            >
              {member.isContractor ? gt`Contractor · Blind` : tierLabel(gt, member.tier)}
            </span>
            <span className="inline-flex items-center gap-1">
              <StatusDot status={member.status} />
              {statusLabel(gt, member.status)}
            </span>
            <span className="font-mono">{member.hostLabel}</span>
          </div>
          <div className="mt-0.5 font-mono text-2xs text-muted-foreground/80">@{member.key}</div>
        </div>
      </div>

      <PendingGate member={member} actions={actions} />

      {member.latestError ? (
        <p className="mx-4 mb-3 rounded-md bg-destructive/8 px-3 py-2 text-sm leading-snug text-destructive">
          {member.latestError}
        </p>
      ) : null}

      <dl className="grid grid-cols-2 gap-x-3 gap-y-2.5 px-4 pb-3">
        <Field label={gt`Role`}>{member.roleLabel}</Field>
        <Field label={gt`Last check-in`}>
          <span className={cn(stale && "text-warning-foreground")}>
            {syncLabel(gt, member.lastSyncAgoSec)}
          </span>
        </Field>
        {member.branch ? (
          <Field label={gt`Branch`}>
            <span className="font-mono text-xs">{member.branch}</span>
          </Field>
        ) : null}
        {member.worktreePath ? (
          <Field label={gt`Worktree`}>
            <span className="font-mono text-xs">{member.worktreePath}</span>
          </Field>
        ) : null}
        {member.latestCheckExitCode !== undefined && member.latestCheckExitCode !== null ? (
          <Field label={gt`Last check`}>
            <span
              className={cn(
                "font-mono text-xs font-semibold",
                member.latestCheckExitCode === 0 ? "text-success-foreground" : "text-destructive",
              )}
            >
              EXIT {member.latestCheckExitCode}
            </span>
          </Field>
        ) : null}
      </dl>

      {member.runtimeCapMin !== undefined || member.contextLimitK !== undefined ? (
        <div className="flex flex-col gap-2.5 px-4 pb-3">
          {member.runtimeCapMin !== undefined ? (
            <Meter
              label={gt`Runtime`}
              used={member.runtimeUsedMin ?? 0}
              limit={member.runtimeCapMin}
              valueText={`${Math.round(member.runtimeUsedMin ?? 0)}m / ${member.runtimeCapMin}m`}
            />
          ) : null}
          {member.contextLimitK !== undefined ? (
            <Meter
              label={gt`Context`}
              used={member.contextUsedK ?? 0}
              limit={member.contextLimitK}
              valueText={`${member.contextUsedK ?? 0}K / ${member.contextLimitK}K`}
            />
          ) : null}
        </div>
      ) : null}

      {member.currentGoal || member.locks.length > 0 ? (
        <Section label={gt`Current goal`}>
          {member.currentGoal ? (
            <p className="text-sm leading-snug text-foreground/90">{member.currentGoal}</p>
          ) : null}
          {member.locks.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-1">
              {member.locks.map((lock) => (
                <span
                  key={lock}
                  className="inline-flex max-w-full min-w-0 items-center gap-1 rounded border border-border/70 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
                >
                  <LockIcon className="size-2.5 shrink-0" />
                  <span className="min-w-0 truncate">{lock}</span>
                </span>
              ))}
            </div>
          ) : null}
        </Section>
      ) : null}

      <Section label={gt`Model`}>
        <ModelSwitcher member={member} actions={actions} />
      </Section>

      <Section label={gt`Steer`}>
        <SteerBox member={member} actions={actions} />
      </Section>

      <Section label={gt`Controls`}>
        <div className="grid grid-cols-2 gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={!environmentId || !threadId}
            onClick={() => {
              if (!environmentId || !threadId) return;
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
              });
            }}
          >
            <ArrowUpRightIcon />
            {gt`Open thread`}
          </Button>
          <Button variant="outline" size="sm" onClick={() => onOpenDm(member)}>
            <MessageCircleIcon />
            {gt`1:1 message`}
          </Button>
          <ActionButton size="sm" disabled={!live} onAction={() => actions.interruptAgent(member)}>
            <PauseIcon />
            {gt`Interrupt`}
          </ActionButton>
          {confirmStop ? (
            <ActionButton
              size="sm"
              variant="destructive"
              onAction={() => actions.stopAgentSession(member).then(() => setConfirmStop(false))}
            >
              <CircleStopIcon />
              {gt`Confirm stop`}
            </ActionButton>
          ) : (
            <Button
              variant="destructive-outline"
              size="sm"
              disabled={member.status === "retired"}
              onClick={() => setConfirmStop(true)}
            >
              <CircleStopIcon />
              {gt`Stop session`}
            </Button>
          )}
        </div>
      </Section>
    </DrawerShell>
  );
}
