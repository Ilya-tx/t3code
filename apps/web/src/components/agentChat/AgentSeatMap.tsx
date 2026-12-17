import { useGT } from "gt-react";
import { CheckIcon, DoorOpenIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useFrontDoorEnvironments, useSetFrontDoor } from "~/state/agentSeats";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentMachines, useEnvironments } from "~/state/environments";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { AgentStatus } from "../agentsMap/agentsMap.logic";
import { type AgentThreadRef, useOpenAgentThread } from "../AgentsMap";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemDetail, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SEAT_MODELS } from "./agentSeatModels";
import { layoutSeats, type SeatBox } from "./agentSeats.layout";
import {
  assignSeats,
  frontDoorOf,
  isFallbackModel,
  type SeatKind,
  seatKey,
  type SeatThread,
} from "./agentSeats.logic";
import type { GT } from "./InlineCards";

/** How many threads the front-door menu offers, latest first. */
const MENU_LIMIT = 30;
const NO_IDS: ReadonlySet<string> = new Set();

const STATUS_DOT: Record<AgentStatus, string> = {
  running: "bg-success",
  waiting: "bg-warning",
  done: "bg-muted-foreground/45",
  failed: "bg-destructive",
};

function statusText(gt: GT, status: AgentStatus): string {
  switch (status) {
    case "running":
      return gt`Running`;
    case "waiting":
      return gt({ context: "badge: this agent waits on the user" })`Needs you`;
    case "done":
      return gt({ context: "an agent with nothing to do right now" })`Idle`;
    case "failed":
      return gt`Failed`;
  }
}

function seatText(gt: GT, kind: SeatBox["kind"]): { readonly name: string; readonly hint: string } {
  switch (kind) {
    case "you":
      return { name: gt({ context: "org map: the person who owns the agents" })`You`, hint: "" };
    case "front-door":
      return {
        name: gt({ context: "org map seat: the one chat the user talks to" })`Front door`,
        hint: gt`The one chat you talk to`,
      };
    case "runner":
      return {
        name: gt({ context: "org map seat: an agent that looks things up" })`Runner`,
        hint: gt`Looks things up in the background`,
      };
    case "gate":
      return {
        name: gt({ context: "org map seat: agents that review other agents' work" })`Gate`,
        hint: gt`Reviews and checks the work`,
      };
    case "orchestrator":
      return {
        name: gt({ context: "org map seat: the agent that leads one job" })`Orchestrator`,
        hint: gt`Leads one job`,
      };
    case "worker":
      return {
        name: gt({ context: "org map seat: an agent that does one piece of a job" })`Worker`,
        hint: gt`Does one piece of the job`,
      };
    case "helper":
      return {
        name: gt({ context: "org map seat: an agent that assists a worker" })`Helper`,
        hint: gt`Assists a worker`,
      };
  }
}

const place = (rect: { x: number; y: number; width: number; height: number }) => ({
  left: rect.x,
  top: rect.y,
  width: rect.width,
  height: rect.height,
});

/** The age ticks with the thread itself, which the map's own list holds still while it streams. */
function SeatAge({ thread }: { readonly thread: SeatThread }) {
  const live = useThreadShell({ environmentId: thread.environmentId, threadId: thread.threadId });
  return <RelativeTime timestamp={live?.updatedAt ?? thread.updatedAt} />;
}

function FilledSeat({
  box,
  kind,
  thread,
  onOpen,
}: {
  readonly box: SeatBox;
  readonly kind: SeatKind;
  readonly thread: SeatThread;
  readonly onOpen: (ref: AgentThreadRef) => void;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const machines = useEnvironmentMachines();
  const seat = seatText(gt, kind).name;
  const caption = box.jobLabel ? `${seat} · ${box.jobLabel}` : seat;
  const status = statusText(gt, thread.status);
  const title = thread.title || gt`Untitled thread`;
  const model = [thread.model, thread.effort].filter(Boolean).join(" · ");
  const machine =
    environments.find((entry) => entry.environmentId === thread.environmentId)?.label ??
    gt`Not connected`;
  const expected = SEAT_MODELS[kind];
  const fallback = isFallbackModel(thread.modelSlug, expected);
  return (
    <SharedTooltipTrigger
      label={
        <>
          <span className="block">{title}</span>
          {fallback && expected !== null ? (
            <span className="block text-muted-foreground">
              {gt`Meant to run on ${{ model: `${expected.model} · ${expected.effort}` }}`}
            </span>
          ) : null}
        </>
      }
      render={
        <button
          type="button"
          data-seat={kind}
          data-status={thread.status}
          aria-label={[caption, title, status, model, machine, fallback ? gt`fallback model` : ""]
            .filter(Boolean)
            .join(", ")}
          style={place(box)}
          onClick={() => onOpen(thread)}
          className={cn(
            "absolute flex cursor-pointer flex-col justify-between rounded-lg border bg-card px-3 py-2.5 text-left text-card-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
            kind === "front-door" ? "border-2 border-primary" : "border-border",
          )}
        />
      }
    >
      <span className="flex min-w-0 items-center justify-between gap-2 text-2xs leading-4 text-muted-foreground">
        <span className="min-w-0 truncate font-medium">{caption}</span>
        <span className="flex shrink-0 items-center gap-1.5">
          <span aria-hidden className={cn("size-2 rounded-full", STATUS_DOT[thread.status])} />
          {status}
        </span>
      </span>
      <span className="min-w-0 truncate text-sm leading-5 font-semibold">{title}</span>
      <span className="flex h-4 min-w-0 items-center justify-between gap-2 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate">{model}</span>
        {fallback && expected !== null ? (
          <Badge size="sm" variant="outline">
            {gt({ context: "tag: the agent runs on another model than planned" })`fallback`}
          </Badge>
        ) : null}
      </span>
      <span className="flex min-w-0 items-center justify-between gap-2 text-2xs leading-4 text-muted-foreground">
        <span className="flex min-w-0 items-center gap-1">
          <EnvironmentMachineIcon
            aria-hidden
            kind={machines.get(thread.environmentId) ?? "server"}
            className="size-3 shrink-0"
          />
          <span className="truncate">{machine}</span>
        </span>
        <span className="shrink-0 tabular-nums">
          <SeatAge thread={thread} />
        </span>
      </span>
    </SharedTooltipTrigger>
  );
}

function EmptySeat({ box, threads }: { box: SeatBox; threads: ReadonlyArray<SeatThread> }) {
  const gt = useGT();
  const seat = seatText(gt, box.kind);
  return (
    <div
      data-seat={box.kind}
      data-empty=""
      style={place(box)}
      className={cn(
        "absolute flex flex-col items-center justify-center gap-1 rounded-lg border border-dashed px-3 text-center",
        box.kind === "front-door" ? "border-2 border-primary" : "border-muted-foreground/40",
      )}
    >
      <span className="w-full truncate text-xs font-medium text-foreground">{seat.name}</span>
      <span className="line-clamp-2 text-2xs text-muted-foreground">{seat.hint}</span>
      {box.kind === "front-door" ? (
        <div className="mt-1">
          <FrontDoorMenu threads={threads} />
        </div>
      ) : null}
    </div>
  );
}

/** Picks the thread that sits at the front door, or clears it. */
export function FrontDoorMenu({ threads }: { readonly threads: ReadonlyArray<SeatThread> }) {
  const gt = useGT();
  const allowed = useFrontDoorEnvironments();
  const { environments } = useEnvironments();
  const setFrontDoor = useSetFrontDoor();
  const current = frontDoorOf(threads);
  const choices = threads
    .filter((thread) => thread !== current && allowed.has(thread.environmentId))
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, current === null ? MENU_LIMIT : MENU_LIMIT - 1);
  const label = current === null ? gt`Choose front door` : gt`Change front door`;
  const item = (thread: SeatThread) => (
    <MenuItem key={seatKey(thread)} onClick={() => void setFrontDoor(thread)}>
      <MenuItemLabel>{thread.title || gt`Untitled thread`}</MenuItemLabel>
      <MenuItemDetail>
        {environments.find((entry) => entry.environmentId === thread.environmentId)?.label ?? ""}
      </MenuItemDetail>
    </MenuItem>
  );
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button size="xs" variant="outline" disabled={choices.length === 0 && current === null} />
        }
      >
        <DoorOpenIcon />
        {label}
      </MenuTrigger>
      <MenuPopup align="end" className="w-80">
        {current === null ? null : (
          <MenuItem
            disabled={!allowed.has(current.environmentId)}
            onClick={() => void setFrontDoor(null)}
          >
            <CheckIcon />
            <MenuItemLabel>{current.title || gt`Untitled thread`}</MenuItemLabel>
            <MenuItemDetail>
              {gt({ context: "menu action: the thread stops being the front door" })`Unmark`}
            </MenuItemDetail>
          </MenuItem>
        )}
        {choices.map(item)}
      </MenuPopup>
    </Menu>
  );
}

/** Who sits where: a fixed map of seats in layers. A seat opens `onOpen`, else its thread. */
export function AgentSeatMap({
  threads,
  onOpen,
}: {
  readonly threads: ReadonlyArray<SeatThread>;
  readonly onOpen?: ((ref: AgentThreadRef) => void) | undefined;
}) {
  const gt = useGT();
  const openThread = useOpenAgentThread();
  const open = onOpen ?? openThread;
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(NO_IDS);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the panel with ResizeObserver
  useEffect(() => {
    if (panel === null) return;
    return observeResize(panel, ([entry]) => {
      if (entry) setWidth(Math.floor(entry.contentRect.width));
    });
  }, [panel]);
  const layout = width === null ? null : layoutSeats(assignSeats(threads, now), width, expanded);
  const toggle = (id: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {threads.filter((thread) => thread.frontDoor).length > 1 ? (
        <p role="status" className="px-4 pt-3 text-center text-xs text-warning-foreground">
          {gt`More than one chat is marked as the front door. The one used last is shown here.`}
        </p>
      ) : null}
      <div
        ref={setPanel}
        data-testid="agent-seat-map"
        className="relative"
        style={{ height: layout?.height }}
      >
        {layout === null ? null : (
          <>
            <svg
              aria-hidden
              fill="none"
              stroke="currentColor"
              className="pointer-events-none absolute size-full text-muted-foreground/40"
            >
              <path d={layout.lines.join("")} />
            </svg>
            {layout.boxes.map((box) =>
              box.kind === "you" ? (
                <div
                  key={box.id}
                  data-seat="you"
                  style={place(box)}
                  className="absolute flex items-center justify-center rounded-lg border border-border bg-card px-2 text-sm font-semibold text-card-foreground"
                >
                  <span className="truncate">{seatText(gt, "you").name}</span>
                </div>
              ) : box.thread === null ? (
                <EmptySeat key={box.id} box={box} threads={threads} />
              ) : (
                <FilledSeat
                  key={box.id}
                  box={box}
                  kind={box.kind}
                  thread={box.thread}
                  onOpen={open}
                />
              ),
            )}
            {layout.folds.map((fold) => (
              <div key={fold.id} style={place(fold)} className="absolute flex justify-center">
                <Button size="xs" variant="ghost-muted" onClick={() => toggle(fold.id)}>
                  {fold.hidden > 0 ? gt`Show ${{ count: fold.hidden }} more` : gt`Show fewer`}
                </Button>
              </div>
            ))}
          </>
        )}
      </div>
      <div className="px-4 pb-4 sm:px-6 sm:pb-6">
        <p
          data-seat="board"
          className="flex flex-wrap items-baseline justify-center gap-x-2 gap-y-0.5 rounded-lg border border-border bg-muted px-4 py-3 text-center text-xs text-muted-foreground"
        >
          <span className="font-medium text-foreground">
            {gt({ context: "org map: the message board all agents share" })`Shared board`}
          </span>
          {gt`Every seat writes here. The front door reads here.`}
        </p>
      </div>
    </div>
  );
}
