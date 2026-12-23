import type { AgentOrgTier } from "@t3tools/contracts/agentChat";
import { part, plural, useGT } from "gt-react";
import { ChevronRightIcon, CornerUpLeftIcon, UserRoundIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { ExitBadge, type GT, MessageCards } from "./InlineCards";
import type {
  AgentChatActions,
  AgentChatMessage,
  AgentMemberStatus,
  ComposerDeliveryMode,
} from "./types";

/** Everything a message row can ask the page to do. */
export interface MessageHandlers {
  readonly onOpenProfile: (memberId: string) => void;
  readonly onMention: (handle: string) => void;
  readonly onOpenThread: (messageId: string) => void;
  readonly onAssignFix: (draft: string) => void;
}

const TIER_TINT: Record<AgentOrgTier, string> = {
  "chief-orch": "bg-primary/14 text-primary",
  "sub-orch": "bg-info/14 text-info-foreground",
  "senior-lead": "bg-warning/16 text-warning-foreground",
  helper: "bg-success/14 text-success-foreground",
  reader: "bg-muted text-muted-foreground",
  contractor: "border border-dashed border-success bg-success/6 text-success-foreground",
  solo: "bg-secondary text-secondary-foreground",
};

const AVATAR_SIZE = {
  sm: "size-6 text-3xs",
  md: "size-7 text-2xs",
  lg: "size-9 text-xs",
} as const;

export function MemberAvatar({
  initials,
  tier,
  isSelf = false,
  size = "md",
  label,
  onClick,
  className,
}: {
  readonly initials: string;
  readonly tier: AgentOrgTier;
  readonly isSelf?: boolean | undefined;
  readonly size?: keyof typeof AVATAR_SIZE | undefined;
  readonly label?: string | undefined;
  readonly onClick?: (() => void) | undefined;
  readonly className?: string | undefined;
}) {
  const classes = cn(
    "inline-flex shrink-0 select-none items-center justify-center rounded-md font-semibold uppercase tracking-tight",
    AVATAR_SIZE[size],
    isSelf ? "bg-foreground/8 text-foreground" : TIER_TINT[tier],
    className,
  );
  if (!onClick) {
    return (
      <span aria-hidden className={classes}>
        {initials}
      </span>
    );
  }
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className={cn(
        classes,
        "cursor-pointer outline-none transition-shadow hover:ring-2 hover:ring-border focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      )}
    >
      {initials}
    </button>
  );
}

const STATUS_DOT: Record<AgentMemberStatus, string> = {
  running: "bg-success",
  interrupted: "bg-muted-foreground",
  waiting: "bg-warning",
  done: "bg-muted-foreground/45",
  failed: "bg-destructive",
  retired: "border border-muted-foreground/50 bg-transparent",
};

export function StatusDot({
  status,
  className,
}: {
  readonly status: AgentMemberStatus;
  readonly className?: string | undefined;
}) {
  return (
    <span
      aria-hidden
      className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT[status], className)}
    />
  );
}

export function statusLabel(gt: GT, status: AgentMemberStatus): string {
  switch (status) {
    case "running":
      return gt`Running`;
    case "waiting":
      return gt({ context: "an agent waiting on approval or input" })`Waiting`;
    case "done":
      return gt({ context: "an agent that finished or is idle" })`Done`;
    case "failed":
      return gt`Failed`;
    case "interrupted":
      return gt`Interrupted`;
    case "retired":
      return gt({ context: "an agent whose context was handed off and closed" })`Retired`;
  }
}

export function tierLabel(gt: GT, tier: AgentOrgTier): string {
  switch (tier) {
    case "chief-orch":
      return gt`Orchestrator`;
    case "sub-orch":
      return gt`Sub-orchestrator`;
    case "senior-lead":
      return gt`Lead`;
    case "helper":
      return gt`Helper`;
    case "reader":
      return gt({ context: "a read-only agent that only extracts facts" })`Reader`;
    case "contractor":
      return gt({
        context: "an outside agent that audits work without seeing how it was built",
      })`Contractor`;
    case "solo":
      return gt({ context: "a single agent thread working alone" })`Solo`;
  }
}

export function deliveryModeLabel(gt: GT, mode: ComposerDeliveryMode): string {
  switch (mode) {
    case "steer":
      return gt({ context: "send a message into an agent's running turn" })`Auto steer`;
    case "queue":
      return gt({ context: "send a message after the agent's current turn" })`Queue`;
    case "interrupt":
      return gt({ context: "stop the agent's turn and send a message" })`Interrupt`;
  }
}

const BODY_TOKEN = /(`[^`\n]+`|@[\w.-]*\w)/u;
const BODY_SPLIT = new RegExp(BODY_TOKEN.source, "gu");

function bodyParts(text: string) {
  const parts: Array<{ key: string; kind: "text" | "code" | "mention"; value: string }> = [];
  let offset = 0;
  for (const value of text.split(BODY_SPLIT)) {
    if (value.length > 0) {
      const kind = value.startsWith("`") ? "code" : value.startsWith("@") ? "mention" : "text";
      parts.push({ key: String(offset), kind, value });
    }
    offset += value.length;
  }
  return parts;
}

/** Message text with `@mention` chips and inline code. */
function MessageBody({
  text,
  onMention,
}: {
  readonly text: string;
  readonly onMention: (handle: string) => void;
}) {
  return (
    <>
      {bodyParts(text).map((entry) =>
        entry.kind === "code" ? (
          <code
            key={entry.key}
            className="rounded bg-muted px-1 py-px font-mono text-xs text-foreground"
          >
            {entry.value.slice(1, -1)}
          </code>
        ) : entry.kind === "mention" ? (
          <button
            key={entry.key}
            type="button"
            onClick={() => onMention(entry.value.slice(1))}
            className="rounded-sm bg-primary/10 px-0.5 font-medium text-primary outline-none hover:bg-primary/16 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {entry.value}
          </button>
        ) : (
          <span key={entry.key}>{entry.value}</span>
        ),
      )}
    </>
  );
}

function SystemLine({ text }: { readonly text: string }) {
  return (
    <div className="flex items-center gap-3 px-4 py-2 text-2xs text-muted-foreground sm:px-5">
      <span className="h-px flex-1 bg-border/70" />
      <span className="max-w-[80%] truncate">{text}</span>
      <span className="h-px flex-1 bg-border/70" />
    </div>
  );
}

export interface MessageRowProps {
  readonly message: AgentChatMessage;
  readonly continued?: boolean | undefined;
  readonly handlers: MessageHandlers;
  readonly actions: AgentChatActions;
  readonly fallbackMission: string;
  readonly hideActions?: boolean | undefined;
}

/** One open, typographic chat row. Cards appear only when the message carries substance. */
export function MessageRow({
  message,
  continued = false,
  handlers,
  actions,
  fallbackMission,
  hideActions = false,
}: MessageRowProps) {
  const gt = useGT();
  if (message.kind === "system-divider") return <SystemLine text={message.body} />;

  const exitCode = message.verifier?.exitCode;
  const replyCount = message.replyCount;
  const openProfile = () => handlers.onOpenProfile(message.senderId);
  return (
    <article
      data-message-id={message.id}
      className={cn(
        "group/row relative flex gap-2.5 px-4 hover:bg-muted/40 sm:px-5",
        continued ? "py-0.5" : "pt-2.5 pb-1",
      )}
    >
      <div className="flex w-7 shrink-0 justify-center">
        {continued ? (
          <time
            dateTime={message.ts}
            className="invisible pt-0.5 font-mono text-3xs text-muted-foreground/70 group-hover/row:visible"
          >
            {message.timeLabel}
          </time>
        ) : (
          <MemberAvatar
            initials={message.senderInitials}
            tier={message.senderTier}
            isSelf={message.isSelf}
            label={gt`Open profile of ${{ name: message.senderName }}`}
            onClick={message.isSelf ? undefined : openProfile}
            className="mt-0.5"
          />
        )}
      </div>
      <div className="min-w-0 flex-1">
        {continued ? null : (
          <header className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 leading-5">
            <button
              type="button"
              onClick={message.isSelf ? undefined : openProfile}
              className="truncate text-sm font-semibold text-foreground outline-none hover:underline focus-visible:underline"
            >
              {message.senderName}
            </button>
            <span className="truncate text-xs text-muted-foreground">
              {message.isContractor
                ? /blind/iu.test(message.senderRoleLabel)
                  ? message.senderRoleLabel
                  : gt`${{ role: message.senderRoleLabel }} · Blind`
                : [message.senderRoleLabel, message.hostLabel]
                    .filter((part) => part.length > 0)
                    .join(" · ")}
            </span>
            {exitCode === undefined ? null : <ExitBadge code={exitCode} />}
            <time
              dateTime={message.ts}
              className="ml-auto shrink-0 font-mono text-2xs text-muted-foreground/80"
            >
              {message.timeLabel}
            </time>
          </header>
        )}
        {message.body.length > 0 ? (
          <div
            className={cn(
              "text-sm leading-relaxed break-words whitespace-pre-wrap text-foreground/90",
              message.kind === "thread-error" && "text-destructive",
            )}
          >
            <MessageBody text={message.body} onMention={handlers.onMention} />
          </div>
        ) : null}
        <MessageCards
          message={message}
          actions={actions}
          fallbackMission={fallbackMission}
          onAssignFix={handlers.onAssignFix}
        />
        {message.routeNote ? (
          <p className="mt-0.5 truncate text-xs text-muted-foreground">↳ {message.routeNote}</p>
        ) : null}
        {replyCount > 0 && !hideActions ? (
          <button
            type="button"
            onClick={() => handlers.onOpenThread(message.id)}
            className="mt-1 inline-flex items-center gap-0.5 rounded-sm text-xs font-medium text-primary outline-none hover:underline focus-visible:underline"
          >
            {gt`${plural({ count: replyCount }, { one: part`${{ count: replyCount }} reply`, other: part`${{ count: replyCount }} replies` })}`}
            <ChevronRightIcon className="size-3" />
          </button>
        ) : null}
      </div>
      {hideActions ? null : (
        <div className="absolute -top-3 right-4 hidden items-center gap-0.5 rounded-md border border-border bg-popover p-0.5 shadow-xs group-focus-within/row:flex group-hover/row:flex pointer-coarse:hidden">
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label={gt`Reply in thread`}
            onClick={() => handlers.onOpenThread(message.id)}
          >
            <CornerUpLeftIcon />
          </Button>
          {message.isSelf ? null : (
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Open profile of ${{ name: message.senderName }}`}
              onClick={openProfile}
            >
              <UserRoundIcon />
            </Button>
          )}
        </div>
      )}
    </article>
  );
}
