import type { AgentOrgTier } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { AgentsMap, useOpenAgentThread } from "../AgentsMap";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import type { AgentChatSlotContext } from "./AgentChatPage";
import type { GT } from "./InlineCards";
import { MemberAvatar, StatusDot, statusLabel } from "./MessageRow";
import type { AgentChatMember, AgentMemberStatus } from "./types";

type OrgGroup = "orchestrators" | "leads" | "helpers" | "contractors" | "solo";

const GROUPS: ReadonlyArray<OrgGroup> = [
  "orchestrators",
  "leads",
  "helpers",
  "contractors",
  "solo",
];

const GROUP_OF_TIER: Record<AgentOrgTier, OrgGroup> = {
  "chief-orch": "orchestrators",
  "sub-orch": "orchestrators",
  "senior-lead": "leads",
  helper: "helpers",
  reader: "helpers",
  contractor: "contractors",
  solo: "solo",
};

const STATUS_ORDER: Record<AgentMemberStatus, number> = {
  running: 0,
  waiting: 1,
  failed: 2,
  done: 3,
  retired: 4,
};

function groupLabel(gt: GT, group: OrgGroup): string {
  switch (group) {
    case "orchestrators":
      return gt({ context: "org chart tier: agents that plan and dispatch work" })`Orchestrators`;
    case "leads":
      return gt({
        context: "org chart tier: agents that own one mission end to end",
      })`Senior leads`;
    case "helpers":
      return gt({
        context: "org chart tier: builders and read-only fact finders",
      })`Helpers & readers`;
    case "contractors":
      return gt({
        context: "org chart tier: outside agents that audit work without seeing how it was built",
      })`External blind contractors`;
    case "solo":
      return gt({ context: "org chart tier: single agent threads working alone" })`Solo threads`;
  }
}

function groupOf(member: AgentChatMember): OrgGroup {
  return member.isContractor ? "contractors" : GROUP_OF_TIER[member.tier];
}

/** Project and swarm rooms show their own members; the cross-room views show everyone. */
function orgMembers(context: AgentChatSlotContext): ReadonlyArray<AgentChatMember> {
  const { room, snapshot } = context;
  const scoped =
    (room.kind === "project" || room.kind === "swarm") && room.memberIds.length > 0
      ? room.memberIds.flatMap((id) => snapshot.members.get(id) ?? [])
      : Array.from(snapshot.members.values());
  return scoped.toSorted(
    (left, right) =>
      Number(right.needsAttention) - Number(left.needsAttention) ||
      STATUS_ORDER[left.status] - STATUS_ORDER[right.status],
  );
}

function OrgCard({
  member,
  onOpen,
}: {
  readonly member: AgentChatMember;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  return (
    <li>
      <button
        type="button"
        data-testid="org-card"
        aria-label={gt`${{ name: member.name }}, ${{ role: member.roleLabel }}, ${{ status: statusLabel(gt, member.status) }}`}
        onClick={onOpen}
        className={cn(
          "flex w-full min-w-0 items-start gap-2.5 rounded-lg border bg-card px-3 py-2.5 text-left text-card-foreground outline-none hover:border-foreground/35 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          member.isContractor ? "border-dashed border-success/60" : "border-border",
          member.needsAttention && "border-warning/70",
        )}
      >
        <MemberAvatar initials={member.initials} tier={member.tier} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate text-sm font-semibold">{member.name}</span>
            {member.needsAttention ? (
              <span className="shrink-0 rounded bg-warning/16 px-1 text-2xs font-medium text-warning-foreground">
                {gt({ context: "badge: this agent waits on the user" })`Needs you`}
              </span>
            ) : null}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <StatusDot status={member.status} />
            <span className="shrink-0">{statusLabel(gt, member.status)}</span>
            <span aria-hidden>·</span>
            <span className="min-w-0 truncate">{member.roleLabel}</span>
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
            {member.model ? (
              <span className="max-w-32 shrink-0 truncate rounded bg-secondary px-1.5 font-medium text-secondary-foreground">
                {member.model}
              </span>
            ) : null}
            <span className="min-w-0 truncate font-mono">{member.hostLabel}</span>
          </span>
          {member.currentGoal ? (
            <span className="line-clamp-2 text-xs text-foreground/80">{member.currentGoal}</span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

function OrgTiers({ context }: { readonly context: AgentChatSlotContext }) {
  const gt = useGT();
  const members = orgMembers(context);
  if (members.length === 0) {
    return (
      <p className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        {gt`No agents in this room yet.`}
      </p>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
      {GROUPS.map((group) => {
        const inGroup = members.filter((member) => groupOf(member) === group);
        if (inGroup.length === 0) return null;
        const label = groupLabel(gt, group);
        return (
          <section key={group} aria-label={label} data-org-group={group} className="mb-4">
            <h2 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
              {label}
              <span className="font-normal tabular-nums">{inGroup.length}</span>
            </h2>
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {inGroup.map((member) => (
                <OrgCard
                  key={member.id}
                  member={member}
                  onOpen={() => context.openProfile(member.id)}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/** Who answers to whom: tier cards, or the live pan-and-zoom map; both open the profile drawer. */
export function AgentOrgTab({ context }: { readonly context: AgentChatSlotContext }) {
  const gt = useGT();
  const [view, setView] = useState<"tiers" | "map">("tiers");
  const openThread = useOpenAgentThread();
  const members = Array.from(context.snapshot.members.values());
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-border/60 px-3 py-1.5">
        <ToggleGroup
          aria-label={gt`Show the org as`}
          value={[view]}
          onValueChange={(next) => {
            if (next[0] === "tiers" || next[0] === "map") setView(next[0]);
          }}
        >
          <Toggle value="tiers">{gt({ context: "view agents grouped by rank" })`Tiers`}</Toggle>
          <Toggle value="map">
            {gt({ context: "view agents as a diagram of who started whom" })`Map`}
          </Toggle>
        </ToggleGroup>
      </div>
      {view === "tiers" ? (
        <OrgTiers context={context} />
      ) : (
        <AgentsMap
          embedded
          onSelectAgent={(ref) => {
            const member = members.find(
              (entry) =>
                entry.environmentId === ref.environmentId && entry.threadId === ref.threadId,
            );
            if (member) context.openProfile(member.id);
            else openThread(ref);
          }}
        />
      )}
    </div>
  );
}
