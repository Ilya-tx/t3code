import { part, plural, useGT } from "gt-react";
import { HashIcon, InboxIcon, RadioIcon, XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { MemberAvatar, StatusDot } from "./MessageRow";
import type { AgentChatMember, AgentChatRoom, AgentMemberStatus } from "./types";

const DIRECT_PREVIEW = 12;

const STATUS_RANK: Record<AgentMemberStatus, number> = {
  waiting: 0,
  running: 1,
  failed: 2,
  interrupted: 3,
  done: 4,
  retired: 5,
};

function GroupLabel({ children }: { readonly children: ReactNode }) {
  return (
    <div className="px-2 pt-4 pb-1 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
      {children}
    </div>
  );
}

function RowButton({
  active,
  onClick,
  children,
  nested = false,
}: {
  readonly active: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
  readonly nested?: boolean | undefined;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      className={cn(
        "flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none transition-colors pointer-coarse:min-h-11",
        "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        nested && "pl-6",
        active
          ? "bg-accent font-medium text-foreground"
          : "text-foreground/80 hover:bg-accent/60 hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

function RoomIcon({ room }: { readonly room: AgentChatRoom }) {
  if (room.kind === "live")
    return <RadioIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  if (room.kind === "needs-you") {
    return <InboxIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (room.isNested || room.parentRoomId) {
    return <span className="w-3.5 shrink-0 text-center text-xs text-muted-foreground">↳</span>;
  }
  return <HashIcon className="size-3.5 shrink-0 text-muted-foreground" />;
}

function RoomCounts({ room }: { readonly room: AgentChatRoom }) {
  if (room.urgentCount > 0) {
    return (
      <span className="ml-auto inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-2xs font-semibold text-primary-foreground tabular-nums">
        {room.urgentCount}
      </span>
    );
  }
  if (room.unreadCount > 0) {
    return (
      <span className="ml-auto shrink-0 text-2xs font-medium text-foreground/70 tabular-nums">
        {room.unreadCount}
      </span>
    );
  }
  if (room.activeCount > 0) {
    return <StatusDot status="running" className="ml-auto" />;
  }
  return null;
}

export interface ChannelSidebarProps {
  readonly rooms: ReadonlyArray<AgentChatRoom>;
  readonly members: ReadonlyArray<AgentChatMember>;
  readonly activeRoomId: string;
  readonly open: boolean;
  readonly hostLabel: string;
  readonly hostCount: number;
  readonly boardConnected: boolean;
  readonly onSelectRoom: (roomId: string) => void;
  readonly onSelectMember: (member: AgentChatMember) => void;
  readonly onClose: () => void;
}

/** Feeds, project rooms, and direct lines to every agent. A drawer below 900px. */
export function ChannelSidebar({
  rooms,
  members,
  activeRoomId,
  open,
  hostLabel,
  hostCount,
  boardConnected,
  onSelectRoom,
  onSelectMember,
  onClose,
}: ChannelSidebarProps) {
  const gt = useGT();
  const [showAllDirect, setShowAllDirect] = useState(false);
  const feeds = rooms.filter((room) => room.kind === "live" || room.kind === "needs-you");
  const projects = rooms.filter((room) => room.kind === "project" || room.kind === "swarm");
  const direct = members
    .filter((member) => member.status !== "retired")
    .toSorted(
      (left, right) =>
        Number(right.needsAttention) - Number(left.needsAttention) ||
        STATUS_RANK[left.status] - STATUS_RANK[right.status] ||
        left.name.localeCompare(right.name),
    );
  const visibleDirect = showAllDirect ? direct : direct.slice(0, DIRECT_PREVIEW);

  return (
    <>
      {open ? (
        <div
          aria-hidden
          onClick={onClose}
          className="fixed inset-0 z-30 bg-black/32 min-[900px]:hidden"
        />
      ) : null}
      <nav
        aria-label={gt`Agent rooms`}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) onClose();
        }}
        className={cn(
          "flex w-[264px] shrink-0 flex-col border-r border-border bg-sidebar",
          "fixed inset-y-0 left-0 z-40 transition-transform duration-200 ease-out motion-reduce:transition-none",
          open ? "translate-x-0 shadow-xl" : "-translate-x-full",
          "min-[900px]:static min-[900px]:z-auto min-[900px]:w-60 min-[900px]:translate-x-0 min-[900px]:shadow-none",
        )}
      >
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3 min-[900px]:hidden">
          <span className="flex-1 text-sm font-semibold text-foreground">{gt`Rooms`}</span>
          <Button
            variant="ghost-muted"
            size="icon-sm"
            aria-label={gt`Close rooms`}
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3 scrollbar-gutter-stable">
          {feeds.length > 0 ? (
            <>
              <GroupLabel>{gt({
                context: "sidebar group: live activity feeds",
              })`Feeds`}</GroupLabel>
              {feeds.map((room) => (
                <RowButton
                  key={room.id}
                  active={room.id === activeRoomId}
                  onClick={() => onSelectRoom(room.id)}
                >
                  <RoomIcon room={room} />
                  <span className="min-w-0 truncate">{room.label}</span>
                  <RoomCounts room={room} />
                </RowButton>
              ))}
            </>
          ) : null}
          {projects.length > 0 ? (
            <>
              <GroupLabel>{gt({
                context: "sidebar group: one room per project",
              })`Projects`}</GroupLabel>
              {projects.map((room) => (
                <RowButton
                  key={room.id}
                  active={room.id === activeRoomId}
                  nested={Boolean(room.isNested || room.parentRoomId)}
                  onClick={() => onSelectRoom(room.id)}
                >
                  <RoomIcon room={room} />
                  <span className="min-w-0 truncate">{room.label}</span>
                  <RoomCounts room={room} />
                </RowButton>
              ))}
            </>
          ) : null}
          {direct.length > 0 ? (
            <>
              <GroupLabel>{gt({
                context: "sidebar group: one-to-one chats with agents",
              })`Direct`}</GroupLabel>
              {visibleDirect.map((member) => (
                <RowButton
                  key={member.id}
                  active={activeRoomId === `dm:${member.id}`}
                  onClick={() => onSelectMember(member)}
                >
                  <StatusDot status={member.status} />
                  <span className="min-w-0 truncate">{member.name}</span>
                  {member.needsAttention ? (
                    <span className="ml-auto size-1.5 shrink-0 rounded-full bg-primary" />
                  ) : member.contextUsedK !== undefined ? (
                    <span className="ml-auto shrink-0 font-mono text-2xs text-muted-foreground">
                      {member.contextUsedK}K
                    </span>
                  ) : null}
                </RowButton>
              ))}
              {direct.length > DIRECT_PREVIEW ? (
                <button
                  type="button"
                  onClick={() => setShowAllDirect((value) => !value)}
                  className="mt-0.5 w-full rounded-md px-2 py-1 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  {showAllDirect ? gt`Show fewer` : gt`Show all ${{ count: direct.length }}`}
                </button>
              ) : null}
            </>
          ) : null}
        </div>
        <footer className="flex h-12 shrink-0 items-center gap-2 border-t border-border px-3">
          <MemberAvatar initials="Y" tier="solo" isSelf size="sm" />
          <div className="min-w-0 flex-1 leading-tight">
            <div className="truncate text-sm font-medium text-foreground">
              {gt({ context: "the person using the app" })`You`}
            </div>
            <div className="truncate font-mono text-2xs text-muted-foreground">{hostLabel}</div>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
            <span
              aria-hidden
              className={cn(
                "size-1.5 rounded-full",
                boardConnected ? "bg-success" : "bg-muted-foreground/45",
              )}
            />
            {boardConnected
              ? gt`${plural({ hostCount }, { one: part`${{ hostCount }} host`, other: part`${{ hostCount }} hosts` })}`
              : gt({ context: "the shared agent board is not connected" })`Board offline`}
          </span>
        </footer>
      </nav>
    </>
  );
}
