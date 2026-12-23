import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT } from "gt-react";
import {
  AtSignIcon,
  CheckIcon,
  ChevronDownIcon,
  Loader2Icon,
  SendHorizontalIcon,
} from "lucide-react";
import { type KeyboardEvent, useId, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import { Button } from "../ui/button";
import { useMessageShortcut } from "./useMessageShortcut";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { resolveAgentChatSendRoute, resolveMentionHandles } from "./agentChat.logic";
import { reportActionError } from "./InlineCards";
import { deliveryModeLabel, MemberAvatar, StatusDot, tierLabel } from "./MessageRow";
import type {
  AgentChatActions,
  AgentChatMember,
  AgentMemberStatus,
  ComposerDeliveryMode,
} from "./types";

const MODES: ReadonlyArray<ComposerDeliveryMode> = ["steer", "queue", "interrupt"];
const MAX_SUGGESTIONS = 8;
const MENTION_AT_CARET = /(?:^|\s)@([\w.-]*)$/u;

const STATUS_RANK: Record<AgentMemberStatus, number> = {
  waiting: 0,
  running: 1,
  failed: 2,
  interrupted: 3,
  done: 4,
  retired: 5,
};

interface MentionState {
  readonly start: number;
  readonly query: string;
}

function mentionAt(text: string, caret: number): MentionState | null {
  const match = MENTION_AT_CARET.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[1] ?? "";
  return { start: caret - query.length - 1, query };
}

function suggestionsFor(members: ReadonlyArray<AgentChatMember>, query: string) {
  const needle = query.toLowerCase();
  return members
    .filter((member) => member.status !== "retired")
    .filter(
      (member) =>
        needle.length === 0 ||
        member.key.toLowerCase().includes(needle) ||
        member.name.toLowerCase().includes(needle) ||
        member.roleLabel.toLowerCase().includes(needle) ||
        member.hostLabel.toLowerCase().includes(needle),
    )
    .toSorted(
      (left, right) =>
        Number(right.key.toLowerCase().startsWith(needle)) -
          Number(left.key.toLowerCase().startsWith(needle)) ||
        STATUS_RANK[left.status] - STATUS_RANK[right.status] ||
        left.name.localeCompare(right.name),
    )
    .slice(0, MAX_SUGGESTIONS);
}

export interface MentionComposerProps {
  readonly roomId: string;
  readonly roomLabel: string;
  readonly members: ReadonlyArray<AgentChatMember>;
  readonly actions: AgentChatActions;
  readonly targetMember?: AgentChatMember | null | undefined;
  readonly initialText?: string | undefined;
}

/** Message box for a room: `@` opens agents on every machine; the mode picks how it lands. */
export function MentionComposer({
  roomId,
  roomLabel,
  members,
  actions,
  targetMember,
  initialText = "",
}: MentionComposerProps) {
  const gt = useGT();
  const listId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(initialText);
  const shouldSend = useMessageShortcut();
  const [mode, setMode] = useState<ComposerDeliveryMode>("steer");
  const [modeOpen, setModeOpen] = useState(false);
  const [mention, setMention] = useState<MentionState | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [sending, setSending] = useState(false);
  const [lastRoute, setLastRoute] = useState<string | null>(null);
  const [ambiguous, setAmbiguous] = useState<ReadonlyArray<string>>([]);
  /** Handles picked from the menu, so a later same-named agent cannot redirect them. */
  const [picked, setPicked] = useState<ReadonlyMap<string, string>>(() => new Map());
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const mentions = resolveMentionHandles(text, members, picked);
  // Same route the send takes: thread targets on their own hosts, else a board post on the primary.
  const route = resolveAgentChatSendRoute(
    { roomId, mentionMemberIds: mentions.memberIds, targetMember: targetMember ?? null },
    { rooms: [], members: new Map(members.map((member) => [member.id, member])) },
  );
  const routeEnvironments =
    route.kind === "threads"
      ? [...new Set(route.targets.flatMap((target) => target.environmentId ?? []))]
      : primaryEnvironmentId === null
        ? []
        : [primaryEnvironmentId];
  const operable = useEnvironmentsWithScope(
    routeEnvironments.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const canSend = routeEnvironments.length > 0 && routeEnvironments.every((id) => operable.has(id));

  const suggestions = mention ? suggestionsFor(members, mention.query) : [];
  const popoverOpen = mention !== null && suggestions.length > 0;
  const activeIndex = Math.min(highlight, Math.max(0, suggestions.length - 1));

  const syncMention = (value: string, caret: number) => {
    const next = mentionAt(value, caret);
    setMention(next);
    if (next?.query !== mention?.query) setHighlight(0);
  };

  const applyMention = (member: AgentChatMember) => {
    if (!mention) return;
    const caret = mention.start + mention.query.length + 1;
    const inserted = `@${member.key} `;
    setPicked((previous) => new Map(previous).set(member.key.toLowerCase(), member.id));
    setAmbiguous([]);
    const next = text.slice(0, mention.start) + inserted + text.slice(caret);
    const position = mention.start + inserted.length;
    setText(next);
    setMention(null);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(position, position);
    });
  };

  const insertAt = () => {
    const element = textareaRef.current;
    const caret = element?.selectionStart ?? text.length;
    const before = text.slice(0, caret);
    const prefix = before.length === 0 || /\s$/u.test(before) ? "@" : " @";
    const next = before + prefix + text.slice(caret);
    const position = caret + prefix.length;
    setText(next);
    setMention({ start: position - 1, query: "" });
    setHighlight(0);
    requestAnimationFrame(() => {
      element?.focus();
      element?.setSelectionRange(position, position);
    });
  };

  const send = () => {
    const message = text.trim();
    if (message.length === 0 || sending) return;
    // A shared handle would reach every agent that has it: make the user pick one instead.
    if (mentions.ambiguousHandles.length > 0) {
      setAmbiguous(mentions.ambiguousHandles);
      setLastRoute(null);
      return;
    }
    setAmbiguous([]);
    if (!canSend) return;
    setSending(true);
    actions
      .sendRoomMessage({
        roomId,
        text: message,
        mode,
        mentionMemberIds: mentions.memberIds,
        targetMember: targetMember ?? null,
      })
      .then((result) => {
        setText("");
        setMention(null);
        setPicked(new Map());
        setLastRoute(result.routedTo);
      })
      .catch((error: unknown) => reportActionError(gt, error))
      .finally(() => setSending(false));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (popoverOpen) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setHighlight((activeIndex + step + suggestions.length) % suggestions.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const member = suggestions[activeIndex];
        if (member) {
          event.preventDefault();
          applyMention(member);
          return;
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMention(null);
        return;
      }
    }
    if (shouldSend(event)) {
      event.preventDefault();
      send();
    }
  };

  const placeholder = targetMember
    ? gt`Message ${{ name: targetMember.name }}`
    : gt`Message #${{ room: roomLabel }}, @mention any agent`;
  const activeOptionId = popoverOpen ? `${listId}-${activeIndex}` : undefined;

  return (
    <div className="shrink-0 px-3 pt-1 pb-3 sm:px-5">
      <div className="relative rounded-lg border border-input bg-background shadow-xs/5 transition-colors focus-within:border-ring">
        {popoverOpen ? (
          <div
            id={listId}
            role="listbox"
            aria-label={gt`Agents to mention`}
            className="absolute bottom-full left-0 z-30 mb-1.5 w-80 max-w-full overflow-hidden rounded-lg border border-border bg-popover p-1 shadow-lg"
          >
            {suggestions.map((member, position) => (
              <div
                key={member.id}
                id={`${listId}-${position}`}
                role="option"
                aria-selected={position === activeIndex}
                tabIndex={-1}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setHighlight(position)}
                onClick={() => applyMention(member)}
                className={cn(
                  "flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5",
                  position === activeIndex ? "bg-accent" : "",
                )}
              >
                <MemberAvatar initials={member.initials} tier={member.tier} size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <StatusDot status={member.status} />
                    <span className="truncate text-sm font-medium text-foreground">
                      {member.name}
                    </span>
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      @{member.key}
                    </span>
                  </div>
                </div>
                <span className="shrink-0 rounded bg-muted px-1.5 py-px text-2xs text-muted-foreground">
                  {member.isContractor ? tierLabel(gt, member.tier) : member.roleLabel}
                </span>
                <span className="shrink-0 rounded border border-border/70 px-1.5 py-px font-mono text-3xs text-muted-foreground">
                  {member.hostLabel}
                </span>
              </div>
            ))}
          </div>
        ) : null}
        <textarea
          ref={textareaRef}
          value={text}
          rows={1}
          autoFocus={initialText.length > 0}
          aria-label={placeholder}
          placeholder={placeholder}
          role="combobox"
          aria-expanded={popoverOpen}
          aria-controls={popoverOpen ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          onChange={(event) => {
            setText(event.target.value);
            setLastRoute(null);
            setAmbiguous([]);
            syncMention(event.target.value, event.target.selectionStart);
          }}
          onSelect={(event) =>
            syncMention(event.currentTarget.value, event.currentTarget.selectionStart)
          }
          onBlur={() => setMention(null)}
          onKeyDown={onKeyDown}
          className="block max-h-48 min-h-11 w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-sm leading-relaxed text-foreground outline-none field-sizing-content placeholder:text-muted-foreground"
        />
        <div className="flex items-center gap-1 px-1.5 pb-1.5">
          <Popover open={modeOpen} onOpenChange={setModeOpen}>
            <PopoverTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="xs"
                  aria-label={gt`Delivery: ${{ mode: deliveryModeLabel(gt, mode) }}`}
                />
              }
            >
              {deliveryModeLabel(gt, mode)}
              <ChevronDownIcon />
            </PopoverTrigger>
            <PopoverPopup side="top" align="start" padding="none" className="w-64">
              <div role="menu" aria-label={gt`Delivery mode`} className="p-1">
                {MODES.map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="menuitemradio"
                    aria-checked={option === mode}
                    onClick={() => {
                      setMode(option);
                      setModeOpen(false);
                    }}
                    className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:bg-accent"
                  >
                    <CheckIcon
                      className={cn(
                        "mt-0.5 size-3.5 shrink-0",
                        option === mode ? "text-primary" : "invisible",
                      )}
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-foreground">
                        {deliveryModeLabel(gt, option)}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {option === "steer"
                          ? gt`Lands in the running turn, or starts one.`
                          : option === "queue"
                            ? gt`Waits until the current turn ends.`
                            : gt`Stops the current turn, then sends.`}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </PopoverPopup>
          </Popover>
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label={gt`Mention an agent`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={insertAt}
          >
            <AtSignIcon />
          </Button>
          <span className="ml-auto hidden pr-1 text-2xs text-muted-foreground/80 sm:inline">
            {gt`Enter to send, Shift+Enter for a new line`}
          </span>
          <Button
            size="xs"
            className="ml-auto sm:ml-0"
            disabled={sending || !canSend || text.trim().length === 0}
            aria-busy={sending || undefined}
            onClick={send}
          >
            {sending ? <Loader2Icon className="animate-spin" /> : <SendHorizontalIcon />}
            {gt`Send`}
          </Button>
        </div>
      </div>
      {ambiguous.length > 0 ? (
        <p
          role="alert"
          data-testid="mention-ambiguity-hint"
          className="mt-1 px-1 text-xs text-warning-foreground"
        >
          {gt`${{ handles: ambiguous.map((handle) => `@${handle}`).join(", ") }} matches more than one agent. Pick the exact agent from the @ menu.`}
        </p>
      ) : null}
      {lastRoute ? (
        <p className="mt-1 truncate px-1 text-xs text-muted-foreground" aria-live="polite">
          ↳ {gt`Routed to ${{ target: lastRoute }}`}
        </p>
      ) : null}
    </div>
  );
}
