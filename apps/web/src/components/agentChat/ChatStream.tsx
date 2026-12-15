import { part, plural, useGT } from "gt-react";
import { ChevronRightIcon, MessagesSquareIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { keyedStrings } from "./InlineCards";
import { type MessageHandlers, MessageRow } from "./MessageRow";
import type { AgentChatActions, AgentChatMessage, AgentChatRoomContext } from "./types";

const CONTINUE_WINDOW_MS = 5 * 60 * 1000;

/** A follow-up from the same sender within five minutes drops its avatar and name. */
function continuesPrevious(previous: AgentChatMessage | undefined, message: AgentChatMessage) {
  if (!previous) return false;
  if (previous.kind === "system-divider" || message.kind === "system-divider") return false;
  if (previous.senderId !== message.senderId || message.verifier || message.audit) return false;
  const gap = Date.parse(message.ts) - Date.parse(previous.ts);
  return Number.isFinite(gap) && gap >= 0 && gap < CONTINUE_WINDOW_MS;
}

function AmbientBar({ context }: { readonly context: AgentChatRoomContext }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const heartbeats = context.foldedHeartbeats.length;
  const handoffs = context.retiredHandoffs.length;
  if (heartbeats === 0 && handoffs === 0) return null;
  const parts = [
    heartbeats > 0
      ? gt`${plural({ heartbeats }, { one: part`${{ heartbeats }} routine check-in folded`, other: part`${{ heartbeats }} routine check-ins folded` })}`
      : null,
    handoffs > 0
      ? gt`${plural({ handoffs }, { one: part`${{ handoffs }} agent retired via HANDOFF.json`, other: part`${{ handoffs }} agents retired via HANDOFF.json` })}`
      : null,
  ].filter((entry): entry is string => entry !== null);
  return (
    <div className="mx-4 mt-3 mb-1 rounded-md border border-dashed border-border/80 text-xs text-muted-foreground sm:mx-5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1.5 rounded-md px-3 py-1.5 text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronRightIcon
          className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")}
        />
        <span className="min-w-0 truncate">{parts.join(" · ")}</span>
      </button>
      {open ? (
        <ul className="space-y-1 border-t border-dashed border-border/80 px-3 py-2">
          {context.foldedHeartbeats.map((beat) => (
            <li key={beat.id} className="flex min-w-0 gap-2">
              <span className="shrink-0 font-mono text-2xs text-muted-foreground/80">
                {beat.timeLabel}
              </span>
              <span className="shrink-0 font-medium text-foreground/80">{beat.senderName}</span>
              <span className="min-w-0 truncate">{beat.body}</span>
            </li>
          ))}
          {keyedStrings(context.retiredHandoffs.map((handoff) => handoff.handoffPath)).map(
            (entry, position) => {
              const handoff = context.retiredHandoffs[position];
              if (!handoff) return null;
              return (
                <li key={entry.key} className="flex min-w-0 gap-2">
                  <span className="shrink-0 font-medium text-foreground/80">
                    {handoff.retiredAgent}
                  </span>
                  <span className="min-w-0 truncate font-mono text-2xs">
                    {handoff.handoffPath}
                    {handoff.nextOwner ? ` → ${handoff.nextOwner}` : ""}
                  </span>
                </li>
              );
            },
          )}
        </ul>
      ) : null}
    </div>
  );
}

export interface ChatStreamProps {
  readonly roomLabel: string;
  readonly messages: ReadonlyArray<AgentChatMessage>;
  readonly context: AgentChatRoomContext;
  readonly showAmbient: boolean;
  readonly filtered: boolean;
  readonly handlers: MessageHandlers;
  readonly actions: AgentChatActions;
  readonly fallbackMission: string;
}

/**
 * The room's conversation. A long room scrolls from the bottom so new messages stay in view; a
 * short one reads top-down under the header instead of hugging the composer.
 */
export function ChatStream({
  roomLabel,
  messages,
  context,
  showAmbient,
  filtered,
  handlers,
  actions,
  fallbackMission,
}: ChatStreamProps) {
  const gt = useGT();
  const ordered = messages.toSorted((left, right) => left.ts.localeCompare(right.ts));
  if (ordered.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {showAmbient ? <AmbientBar context={context} /> : null}
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <MessagesSquareIcon className="size-6 text-muted-foreground/60" />
          <p className="text-sm font-medium text-foreground">
            {filtered
              ? gt`Nothing matches this filter`
              : gt`No messages in #${{ room: roomLabel }} yet`}
          </p>
          <p className="max-w-xs text-xs text-muted-foreground">
            {filtered
              ? gt`Clear the search or pick All to see every message.`
              : gt`Agent turns, board posts, and approvals show up here as they happen.`}
          </p>
        </div>
      </div>
    );
  }
  return (
    <div
      role="log"
      aria-label={gt`Messages in #${{ room: roomLabel }}`}
      className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto overscroll-contain scrollbar-gutter-stable"
    >
      <div data-testid="agent-chat-stream-body" className="mb-auto flex flex-col pb-3">
        {showAmbient ? <AmbientBar context={context} /> : null}
        {ordered.map((message, position) => (
          <MessageRow
            key={message.id}
            message={message}
            continued={continuesPrevious(ordered[position - 1], message)}
            handlers={handlers}
            actions={actions}
            fallbackMission={fallbackMission}
          />
        ))}
      </div>
    </div>
  );
}
