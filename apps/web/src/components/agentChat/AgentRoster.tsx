import { useGT } from "gt-react";
import { SearchIcon, UsersIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import type { AgentThreadRef } from "../AgentsMap";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { SharedTooltipProvider, SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { GT } from "./InlineCards";
import type { AgentChatMember } from "./types";

/** Rows drawn at once; actionable workers sort first, so the cut only hides quiet ones. */
const PAGE = 60;
/** Below this a glance beats a search box. */
const SEARCH_FROM = 7;

type Standing = "needs-you" | "failed" | "running" | "interrupted" | "idle";
const STANDINGS: ReadonlyArray<Standing> = [
  "needs-you",
  "failed",
  "running",
  "interrupted",
  "idle",
];
const RANK: Record<Standing, number> = {
  "needs-you": 0,
  failed: 1,
  running: 2,
  interrupted: 3,
  idle: 4,
};

function standingOf(member: AgentChatMember): Standing {
  if (member.status === "waiting" || member.pendingApprovalId || member.pendingUserInputId) {
    return "needs-you";
  }
  if (member.status === "failed" || member.latestError) return "failed";
  if (member.needsAttention) return "needs-you";
  if (member.status === "running") return "running";
  if (member.status === "interrupted") return "interrupted";
  return "idle";
}

function standingText(gt: GT, standing: Standing): string {
  switch (standing) {
    case "needs-you":
      return gt({ context: "badge: this agent waits on the user" })`Needs you`;
    case "failed":
      return gt`Failed`;
    case "running":
      return gt`Running`;
    case "interrupted":
      return gt`Interrupted`;
    case "idle":
      return gt({ context: "an agent with nothing to do right now" })`Idle`;
  }
}

const linkOf = (member: AgentChatMember): AgentThreadRef | null =>
  member.environmentId && member.threadId
    ? { environmentId: member.environmentId, threadId: member.threadId }
    : null;

function matches(member: AgentChatMember, status: string, query: string): boolean {
  if (query.length === 0) return true;
  return [
    member.name,
    member.key,
    member.roleLabel,
    member.hostLabel,
    member.projectSlug,
    member.model,
    member.branch,
    member.currentGoal,
    status,
  ].some((field) => field?.toLowerCase().includes(query));
}

const isTyping = (target: EventTarget) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.matches("input, textarea, select"));

function WorkerRow({
  member,
  standing,
  showStanding = false,
  onOpenProfile,
  onOpenThread,
}: {
  readonly member: AgentChatMember;
  readonly standing: Standing;
  /** Only rows outside a status group say their status. */
  readonly showStanding?: boolean;
  readonly onOpenProfile: (memberId: string) => void;
  readonly onOpenThread: (ref: AgentThreadRef) => void;
}) {
  const gt = useGT();
  const link = linkOf(member);
  const where = [member.projectSlug, member.model].filter(Boolean).join(" · ");
  const note =
    standing === "needs-you"
      ? (member.pendingApprovalSummary ?? member.pendingUserInputQuestion ?? member.currentGoal)
      : standing === "failed"
        ? (member.latestError ?? member.currentGoal)
        : member.currentGoal;
  return (
    <li data-worker={member.id} data-standing={standing}>
      <SharedTooltipTrigger
        disabled={link === null}
        side="right"
        label={gt`Shift+Enter opens the thread`}
        render={
          <button
            type="button"
            data-worker-open=""
            aria-keyshortcuts={link === null ? undefined : "Shift+Enter"}
            onClick={(event) => {
              if (event.shiftKey && link !== null) onOpenThread(link);
              else onOpenProfile(member.id);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || !event.shiftKey || link === null) return;
              event.preventDefault();
              onOpenThread(link);
            }}
            className="flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="min-w-0 truncate text-sm text-foreground">{member.name}</span>
              <span className="min-w-0 shrink truncate text-2xs text-muted-foreground">
                {member.roleLabel}
              </span>
              <span className="ms-auto shrink-0 text-2xs text-muted-foreground">
                {showStanding
                  ? `${standingText(gt, standing)} · ${member.hostLabel}`
                  : member.hostLabel}
              </span>
            </span>
            <span className="flex min-w-0 gap-2 text-2xs text-muted-foreground">
              {where ? <span className="max-w-1/2 shrink-0 truncate">{where}</span> : null}
              {note ? (
                <span
                  className={cn(
                    "min-w-0 truncate",
                    standing === "failed" &&
                      note === member.latestError &&
                      "text-destructive-foreground",
                  )}
                >
                  {note}
                </span>
              ) : null}
            </span>
          </button>
        }
      />
    </li>
  );
}

function Group({
  label,
  count,
  children,
}: {
  readonly label: string;
  readonly count: number;
  readonly children: ReactNode;
}) {
  return (
    <section data-roster-group="" className="pt-2 first:pt-1">
      <h3 className="flex items-baseline gap-1.5 px-2 pb-0.5 text-2xs font-medium text-muted-foreground">
        {label}
        <span className="tabular-nums opacity-70">{count}</span>
      </h3>
      <ul aria-label={label}>{children}</ul>
    </section>
  );
}

/** Every worker as one quiet list grouped by who needs you, what failed, what runs, what rests. */
export function AgentRoster({
  members,
  onOpenProfile,
  onOpenThread,
}: {
  readonly members: ReadonlyArray<AgentChatMember>;
  readonly onOpenProfile: (memberId: string) => void;
  readonly onOpenThread: (ref: AgentThreadRef) => void;
}) {
  const gt = useGT();
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const needle = query.trim().toLowerCase();
  const searchable = members.length >= SEARCH_FROM || query !== "";

  const linked: Array<{ member: AgentChatMember; standing: Standing }> = [];
  const unlinked: AgentChatMember[] = [];
  const totals: Record<Standing, number> = {
    "needs-you": 0,
    failed: 0,
    running: 0,
    interrupted: 0,
    idle: 0,
  };
  for (const member of members) {
    const standing = standingOf(member);
    if (!matches(member, standingText(gt, standing), needle)) continue;
    if (linkOf(member) === null) {
      unlinked.push(member);
      continue;
    }
    totals[standing] += 1;
    linked.push({ member, standing });
  }
  linked.sort(
    (left, right) =>
      RANK[left.standing] - RANK[right.standing] ||
      left.member.name.localeCompare(right.member.name),
  );
  const shown = linked.slice(0, limit);
  const shownUnlinked = unlinked.slice(0, limit);
  const nextCount =
    Math.min(PAGE, linked.length - shown.length) +
    Math.min(PAGE, unlinked.length - shownUnlinked.length);
  const first = shown[0]?.member ?? unlinked[0];

  if (members.length === 0) {
    return (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <UsersIcon />
          </EmptyMedia>
          <EmptyTitle>{gt`No workers yet`}</EmptyTitle>
          <EmptyDescription>
            {gt`Agents show up here once they start on a connected machine.`}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  /** Arrows walk every row; `/` jumps to search. Scoped to the roster so chat and editor keep their keys. */
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "/" && searchable && !isTyping(event.target)) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      event.preventDefault();
      searchRef.current?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-worker-open]"),
    ];
    const at = rows.indexOf(event.target as HTMLButtonElement);
    const next = rows[at + (event.key === "ArrowDown" ? 1 : -1)];
    if (next === undefined) return;
    event.preventDefault();
    next.focus();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      {searchable ? (
        <div className="px-2 pt-2">
          <InputGroup variant="ghost">
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              ref={searchRef}
              size="sm"
              type="text"
              role="searchbox"
              enterKeyHint="search"
              aria-keyshortcuts="/"
              value={query}
              aria-label={gt`Search workers`}
              placeholder={gt`Search workers`}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                setQuery(event.target.value);
                setLimit(PAGE);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter" && first) onOpenProfile(first.id);
                if (event.key === "Escape" && query !== "") {
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery("");
                }
              }}
            />
          </InputGroup>
        </div>
      ) : null}
      <SharedTooltipProvider>
        <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2 sm:px-2">
          {linked.length === 0 && unlinked.length === 0 ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyTitle>{gt`No workers match`}</EmptyTitle>
                <EmptyDescription>{gt`Try a name, branch, machine, project or model.`}</EmptyDescription>
              </EmptyHeader>
              <Button size="xs" variant="ghost-muted" onClick={() => setQuery("")}>
                {gt`Clear search`}
              </Button>
            </Empty>
          ) : null}
          {STANDINGS.map((standing) => {
            const rows = shown.filter((row) => row.standing === standing);
            return rows.length === 0 ? null : (
              <Group key={standing} label={standingText(gt, standing)} count={totals[standing]}>
                {rows.map(({ member }) => (
                  <WorkerRow
                    key={member.id}
                    member={member}
                    standing={standing}
                    onOpenProfile={onOpenProfile}
                    onOpenThread={onOpenThread}
                  />
                ))}
              </Group>
            );
          })}
          {unlinked.length > 0 ? (
            <Group label={gt`Not linked to a thread`} count={unlinked.length}>
              {shownUnlinked.map((member) => (
                <WorkerRow
                  key={member.id}
                  member={member}
                  standing={standingOf(member)}
                  showStanding
                  onOpenProfile={onOpenProfile}
                  onOpenThread={onOpenThread}
                />
              ))}
            </Group>
          ) : null}
          {nextCount > 0 ? (
            <div className="flex justify-center py-1">
              <Button size="xs" variant="ghost-muted" onClick={() => setLimit(limit + PAGE)}>
                {gt`Show ${{ count: nextCount }} more`}
              </Button>
            </div>
          ) : null}
        </div>
      </SharedTooltipProvider>
    </div>
  );
}
