import { useGT } from "gt-react";
import { CheckIcon, HashIcon, ListFilterIcon, MenuIcon, SearchIcon, XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useAgentChatActions, useAgentChatSnapshot } from "~/state/agentChat";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { filterRoomMessages, roomMission } from "./agentChat.logic";
import { AgentProfileDrawer } from "./AgentProfileDrawer";
import { ChannelSidebar } from "./ChannelSidebar";
import { ChatStream } from "./ChatStream";
import { ContextStrip } from "./ContextStrip";
import type { GT } from "./InlineCards";
import { MentionComposer } from "./MentionComposer";
import { MemberAvatar, type MessageHandlers } from "./MessageRow";
import { ThreadDrawer } from "./ThreadDrawer";
import type {
  AgentChatMember,
  AgentChatMessage,
  AgentChatRoom,
  AgentChatSignalFilter,
  AgentChatSnapshot,
  AgentChatTab,
} from "./types";

const FILTERS: ReadonlyArray<AgentChatSignalFilter> = [
  "all",
  "needs-you",
  "verifiers",
  "audits",
  "pointers",
  "media",
];
const AVATAR_STACK = 4;
const DM_PREFIX = "dm:";

/** What the Visuals and Org tabs receive, so they open the same profile drawer as the chat. */
export interface AgentChatSlotContext {
  readonly snapshot: AgentChatSnapshot;
  readonly room: AgentChatRoom;
  readonly messages: ReadonlyArray<AgentChatMessage>;
  readonly openProfile: (memberId: string) => void;
}

export interface AgentChatPageProps {
  readonly visuals?: ((context: AgentChatSlotContext) => ReactNode) | undefined;
  readonly org?: ((context: AgentChatSlotContext) => ReactNode) | undefined;
}

type Panel =
  | { readonly kind: "profile"; readonly memberId: string }
  | { readonly kind: "thread"; readonly messageId: string }
  | null;

function filterLabel(gt: GT, filter: AgentChatSignalFilter): string {
  switch (filter) {
    case "all":
      return gt({ context: "message filter: every message" })`All`;
    case "needs-you":
      return gt({ context: "message filter: only what waits on the user" })`Needs you`;
    case "verifiers":
      return gt({ context: "message filter: pass/fail check results" })`Verifiers`;
    case "audits":
      return gt({ context: "message filter: independent review verdicts" })`Audits`;
    case "pointers":
      return gt({ context: "message filter: short digests that point at files" })`Pointers`;
    case "media":
      return gt({ context: "message filter: screenshots, diffs, and artifacts" })`Media`;
  }
}

function dmRoom(id: string, member: AgentChatMember): AgentChatRoom {
  return {
    id,
    kind: "dm",
    label: member.name,
    subtitle: `${member.roleLabel} · ${member.hostLabel}`,
    memberKey: member.key,
    unreadCount: 0,
    urgentCount: 0,
    activeCount: member.status === "running" ? 1 : 0,
    memberIds: [member.id],
  };
}

function fallbackRoom(gt: GT): AgentChatRoom {
  return {
    id: "live",
    kind: "live",
    label: "live",
    subtitle: gt`Every agent on every connected machine`,
    unreadCount: 0,
    urgentCount: 0,
    activeCount: 0,
    memberIds: [],
  };
}

function resolveRoom(
  gt: GT,
  snapshot: AgentChatSnapshot,
  selectedId: string | null,
): AgentChatRoom {
  const listed = selectedId ? snapshot.rooms.find((room) => room.id === selectedId) : undefined;
  if (listed) return listed;
  if (selectedId?.startsWith(DM_PREFIX)) {
    const member = snapshot.members.get(selectedId.slice(DM_PREFIX.length));
    if (member) return dmRoom(selectedId, member);
  }
  return snapshot.rooms[0] ?? fallbackRoom(gt);
}

function findMember(members: ReadonlyArray<AgentChatMember>, handle: string) {
  const needle = handle.toLowerCase();
  return members.find(
    (member) =>
      member.key.toLowerCase() === needle ||
      member.id.toLowerCase() === needle ||
      member.name.toLowerCase().replace(/\s+/gu, "-") === needle,
  );
}

function TabPlaceholder({
  testId,
  children,
}: {
  readonly testId: string;
  readonly children: ReactNode;
}) {
  return (
    <div
      data-testid={testId}
      className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

/** `/agents`: one group chat across every project, thread, and machine. */
export function AgentChatPage({ visuals, org }: AgentChatPageProps) {
  const gt = useGT();
  const snapshot = useAgentChatSnapshot();
  const actions = useAgentChatActions();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [tab, setTab] = useState<AgentChatTab>("chat");
  const [filter, setFilter] = useState<AgentChatSignalFilter>("all");
  const [filterOpen, setFilterOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [draft, setDraft] = useState({ text: "", nonce: 0 });

  const room = resolveRoom(gt, snapshot, selectedRoomId);
  const memberList = Array.from(snapshot.members.values());
  const roomMessages = filterRoomMessages(snapshot.messages, room.id, filter, search);
  const topLevel = roomMessages.filter(
    (message) => !message.replyTo && !message.isRoutineHeartbeat,
  );
  const fallbackMission = roomMission(room, room.id);
  const roomMembers = room.memberIds.flatMap((id) => snapshot.members.get(id) ?? []);
  const targetMember =
    room.kind === "dm" ? (snapshot.members.get(room.id.slice(DM_PREFIX.length)) ?? null) : null;
  const hostLabel =
    environments.find((environment) => environment.environmentId === primaryEnvironmentId)?.label ??
    snapshot.connectedHosts[0] ??
    gt({ context: "this computer" })`This machine`;

  const profileMember =
    panel?.kind === "profile" ? snapshot.members.get(panel.memberId) : undefined;
  const threadParent =
    panel?.kind === "thread"
      ? snapshot.messages.find((message) => message.id === panel.messageId)
      : undefined;
  const threadReplies = threadParent
    ? snapshot.messages.filter((message) => message.replyTo === threadParent.id)
    : [];

  const selectRoom = (roomId: string) => {
    setSelectedRoomId(roomId);
    setDraft((current) => ({ text: "", nonce: current.nonce }));
    setSidebarOpen(false);
    setTab("chat");
  };
  const openProfile = (memberId: string) => {
    if (snapshot.members.has(memberId)) setPanel({ kind: "profile", memberId });
  };
  const openDm = (member: AgentChatMember) => {
    selectRoom(`${DM_PREFIX}${member.id}`);
    setPanel({ kind: "profile", memberId: member.id });
  };
  const handlers: MessageHandlers = {
    onOpenProfile: openProfile,
    onMention: (handle) => {
      const member = findMember(memberList, handle);
      if (member) openProfile(member.id);
    },
    onOpenThread: (messageId) => setPanel({ kind: "thread", messageId }),
    onAssignFix: (text) => {
      setTab("chat");
      setDraft((current) => ({ text, nonce: current.nonce + 1 }));
    },
  };
  const slotContext: AgentChatSlotContext = {
    snapshot,
    room,
    messages: roomMessages,
    openProfile,
  };
  const filtered = filter !== "all" || search.trim().length > 0;
  const roomTitle = room.kind === "dm" ? room.label : `#${room.label}`;

  return (
    <SidebarInset
      {...workspaceAreaProps("agents", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="gap-2 border-b border-border">
          <Button
            variant="ghost-muted"
            size="icon-sm"
            className="min-[900px]:hidden"
            aria-label={gt`Open rooms`}
            aria-expanded={sidebarOpen}
            onClick={() => setSidebarOpen(true)}
          >
            <MenuIcon />
          </Button>
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            <h1 className="flex min-w-0 items-center gap-1 text-sm font-semibold text-foreground">
              {room.kind === "dm" ? null : (
                <HashIcon className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{room.label}</span>
            </h1>
            <span className="hidden min-w-0 truncate text-xs text-muted-foreground sm:inline">
              {room.subtitle}
            </span>
          </div>
          {roomMembers.length > 0 ? (
            <Popover>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt`Members of ${{ room: roomTitle }}`}
                    className="hidden shrink-0 items-center rounded-md py-1 pr-1.5 pl-1 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:flex"
                  />
                }
              >
                <span className="flex -space-x-1.5">
                  {roomMembers.slice(0, AVATAR_STACK).map((member) => (
                    <MemberAvatar
                      key={member.id}
                      initials={member.initials}
                      tier={member.tier}
                      size="sm"
                      className="ring-2 ring-background"
                    />
                  ))}
                </span>
                <span className="ml-1.5 text-xs text-muted-foreground tabular-nums">
                  {room.activeCount > 0 ? room.activeCount : roomMembers.length}
                </span>
              </PopoverTrigger>
              <PopoverPopup align="end" padding="none" className="w-72">
                <ul className="max-h-80 overflow-hidden p-1">
                  {roomMembers.map((member) => (
                    <li key={member.id}>
                      <button
                        type="button"
                        onClick={() => openProfile(member.id)}
                        className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:bg-accent"
                      >
                        <MemberAvatar initials={member.initials} tier={member.tier} size="sm" />
                        <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                          {member.name}
                        </span>
                        <span className="shrink-0 text-2xs text-muted-foreground">
                          {member.roleLabel} · {member.hostLabel}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </PopoverPopup>
            </Popover>
          ) : null}
          {searchOpen || search.length > 0 ? (
            <div className="relative flex shrink-0 items-center">
              <SearchIcon className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
              <input
                type="search"
                autoFocus
                value={search}
                aria-label={gt`Search messages`}
                placeholder={gt`Search messages`}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setSearch("");
                    setSearchOpen(false);
                  }
                }}
                onBlur={() => {
                  if (search.length === 0) setSearchOpen(false);
                }}
                className="h-7 w-32 rounded-md border border-input bg-background pr-6 pl-7 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring sm:w-52"
              />
              {search.length > 0 ? (
                <button
                  type="button"
                  aria-label={gt`Clear search`}
                  onClick={() => {
                    setSearch("");
                    setSearchOpen(false);
                  }}
                  className="absolute right-1 rounded p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <XIcon className="size-3" />
                </button>
              ) : null}
            </div>
          ) : (
            <Button
              variant="ghost-muted"
              size="icon-sm"
              aria-label={gt`Search messages`}
              onClick={() => setSearchOpen(true)}
            >
              <SearchIcon />
            </Button>
          )}
          <Popover open={filterOpen} onOpenChange={setFilterOpen}>
            <PopoverTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="icon-sm"
                  className="relative"
                  aria-label={gt`Filter: ${{ filter: filterLabel(gt, filter) }}`}
                />
              }
            >
              <ListFilterIcon />
              {filter === "all" ? null : (
                <span
                  aria-hidden
                  className="absolute top-1 right-1 size-1.5 rounded-full bg-primary"
                />
              )}
            </PopoverTrigger>
            <PopoverPopup align="end" padding="none" className="w-48">
              <div role="menu" aria-label={gt`Show messages`} className="p-1">
                {FILTERS.map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="menuitemradio"
                    aria-checked={option === filter}
                    onClick={() => {
                      setFilter(option);
                      setFilterOpen(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent"
                  >
                    <CheckIcon
                      className={cn(
                        "size-3.5 shrink-0",
                        option === filter ? "text-primary" : "invisible",
                      )}
                    />
                    <span className="flex-1">{filterLabel(gt, option)}</span>
                    {option === "needs-you" && snapshot.needsYouCount > 0 ? (
                      <span className="rounded-full bg-primary px-1.5 text-2xs font-semibold text-primary-foreground tabular-nums">
                        {snapshot.needsYouCount}
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>
            </PopoverPopup>
          </Popover>
          <ToggleGroup
            aria-label={gt`Agent view`}
            value={[tab]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "chat" || value === "visuals" || value === "org") setTab(value);
            }}
          >
            <Toggle value="chat">{gt({ context: "tab: the group chat" })`Chat`}</Toggle>
            <Toggle value="visuals">
              {gt({ context: "tab: screenshots and diffs agents posted" })`Visuals`}
            </Toggle>
            <Toggle value="org">{gt({ context: "tab: who reports to whom" })`Org`}</Toggle>
          </ToggleGroup>
        </WorkspacePageHeader>

        <div className="relative flex min-h-0 flex-1">
          <ChannelSidebar
            rooms={snapshot.rooms}
            members={memberList}
            activeRoomId={room.id}
            open={sidebarOpen}
            hostLabel={hostLabel}
            hostCount={snapshot.hostCount}
            boardConnected={snapshot.boardConnected}
            onSelectRoom={selectRoom}
            onSelectMember={openDm}
            onClose={() => setSidebarOpen(false)}
          />
          <main className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={roomTitle}>
            {tab === "chat" ? (
              <>
                <ContextStrip
                  context={snapshot.context}
                  members={snapshot.members}
                  boardConnected={snapshot.boardConnected}
                  open={contextOpen}
                  mission={fallbackMission}
                  actions={actions}
                  onToggle={() => setContextOpen((value) => !value)}
                  onOpenProfile={openProfile}
                />
                <ChatStream
                  key={room.id}
                  roomLabel={room.label}
                  messages={topLevel}
                  context={snapshot.context}
                  showAmbient={!filtered}
                  filtered={filtered}
                  handlers={handlers}
                  actions={actions}
                  fallbackMission={fallbackMission}
                />
                <MentionComposer
                  key={`${room.id}:${draft.nonce}`}
                  roomId={room.id}
                  roomLabel={room.label}
                  members={memberList}
                  actions={actions}
                  targetMember={targetMember}
                  initialText={draft.text}
                />
              </>
            ) : tab === "visuals" ? (
              visuals ? (
                <div data-testid="agent-chat-visuals-slot" className="flex min-h-0 flex-1 flex-col">
                  {visuals(slotContext)}
                </div>
              ) : (
                <TabPlaceholder testId="agent-chat-visuals-slot">
                  {gt`Screenshots, diffs, and artifacts agents post show up here.`}
                </TabPlaceholder>
              )
            ) : org ? (
              <div data-testid="agent-chat-org-slot" className="flex min-h-0 flex-1 flex-col">
                {org(slotContext)}
              </div>
            ) : (
              <TabPlaceholder testId="agent-chat-org-slot">
                {gt`The org chart of every agent shows up here.`}
              </TabPlaceholder>
            )}
          </main>
          {profileMember ? (
            <AgentProfileDrawer
              key={profileMember.id}
              member={profileMember}
              actions={actions}
              onClose={() => setPanel(null)}
              onOpenDm={openDm}
            />
          ) : threadParent ? (
            <ThreadDrawer
              key={threadParent.id}
              parent={threadParent}
              replies={threadReplies}
              handlers={handlers}
              actions={actions}
              fallbackMission={fallbackMission}
              onClose={() => setPanel(null)}
            />
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}
