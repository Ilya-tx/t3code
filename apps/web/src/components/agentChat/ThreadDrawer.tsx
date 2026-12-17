import { part, plural, useGT } from "gt-react";
import { Loader2Icon, SendHorizontalIcon, XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Button } from "../ui/button";
import { boardReplyRef } from "./agentChat.logic";
import { reportActionError } from "./InlineCards";
import { type MessageHandlers, MessageRow } from "./MessageRow";
import type { AgentChatActions, AgentChatMessage } from "./types";
import { useBoardPostTarget } from "./useBoardPostTarget";
import { useMessageShortcut } from "./useMessageShortcut";

/** Right slide-over: a column beside the chat on wide screens, a full overlay below 900px. */
export function DrawerShell({
  title,
  closeLabel,
  onClose,
  children,
  footer,
  testId,
}: {
  readonly title: ReactNode;
  readonly closeLabel: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly footer?: ReactNode | undefined;
  readonly testId?: string | undefined;
}) {
  return (
    <aside
      data-testid={testId}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.stopPropagation();
          onClose();
        }
      }}
      className="fixed inset-0 z-40 flex min-h-0 flex-col bg-card min-[900px]:static min-[900px]:z-auto min-[900px]:w-[332px] min-[900px]:shrink-0 min-[900px]:border-l min-[900px]:border-border"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
        <div className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{title}</div>
        <Button variant="ghost-muted" size="icon-sm" aria-label={closeLabel} onClick={onClose}>
          <XIcon />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-stable">
        {children}
      </div>
      {footer ? <div className="shrink-0 border-t border-border">{footer}</div> : null}
    </aside>
  );
}

export interface ThreadDrawerProps {
  readonly parent: AgentChatMessage;
  readonly replies: ReadonlyArray<AgentChatMessage>;
  readonly handlers: MessageHandlers;
  readonly actions: AgentChatActions;
  readonly fallbackMission: string;
  readonly onClose: () => void;
}

/** A message and its replies; a reply posts to the board under the parent. */
export function ThreadDrawer({
  parent,
  replies,
  handlers,
  actions,
  fallbackMission,
  onClose,
}: ThreadDrawerProps) {
  const gt = useGT();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const target = useBoardPostTarget(parent.environmentId);
  const shouldSend = useMessageShortcut();
  const ordered = replies.toSorted((left, right) => left.ts.localeCompare(right.ts));
  const count = ordered.length;

  const send = () => {
    const reply = text.trim();
    if (reply.length === 0 || sending || !target.canPost) return;
    setSending(true);
    actions
      .postBoardAction({
        environmentId: target.environmentId,
        mission: parent.mission ?? fallbackMission,
        kind: "chat",
        msg: reply,
        replyTo: boardReplyRef(parent.id),
      })
      .then(() => setText(""))
      .catch((error: unknown) => reportActionError(gt, error))
      .finally(() => setSending(false));
  };

  return (
    <DrawerShell
      testId="agent-chat-thread-drawer"
      title={gt({ context: "heading of a reply thread panel" })`Thread`}
      closeLabel={gt`Close thread`}
      onClose={onClose}
      footer={
        <form
          className="flex items-end gap-2 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
          <textarea
            value={text}
            rows={1}
            autoFocus
            aria-label={gt`Reply in thread`}
            placeholder={gt`Reply in thread`}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (shouldSend(event)) {
                event.preventDefault();
                send();
              }
            }}
            className="max-h-32 min-h-9 min-w-0 flex-1 resize-none rounded-md border border-input bg-background px-2.5 py-2 text-sm text-foreground outline-none field-sizing-content placeholder:text-muted-foreground focus-visible:border-ring"
          />
          <Button
            type="submit"
            size="icon-sm"
            aria-label={gt`Send reply`}
            disabled={sending || !target.canPost || text.trim().length === 0}
            aria-busy={sending || undefined}
          >
            {sending ? <Loader2Icon className="animate-spin" /> : <SendHorizontalIcon />}
          </Button>
        </form>
      }
    >
      <div className="py-2">
        <MessageRow
          message={parent}
          handlers={handlers}
          actions={actions}
          fallbackMission={fallbackMission}
          hideActions
        />
        <div className="flex items-center gap-3 px-4 py-2 text-2xs text-muted-foreground sm:px-5">
          <span className="shrink-0">
            {count === 0
              ? gt`No replies yet`
              : gt`${plural({ count }, { one: part`${{ count }} reply`, other: part`${{ count }} replies` })}`}
          </span>
          <span className="h-px flex-1 bg-border/70" />
        </div>
        {ordered.map((reply) => (
          <MessageRow
            key={reply.id}
            message={reply}
            handlers={handlers}
            actions={actions}
            fallbackMission={fallbackMission}
            hideActions
          />
        ))}
      </div>
    </DrawerShell>
  );
}
