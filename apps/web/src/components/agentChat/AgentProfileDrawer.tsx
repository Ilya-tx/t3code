import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  ArrowUpIcon,
  ArrowLeftIcon,
  EllipsisIcon,
  GitBranchIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleStopIcon,
  LockIcon,
  MessageCircleIcon,
  PauseIcon,
} from "lucide-react";
import { type ReactNode, useState, useRef } from "react";

import { cn } from "~/lib/utils";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useEnvironmentScope } from "~/state/session";
import { useEnvironmentProviders, useConnectedEnvironmentIds } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuRadioGroup,
  MenuRadioItem,
} from "../ui/menu";
import { requestConfirmDialog } from "~/confirmDialog";
import { useRightPanelStore } from "~/rightPanelStore";
import { AgentPresets } from "./AgentPresets";
import { useMessageShortcut } from "./useMessageShortcut";
import { toastManager } from "../ui/toast";
import { type GT, reportActionError, ApprovalCard } from "./InlineCards";
import { deliveryModeLabel, StatusDot, statusLabel } from "./MessageRow";
import { useAgentDraft } from "./AgentDrafts";
import { AgentQueue } from "./AgentQueue";
import { DrawerShell } from "./ThreadDrawer";
import type { AgentChatActions, AgentChatMember, AgentChatMessage } from "./types";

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
  disabled,
}: {
  readonly disabled: boolean;
  readonly member: AgentChatMember;
  readonly actions: AgentChatActions;
}) {
  const gt = useGT();
  const options = useModelOptions(member);
  const [busy, setBusy] = useState(false);
  const current = options.find(
    (option) => option.slug === member.model || option.label === member.model,
  );
  const name = gt`Model: ${{ model: current?.label ?? member.model }}`;
  if (disabled || !options.length) return <MenuItem disabled>{name}</MenuItem>;
  return (
    <MenuSub>
      <MenuSubTrigger disabled={busy}>
        <span className="max-w-52 truncate">{name}</span>
      </MenuSubTrigger>
      <MenuSubPopup aria-label={gt`Switch model`}>
        <MenuRadioGroup value={current?.slug ?? ""}>
          {options.map((option) => (
            <MenuRadioItem
              key={option.slug}
              value={option.slug}
              onClick={() => {
                if (option.slug === current?.slug || busy) return;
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
            >
              {option.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}

function SteerBox({
  member,
  actions,
  disabled,
}: {
  readonly disabled: boolean;
  readonly member: AgentChatMember;
  readonly actions: AgentChatActions;
}) {
  const gt = useGT();
  const [draft, updateDraft] = useAgentDraft(member);
  const shouldSend = useMessageShortcut();
  const { text = "", busy: sending = false } = draft;
  const running = Boolean(member.activeRunId || member.activeSubagentId);
  const mode = running ? (draft.mode ?? "steer") : "steer";
  const input = useRef<HTMLTextAreaElement>(null);
  const [presetsOpen, setPresetsOpen] = useState(false);

  const send = () => {
    const message = text.trim();
    if (disabled || message.length === 0 || sending) return;
    updateDraft({ busy: true });
    input.current?.focus();
    actions
      .steerAgent(member, message, mode)
      .then(() => updateDraft(null))
      .catch((error: unknown) => {
        updateDraft({ busy: false });
        reportActionError(gt, error);
      });
  };
  return (
    <div className="flex flex-col rounded-2xl border border-input bg-card p-2 shadow-xs focus-within:border-ring/70">
      <textarea
        ref={input}
        value={text}
        disabled={disabled}
        readOnly={sending}
        rows={2}
        aria-label={gt`Steer ${{ name: member.name }}`}
        placeholder={gt`Send a message`}
        onChange={(event) => updateDraft({ text: event.target.value })}
        onKeyDown={(event) => {
          if (event.key === "Escape" && text) event.stopPropagation();
          if (shouldSend(event)) {
            event.preventDefault();
            send();
          }
        }}
        className="max-h-32 min-h-12 w-full resize-none bg-transparent px-2 py-1.5 text-sm text-foreground outline-none field-sizing-content placeholder:text-muted-foreground"
      />
      <div className="flex items-center gap-1">
        {running ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="xs"
                  disabled={disabled || sending}
                  aria-label={gt`Delivery mode`}
                />
              }
            >
              {deliveryModeLabel(gt, mode)} <ChevronDownIcon />
            </MenuTrigger>
            <MenuPopup align="start">
              {(["steer", "queue", "interrupt"] as const).map((value) => (
                <MenuItem key={value} onClick={() => updateDraft({ mode: value })}>
                  <CheckIcon className={cn(mode !== value && "invisible")} />
                  {deliveryModeLabel(gt, value)}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : null}
        {member.projectId && member.environmentId ? (
          <Popover open={presetsOpen} onOpenChange={setPresetsOpen}>
            <PopoverTrigger
              render={<Button size="xs" variant="ghost-muted" disabled={disabled || sending} />}
            >{gt`Presets`}</PopoverTrigger>
            <PopoverPopup align="start" className="w-80 max-w-[calc(100vw-2rem)]">
              <AgentPresets
                scope={{ environmentId: member.environmentId, projectId: member.projectId }}
                disabled={disabled || sending}
                onInsert={(value) => {
                  updateDraft({ text: text.trim() ? text + "\n\n" + value : value });
                  setPresetsOpen(false);
                  input.current?.focus();
                }}
              />
            </PopoverPopup>
          </Popover>
        ) : null}
        <Button
          size="icon-sm"
          className="ml-auto"
          aria-label={gt`Send`}
          disabled={disabled || sending || !text.trim()}
          aria-busy={sending || undefined}
          onClick={send}
        >
          <ArrowUpIcon />
        </Button>
      </div>
    </div>
  );
}

function PendingGate({ member, actions }: Pick<AgentProfileDrawerProps, "member" | "actions">) {
  const { environmentId, threadId, pendingApprovalId, pendingUserInputId } = member;
  const requestId = pendingApprovalId ?? pendingUserInputId;
  if (!environmentId || !threadId || !requestId) return null;
  return (
    <div className="min-w-0 px-4 pb-3">
      <ApprovalCard
        expanded
        key={requestId}
        actions={actions}
        approval={{
          environmentId,
          threadId,
          requestId,
          kind: pendingApprovalId ? "approval" : "user-input",
          summary: member.pendingApprovalSummary ?? member.pendingUserInputQuestion ?? "",
        }}
      />
    </div>
  );
}

export interface AgentProfileDrawerProps {
  readonly focused?: boolean;
  readonly onlyWorker?: boolean;
  readonly latest?: AgentChatMessage | undefined;
  readonly member: AgentChatMember;
  readonly actions: AgentChatActions;
  readonly onClose: () => void;
  readonly onOpenDm: (member: AgentChatMember) => void;
}

/** Who an agent is, what it holds, and the controls to steer, switch, pause, or stop it. */
export function AgentProfileDrawer({
  focused = false,
  onlyWorker = false,
  latest,
  member,
  actions,
  onClose,
  onOpenDm,
}: AgentProfileDrawerProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const [details, setDetails] = useState(false);
  const [composing, setComposing] = useState(false);
  const waitingForReply = Boolean(member.pendingApprovalId || member.pendingUserInputId);
  const showComposer = !waitingForReply || composing;
  const stale = member.lastSyncAgoSec !== null && member.lastSyncAgoSec > STALE_SYNC_SEC;
  const { environmentId, threadId } = member;
  const permitted = useEnvironmentScope(environmentId ?? null, AuthOrchestrationOperateScope);
  const connected = useConnectedEnvironmentIds();
  const disabled = !threadId || !environmentId || !permitted || !connected.includes(environmentId);
  const openThread = (changes: boolean) => {
    if (!environmentId || !threadId) return;
    const ref = scopeThreadRef(environmentId, threadId);
    if (changes) useRightPanelStore.getState().open(ref, "diff");
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };
  const stop = async () => {
    if (
      disabled ||
      (await requestConfirmDialog(
        gt`Stop all sessions for ${{ name: member.name }} on ${{ host: member.hostLabel }}? The thread history will stay available.`,
        { variant: "destructive" },
      )) !== true
    )
      return;
    await actions.stopAgentSession(member);
  };
  const menu = (
    <Menu>
      <MenuTrigger
        render={<Button variant="ghost-muted" size="icon-sm" aria-label={gt`Worker actions`} />}
      >
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {!showComposer && !disabled ? (
          <MenuItem onClick={() => setComposing(true)}>{gt`Send a message`}</MenuItem>
        ) : null}
        {member.model ? (
          <ModelSwitcher disabled={disabled} member={member} actions={actions} />
        ) : null}
        {environmentId && threadId ? (
          <MenuItem onClick={() => openThread(true)}>
            <GitBranchIcon />
            {gt`View changes`}
          </MenuItem>
        ) : null}
        <MenuItem onClick={() => onOpenDm(member)}>
          <MessageCircleIcon />
          {gt`1:1 message`}
        </MenuItem>
        <MenuItem onClick={() => setDetails(!details)}>
          {details ? gt`Hide details` : gt`Show details`}
        </MenuItem>
        {!disabled && member.status !== "retired" ? (
          <>
            <MenuSeparator />
            {member.activeRunId || member.activeSubagentId ? (
              <MenuItem
                onClick={() =>
                  void actions.interruptAgent(member).catch((error) => reportActionError(gt, error))
                }
              >
                <PauseIcon />
                {gt`Interrupt`}
              </MenuItem>
            ) : null}
            <MenuItem
              variant="destructive"
              onClick={() => void stop().catch((error) => reportActionError(gt, error))}
            >
              <CircleStopIcon />
              {gt`Stop session`}
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
  const heading = (
    <div className="flex min-w-0 items-center gap-1">
      {focused && !onlyWorker ? (
        <Button
          variant="ghost-muted"
          size="icon-sm"
          aria-label={gt`Back to workers`}
          onClick={onClose}
        >
          <ArrowLeftIcon />
        </Button>
      ) : null}
      <h2
        className={cn(
          "min-w-0 flex-1 truncate font-semibold tracking-tight",
          focused ? "text-xl" : "text-sm",
        )}
      >
        {member.name}
      </h2>
      {environmentId && threadId ? (
        <Button
          variant="ghost-muted"
          size="icon-sm"
          aria-label={gt`Open thread`}
          onClick={() => openThread(false)}
        >
          <ArrowUpRightIcon />
        </Button>
      ) : null}
      {menu}
    </div>
  );
  const footer = disabled ? (
    <p className="p-4 text-xs text-muted-foreground">
      {!threadId || !environmentId
        ? gt`No linked thread`
        : !connected.includes(environmentId)
          ? gt`Machine offline`
          : gt`Read-only access`}
    </p>
  ) : showComposer ? (
    <div className="p-3 sm:p-4" onFocusCapture={() => setComposing(true)}>
      <SteerBox disabled={disabled} member={member} actions={actions} />
    </div>
  ) : null;
  const body = (
    <>
      <div className="mb-5 flex flex-wrap items-center gap-x-2 gap-y-1 px-4 pt-1 text-xs text-muted-foreground">
        {waitingForReply ? null : (
          <>
            <StatusDot status={member.status} />
            {statusLabel(gt, member.status)}
            <span aria-hidden>·</span>
          </>
        )}
        <span className="max-w-full truncate">
          {[member.projectSlug, member.hostLabel, member.branch].filter(Boolean).join(" · ")}
        </span>
      </div>
      {latest?.body && latest.body !== member.currentGoal && !waitingForReply ? (
        <p className="px-4 pb-4 text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere">
          {latest.body}
        </p>
      ) : null}
      <PendingGate member={member} actions={actions} />
      {environmentId && threadId ? (
        <AgentQueue environmentId={environmentId} threadId={threadId} />
      ) : null}

      {member.latestError ? (
        <p className="mx-4 mb-3 rounded-md bg-destructive/8 px-3 py-2 text-sm leading-snug text-destructive">
          {member.latestError}
        </p>
      ) : null}

      {details ? (
        <>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-2.5 px-4 pb-3">
            <Field label={gt`Handle`}>@{member.key}</Field>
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
                    member.latestCheckExitCode === 0
                      ? "text-success-foreground"
                      : "text-destructive",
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
        </>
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
    </>
  );
  if (focused)
    return (
      <section
        data-testid="agent-chat-profile-drawer"
        aria-label={member.name}
        onKeyDown={(event) => {
          if (
            event.key === "Escape" &&
            !event.defaultPrevented &&
            event.currentTarget.contains(event.target as Node) &&
            !onlyWorker
          )
            onClose();
        }}
        className="mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col px-1 sm:px-4"
      >
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pt-5 sm:pt-10">
          <div className="px-4">{heading}</div>
          {body}
        </div>
        {footer}
      </section>
    );
  return (
    <DrawerShell
      testId="agent-chat-profile-drawer"
      title={heading}
      closeLabel={gt`Close profile`}
      onClose={onClose}
      footer={footer}
    >
      <div className="pt-2">{body}</div>
    </DrawerShell>
  );
}
