import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SwarmPhase, SwarmScaleMode } from "@t3tools/contracts/agentChat";
import { part, plural, useGT } from "gt-react";
import { BellIcon, ChevronDownIcon, LockIcon, OctagonAlertIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { ActionButton, type GT } from "./InlineCards";
import type { AgentChatActions, AgentChatMember, AgentChatRoomContext } from "./types";
import { useBoardPostTarget } from "./useBoardPostTarget";

const PHASES: ReadonlyArray<Exclude<SwarmPhase, "idle">> = [
  "explore",
  "build",
  "integrate",
  "audit",
];

function phaseLabel(gt: GT, phase: SwarmPhase): string {
  switch (phase) {
    case "explore":
      return gt({ context: "swarm phase: reading and scoping" })`Explore`;
    case "build":
      return gt({ context: "swarm phase: writing code in parallel" })`Build`;
    case "integrate":
      return gt({ context: "swarm phase: merging parallel work" })`Integrate`;
    case "audit":
      return gt({ context: "swarm phase: independent review" })`Audit`;
    case "idle":
      return gt({ context: "swarm phase: nothing running" })`Idle`;
  }
}

function scaleLabel(gt: GT, scale: SwarmScaleMode): string {
  switch (scale) {
    case "wide":
      return gt({ context: "swarm size: many agents" })`Wide`;
    case "balanced":
      return gt({ context: "swarm size: a medium team" })`Balanced`;
    case "narrow":
      return gt({ context: "swarm size: few agents" })`Narrow`;
    case "surgical":
      return gt({ context: "swarm size: one or two agents on a precise fix" })`Surgical`;
  }
}

function silentLabel(gt: GT, seconds: number) {
  return seconds < 3600
    ? gt`${{ minutes: Math.max(1, Math.round(seconds / 60)) }}m silent`
    : gt`${{ hours: Math.round(seconds / 3600) }}h silent`;
}

const Dot = () => <span className="text-muted-foreground/50">·</span>;

/** Only an agent with a thread can take a steer; a board-only sender has nowhere to receive it. */
function threadMember(member: AgentChatMember | undefined) {
  return member?.environmentId !== undefined && member.threadId !== undefined ? member : undefined;
}

function NudgeButton({
  member,
  actions,
}: {
  readonly member: AgentChatMember | undefined;
  readonly actions: AgentChatActions;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(
    member?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  return (
    <ActionButton
      className="ml-auto"
      disabled={!member || !canOperate}
      onAction={async () => {
        if (!member) return;
        await actions.steerAgent(
          member,
          "Status check: post a 3-line board update with your current step and any blocker.",
          "queue",
        );
      }}
    >
      <BellIcon />
      {gt({ context: "ask a quiet agent to post a status update" })`Nudge`}
    </ActionButton>
  );
}

function ExtendCapButton({
  environmentId,
  mission,
  msg,
  actions,
}: {
  readonly environmentId: EnvironmentId | undefined;
  readonly mission: string;
  readonly msg: string;
  readonly actions: AgentChatActions;
}) {
  const gt = useGT();
  const target = useBoardPostTarget(environmentId);
  return (
    <ActionButton
      className="ml-auto"
      disabled={!target.canPost}
      onAction={() =>
        actions.postBoardAction({
          environmentId: target.environmentId,
          mission,
          kind: "breaker",
          msg,
        })
      }
    >
      {gt`Extend 10m`}
    </ActionButton>
  );
}

export interface ContextStripProps {
  readonly context: AgentChatRoomContext;
  readonly members: ReadonlyMap<string, AgentChatMember>;
  readonly boardConnected: boolean;
  readonly open: boolean;
  readonly mission: string;
  readonly actions: AgentChatActions;
  readonly onToggle: () => void;
  readonly onOpenProfile: (memberId: string) => void;
}

/** One hairline of mission state; Details unfolds phase, locks, silent agents, and caps. */
export function ContextStrip({
  context,
  members,
  boardConnected,
  open,
  mission,
  actions,
  onToggle,
  onOpenProfile,
}: ContextStripProps) {
  const gt = useGT();
  const locks = context.locks.length;
  const silent = context.silentMembers.length;
  const caps = context.capAlerts.length;
  return (
    <div className="shrink-0 border-b border-border/70 bg-background">
      <div className="flex h-[30px] min-w-0 items-center gap-2 px-4 text-xs whitespace-nowrap text-muted-foreground sm:px-5">
        <span className="font-semibold tracking-wide text-foreground/80 uppercase">
          {phaseLabel(gt, context.phase)}
        </span>
        <span className="hidden sm:inline">
          <Dot /> {scaleLabel(gt, context.scaleMode)}
        </span>
        <Dot />
        <span>{gt`${{ active: context.activeCount }} active`}</span>
        {context.hostMemoryLabel ? (
          <span className="hidden font-mono text-2xs md:inline">
            <Dot /> {context.hostMemoryLabel}
          </span>
        ) : null}
        {context.hostVramLabel ? (
          <span className="hidden font-mono text-2xs md:inline">
            <Dot /> {context.hostVramLabel}
          </span>
        ) : null}
        {locks > 0 ? (
          <span className="hidden sm:inline">
            <Dot />{" "}
            {gt`${plural({ locks }, { one: part`${{ locks }} lock`, other: part`${{ locks }} locks` })}`}
          </span>
        ) : null}
        {caps > 0 ? (
          <span className="font-medium text-destructive">
            <Dot />{" "}
            {gt`${plural({ caps }, { one: part`${{ caps }} cap hit`, other: part`${{ caps }} caps hit` })}`}
          </span>
        ) : null}
        {silent > 0 ? (
          <span className="text-warning-foreground">
            <Dot /> {gt`${{ silent }} silent`}
          </span>
        ) : null}
        {boardConnected ? null : (
          <span className="hidden sm:inline">
            <Dot /> {gt({ context: "the shared agent board is not connected" })`Board offline`}
          </span>
        )}
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="ml-auto inline-flex h-6 shrink-0 items-center gap-0.5 rounded px-1 font-medium outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:h-8"
        >
          {gt({ context: "expand mission details" })`Details`}
          <ChevronDownIcon className={cn("size-3 transition-transform", open && "rotate-180")} />
        </button>
      </div>
      {open ? (
        <div className="grid gap-4 border-t border-border/60 px-4 py-3 text-xs sm:grid-cols-2 sm:px-5 lg:grid-cols-4">
          <section>
            <h3 className="mb-1.5 text-2xs text-muted-foreground">{gt`Phase`}</h3>
            <ol className="flex flex-wrap gap-1">
              {PHASES.map((phase) => (
                <li
                  key={phase}
                  aria-current={phase === context.phase ? "step" : undefined}
                  className={cn(
                    "rounded px-1.5 py-0.5",
                    phase === context.phase
                      ? "bg-primary/12 font-medium text-primary"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  {phaseLabel(gt, phase)}
                </li>
              ))}
            </ol>
          </section>
          <section className="min-w-0">
            <h3 className="mb-1.5 text-2xs text-muted-foreground">{gt`File locks`}</h3>
            {locks === 0 ? (
              <p className="text-muted-foreground">{gt`No files locked`}</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {context.locks.map((lock) => (
                  <li key={`${lock.ownerId}:${lock.path}`}>
                    <button
                      type="button"
                      onClick={() => onOpenProfile(lock.ownerId)}
                      className="flex w-full min-w-0 items-center gap-1.5 rounded text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <LockIcon className="size-3 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 truncate font-mono text-2xs">{lock.path}</span>
                      <span className="ml-auto shrink-0 text-muted-foreground">
                        {lock.ownerName}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="min-w-0">
            <h3 className="mb-1.5 text-2xs text-muted-foreground">{gt`Silent agents`}</h3>
            {silent === 0 ? (
              <p className="text-muted-foreground">{gt`Everyone checked in`}</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {context.silentMembers.map((entry) => {
                  const member = threadMember(members.get(entry.memberId));
                  return (
                    <li key={entry.memberId} className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenProfile(entry.memberId)}
                        className="min-w-0 truncate rounded text-left font-medium text-foreground outline-none hover:underline focus-visible:underline"
                      >
                        {entry.name}
                      </button>
                      <span className="shrink-0 text-warning-foreground">
                        {silentLabel(gt, entry.silentSec)}
                      </span>
                      <NudgeButton member={member} actions={actions} />
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
          <section className="min-w-0">
            <h3 className="mb-1.5 text-2xs text-muted-foreground">{gt`Caps`}</h3>
            {caps === 0 ? (
              <p className="text-muted-foreground">{gt`No caps hit`}</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {context.capAlerts.map((alert) => (
                  <li
                    key={`${alert.memberId}:${alert.label}`}
                    className="flex min-w-0 items-center gap-2"
                  >
                    <OctagonAlertIcon className="size-3 shrink-0 text-destructive" />
                    <button
                      type="button"
                      onClick={() => onOpenProfile(alert.memberId)}
                      className="min-w-0 truncate rounded text-left outline-none hover:underline focus-visible:underline"
                    >
                      <span className="font-medium text-foreground">{alert.name}</span>{" "}
                      <span className="text-muted-foreground">{alert.label}</span>
                    </button>
                    <ExtendCapButton
                      environmentId={members.get(alert.memberId)?.environmentId}
                      mission={mission}
                      msg={`Extend ${alert.name} cap by 10m (${alert.label}).`}
                      actions={actions}
                    />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      ) : null}
    </div>
  );
}
