import type { EnvironmentMachineKind } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  MaximizeIcon,
  MinusIcon,
  PlusIcon,
  SearchIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { isElectron } from "~/env";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useQuietThreadShells } from "~/state/entities";
import {
  useEnvironmentMachines,
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";
import {
  agentListRows,
  agentSubtree,
  agentThreadInput,
  buildAgentForest,
  filterAgentForest,
  fitAgentLayout,
  isActiveStatus,
  layoutAgentForest,
  type AgentNode,
  type AgentScope,
  type AgentStatus,
  type AgentThreadInput,
} from "./agentsMap/agentsMap.logic";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { Button } from "./ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./ui/input-group";
import { SidebarInset } from "./ui/sidebar";
import { Toggle, ToggleGroup } from "./ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "./WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

type GT = ReturnType<typeof useGT>;

export interface AgentsMapMachine {
  readonly environmentId: string;
  readonly label: string;
  readonly kind: EnvironmentMachineKind | null;
  /** Not the machine this app's primary server runs on. */
  readonly remote: boolean;
}

export interface AgentsMapViewProps {
  readonly threads: ReadonlyArray<AgentThreadInput>;
  readonly machines: ReadonlyArray<AgentsMapMachine>;
  readonly onOpen: (environmentId: string, threadId: string) => void;
  /** Inside another page's panel, so the toolbar blends into that panel's chrome. */
  readonly embedded?: boolean | undefined;
}

export interface AgentThreadRef {
  readonly environmentId: string;
  readonly threadId: string;
}

const MIN_SCALE = 0.2;
const MAX_SCALE = 2;
const NO_KEYS: ReadonlySet<string> = new Set();

const STATUS_DOT: Record<AgentStatus, string> = {
  running: "bg-success motion-safe:animate-status-pulse",
  waiting: "bg-warning",
  done: "bg-muted-foreground/45",
  failed: "bg-destructive",
};

const STATUS_CARD: Record<AgentStatus, string> = {
  running: "border-success/45",
  waiting: "border-warning/45",
  done: "border-foreground/15",
  failed: "border-destructive/45",
};

function statusLabel(status: AgentStatus, gt: GT): string {
  switch (status) {
    case "running":
      return gt`Running`;
    case "waiting":
      return gt({ context: "an agent waiting on approval, input, or its own agents" })`Waiting`;
    case "done":
      return gt({ context: "an agent that finished or is idle" })`Done`;
    case "failed":
      return gt`Failed`;
  }
}

/** Every agent thread on every connected machine, as the org chart reads them. */
function useAgentThreads() {
  const shells = useQuietThreadShells();
  const providers = useEnvironmentProviders();
  const modelOf = (shell: (typeof shells)[number]) => {
    const instanceId = shell.runtime?.providerInstanceId ?? shell.modelSelection.instanceId;
    const provider = providers
      .get(shell.environmentId)
      ?.find((entry) => entry.instanceId === instanceId);
    const model = provider?.models.find((entry) => entry.slug === shell.modelSelection.model);
    return model
      ? getTriggerDisplayModelName(model, provider?.driver)
      : shell.modelSelection.model.trim();
  };
  return shells.flatMap((shell) => agentThreadInput(shell, modelOf(shell)) ?? []);
}

function useAgentMachines(): ReadonlyArray<AgentsMapMachine> {
  const { environments } = useEnvironments();
  const kinds = useEnvironmentMachines();
  const primary = usePrimaryEnvironmentId();
  return environments
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      kind: kinds.get(environment.environmentId) ?? null,
      remote: environment.environmentId !== primary,
    }))
    .sort((left, right) => Number(left.remote) - Number(right.remote));
}

/** Opens an agent's thread, on any machine. */
export function useOpenAgentThread() {
  const navigate = useNavigate();
  return ({ environmentId, threadId }: AgentThreadRef) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId)),
      ),
    });
}

/** The org chart wired to live state: clicking an agent opens its thread, or `onSelectAgent` when given. */
export function AgentsMap({
  embedded = false,
  onSelectAgent,
}: {
  readonly embedded?: boolean | undefined;
  readonly onSelectAgent?: ((ref: AgentThreadRef) => void) | undefined;
}) {
  const openThread = useOpenAgentThread();
  const threads = useAgentThreads();
  const machines = useAgentMachines();
  const select = onSelectAgent ?? openThread;
  return (
    <AgentsMapView
      threads={threads}
      machines={machines}
      embedded={embedded}
      onOpen={(environmentId, threadId) => select({ environmentId, threadId })}
    />
  );
}

export function AgentsMapPage() {
  const gt = useGT();
  return (
    <SidebarInset
      {...workspaceAreaProps("agents", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Agents breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title: a map of agent threads and the agents they started">
                  Agents
                </T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <AgentsMap />
      </div>
    </SidebarInset>
  );
}

// An empty toggle value never shows as pressed; environment ids never take this one.
const ALL_MACHINES = "all";

/** Who started whom, across every machine: a map to pan around, or the same tree as a list. */
export function AgentsMapView({ threads, machines, onOpen, embedded = false }: AgentsMapViewProps) {
  const gt = useGT();
  const [mode, setMode] = useState<"map" | "list">("map");
  const [scope, setScope] = useState<AgentScope>("active");
  const [machine, setMachine] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState(NO_KEYS);

  const machineById = new Map(machines.map((entry) => [entry.environmentId, entry]));
  const machineLabel = (environmentId: string) =>
    machineById.get(environmentId)?.label ?? gt`Not connected`;
  const forest = buildAgentForest(threads);
  const machinesWithWork = machines.filter((entry) =>
    threads.some((thread) => thread.environmentId === entry.environmentId),
  );
  // A filter for a machine that went away or has no threads left falls back to all of them.
  const machineShown =
    machine !== null && machinesWithWork.some((entry) => entry.environmentId === machine)
      ? machine
      : null;
  const shown = filterAgentForest(forest, {
    scope,
    environmentId: machineShown,
    query,
    machineLabel,
  });
  const members = [
    ...shown.trees.flatMap((root) => agentSubtree(forest, root)),
    ...shown.standalone.flatMap((key) => forest.nodes.get(key) ?? []),
  ];
  const activeCount = members.filter((node) => isActiveStatus(node.status)).length;
  const linkCount = shown.trees.reduce(
    (sum, root) => sum + (forest.nodes.get(root)?.descendantCount ?? 0),
    0,
  );
  const toggle = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const card = {
    machineOf: (environmentId: string) => machineById.get(environmentId),
    collapsed,
    matches: shown.matches,
    onOpen,
    onToggle: toggle,
  };
  const empty = members.length === 0;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        className={cn(
          "flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border/60 px-3 py-1.5",
          !embedded && "bg-background/50",
        )}
      >
        <ToggleGroup
          aria-label={gt`Show agents as`}
          value={[mode]}
          onValueChange={(next) => {
            if (next[0] === "map" || next[0] === "list") setMode(next[0]);
          }}
        >
          <Toggle value="map">{gt({ context: "view agents as a diagram" })`Map`}</Toggle>
          <Toggle value="list">{gt({ context: "view agents as an indented list" })`List`}</Toggle>
        </ToggleGroup>
        <div className="w-56">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              size="sm"
              type="text"
              role="searchbox"
              enterKeyHint="search"
              value={query}
              aria-label={gt`Find an agent or thread`}
              placeholder={gt`Find an agent or thread`}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Escape" && query !== "") {
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery("");
                }
              }}
            />
          </InputGroup>
        </div>
        <ToggleGroup
          aria-label={gt`Which agents to show`}
          value={[scope]}
          onValueChange={(next) => {
            if (next[0] === "active" || next[0] === "all") setScope(next[0]);
          }}
        >
          <Toggle value="active">
            {gt({ context: "filter: only agents at work or waiting" })`Active`}
          </Toggle>
          <Toggle value="all">{gt({ context: "filter: every agent" })`All`}</Toggle>
        </ToggleGroup>
        {machinesWithWork.length > 1 || machineShown !== null ? (
          <ToggleGroup
            aria-label={gt`Machine`}
            value={[machineShown ?? ALL_MACHINES]}
            onValueChange={(next) =>
              setMachine(next[0] && next[0] !== ALL_MACHINES ? next[0] : null)
            }
          >
            <Toggle value={ALL_MACHINES}>{gt`All machines`}</Toggle>
            {machinesWithWork.map((entry) => (
              <Toggle key={entry.environmentId} value={entry.environmentId}>
                <EnvironmentMachineIcon kind={entry.kind ?? "server"} className="size-3.5" />
                {entry.label}
              </Toggle>
            ))}
          </ToggleGroup>
        ) : null}
      </div>

      {empty ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-sm text-muted-foreground">
            {threads.length === 0
              ? gt`No agent threads yet.`
              : query.trim() !== ""
                ? gt`No agent or thread by that name.`
                : scope === "active"
                  ? gt`No agents are at work right now.`
                  : gt`No agents on this machine.`}
          </p>
          {scope === "active" && threads.length > 0 && query.trim() === "" ? (
            <Button size="sm" variant="outline" onClick={() => setScope("all")}>
              {gt`Show all agents`}
            </Button>
          ) : null}
        </div>
      ) : mode === "map" ? (
        <AgentsCanvas
          forest={forest}
          shown={shown}
          card={card}
          footer={<AgentsSummary agents={members.length} active={activeCount} links={linkCount} />}
        />
      ) : (
        <>
          <ul aria-label={gt`Agents`} className="min-h-0 flex-1 overflow-y-auto px-2 py-2 text-sm">
            {agentListRows(forest, shown, collapsed).map(({ node, level }) => (
              <AgentListRow key={node.key} node={node} level={level} card={card} />
            ))}
          </ul>
          <div className="flex items-center justify-between gap-3 border-t border-border/60 bg-background/50 px-3 py-1.5">
            <AgentsLegend />
            <AgentsSummary agents={members.length} active={activeCount} links={linkCount} />
          </div>
        </>
      )}
    </div>
  );
}

function AgentsSummary(props: { agents: number; active: number; links: number }) {
  const gt = useGT();
  return (
    <p
      role="status"
      className="shrink-0 text-2xs whitespace-nowrap text-muted-foreground tabular-nums"
    >
      {gt`${plural(
        { agents: props.agents },
        {
          one: part`${{ agents: props.agents }} agent`,
          other: part`${{ agents: props.agents }} agents`,
        },
      )}, ${{ active: props.active }} active, ${plural(
        { links: props.links },
        { one: part`${{ links: props.links }} link`, other: part`${{ links: props.links }} links` },
      )}`}
    </p>
  );
}

function AgentsLegend() {
  const gt = useGT();
  const dot = (status: AgentStatus) => (
    <li className="flex items-center gap-1.5">
      <span aria-hidden className={cn("size-2 rounded-full", STATUS_DOT[status])} />
      {statusLabel(status, gt)}
    </li>
  );
  return (
    <ul
      aria-label={gt`How to read the map`}
      className="flex min-w-0 items-center gap-x-3 overflow-clip text-2xs whitespace-nowrap text-muted-foreground"
    >
      {dot("running")}
      {dot("waiting")}
      {dot("done")}
      {dot("failed")}
      <li className="flex items-center gap-1.5">
        <svg aria-hidden viewBox="0 0 18 4" className="h-1 w-4.5 text-foreground/60">
          <path d="M0 2H18" stroke="currentColor" strokeWidth="1.5" strokeDasharray="4 3" />
        </svg>
        {gt`Cross-machine link`}
      </li>
    </ul>
  );
}

interface CardContext {
  readonly machineOf: (environmentId: string) => AgentsMapMachine | undefined;
  readonly collapsed: ReadonlySet<string>;
  readonly matches: ReadonlySet<string> | null;
  readonly onOpen: (environmentId: string, threadId: string) => void;
  readonly onToggle: (key: string) => void;
}

function countText(node: AgentNode, gt: GT) {
  const count = node.descendantCount;
  const active = node.activeDescendantCount;
  return gt`${plural({ count }, { one: part`${{ count }} agent`, other: part`${{ count }} agents` })} · ${{ active }} active`;
}

function MachinePill({ machine }: { machine: AgentsMapMachine | undefined }) {
  const gt = useGT();
  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1 rounded-full bg-muted px-1.5 text-2xs leading-4 forced-colors:border",
        machine?.remote ? "text-foreground/80" : "text-muted-foreground",
      )}
    >
      <EnvironmentMachineIcon kind={machine?.kind ?? "server"} className="size-3 shrink-0" />
      <span className="truncate">{machine?.label ?? gt`Not connected`}</span>
    </span>
  );
}

function ModelBadge({ model }: { model: string }) {
  return model === "" ? null : (
    <span className="max-w-24 shrink-0 truncate rounded-md bg-secondary px-1.5 text-2xs leading-4 font-medium text-secondary-foreground">
      {model}
    </span>
  );
}

function agentName(node: AgentNode, machine: AgentsMapMachine | undefined, gt: GT) {
  return [
    node.title,
    statusLabel(node.status, gt),
    node.model,
    machine?.label ?? gt`Not connected`,
    node.descendantCount > 0 ? countText(node, gt) : null,
    node.ghost || machine === undefined ? gt`its machine is not connected here` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

function AgentCard({
  node,
  rect,
  card,
}: {
  node: AgentNode;
  rect: { x: number; y: number; width: number; height: number };
  card: CardContext;
}) {
  const gt = useGT();
  const machine = card.machineOf(node.environmentId);
  const reachable = !node.ghost && machine !== undefined;
  const isCollapsed = card.collapsed.has(node.key);
  const dimmed = card.matches !== null && !card.matches.has(node.key);
  return (
    <div
      className={cn(
        "absolute transition-opacity duration-150 motion-reduce:transition-none",
        dimmed && "opacity-40",
      )}
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
    >
      <button
        type="button"
        data-agent-item=""
        data-status={node.status}
        disabled={!reachable}
        aria-label={agentName(node, machine, gt)}
        onClick={() => card.onOpen(node.environmentId, node.threadId)}
        className={cn(
          "flex size-full cursor-pointer flex-col gap-1 rounded-lg border bg-card px-2.5 py-2 text-left text-card-foreground shadow-sm/5 outline-none hover:border-foreground/45 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-default",
          reachable ? STATUS_CARD[node.status] : "border-dashed border-foreground/25 opacity-75",
        )}
      >
        <span className="flex min-w-0 items-start gap-2">
          <span
            aria-hidden
            className={cn("mt-1 size-2 shrink-0 rounded-full", STATUS_DOT[node.status])}
          />
          <span className="line-clamp-2 min-w-0 flex-1 text-xs leading-4 font-semibold [overflow-wrap:anywhere]">
            {node.title || gt`Untitled thread`}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1 pl-4">
          <ModelBadge model={node.model} />
          <MachinePill machine={machine} />
        </span>
        <span className="block truncate pr-6 pl-4 text-2xs leading-4 text-muted-foreground tabular-nums">
          {node.descendantCount > 0
            ? `${statusLabel(node.status, gt)} · ${countText(node, gt)}`
            : statusLabel(node.status, gt)}
        </span>
      </button>
      {node.childKeys.length > 0 ? (
        <button
          type="button"
          data-agent-item=""
          aria-expanded={!isCollapsed}
          aria-label={
            isCollapsed
              ? gt`Show agents under ${{ title: node.title }}`
              : gt`Hide agents under ${{ title: node.title }}`
          }
          onClick={() => card.onToggle(node.key)}
          className="absolute right-1.5 bottom-1.5 flex size-5.5 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {isCollapsed ? (
            <ChevronRightIcon aria-hidden className="size-3.5" />
          ) : (
            <ChevronDownIcon aria-hidden className="size-3.5" />
          )}
        </button>
      ) : null}
    </div>
  );
}

function AgentListRow({
  node,
  level,
  card,
}: {
  node: AgentNode;
  level: number;
  card: CardContext;
}) {
  const gt = useGT();
  const machine = card.machineOf(node.environmentId);
  const reachable = !node.ghost && machine !== undefined;
  const isCollapsed = card.collapsed.has(node.key);
  const dimmed = card.matches !== null && !card.matches.has(node.key);
  return (
    <li
      className={cn("flex items-center gap-1 rounded-md", dimmed && "opacity-40")}
      style={{ paddingLeft: level * 20 }}
    >
      {node.childKeys.length > 0 ? (
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-expanded={!isCollapsed}
          aria-label={
            isCollapsed
              ? gt`Show agents under ${{ title: node.title }}`
              : gt`Hide agents under ${{ title: node.title }}`
          }
          onClick={() => card.onToggle(node.key)}
        >
          {isCollapsed ? <ChevronRightIcon /> : <ChevronDownIcon />}
        </Button>
      ) : (
        <span aria-hidden className="w-6 shrink-0" />
      )}
      <button
        type="button"
        data-status={node.status}
        disabled={!reachable}
        aria-label={agentName(node, machine, gt)}
        onClick={() => card.onOpen(node.environmentId, node.threadId)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-default disabled:opacity-70"
      >
        <span aria-hidden className={cn("size-2 shrink-0 rounded-full", STATUS_DOT[node.status])} />
        <span className="min-w-0 flex-1 truncate text-xs font-medium">
          {node.title || gt`Untitled thread`}
        </span>
        <ModelBadge model={node.model} />
        <MachinePill machine={machine} />
        {node.descendantCount > 0 ? (
          <span className="hidden shrink-0 text-2xs text-muted-foreground tabular-nums sm:inline">
            {countText(node, gt)}
          </span>
        ) : null}
      </button>
    </li>
  );
}

interface View {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

function AgentsCanvas({
  forest,
  shown,
  card,
  footer,
}: {
  forest: ReturnType<typeof buildAgentForest>;
  shown: ReturnType<typeof filterAgentForest>;
  card: CardContext;
  footer: ReactNode;
}) {
  const gt = useGT();
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const layout = layoutAgentForest(forest, shown, card.collapsed);
  // A pan or zoom holds while agents come and go; only Fit, or the canvas remounting
  // after the map was empty, fits the map again.
  const [held, setHeld] = useState<View | null>(null);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ pointerId: number; x: number; y: number; origin: View } | null>(null);
  const fitted = size === null ? null : fitAgentLayout(layout, size);
  const view = held ?? fitted;

  const zoom = (factor: number, anchor?: { x: number; y: number }) => {
    if (view === null || size === null) return;
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * factor));
    const at = anchor ?? { x: size.width / 2, y: size.height / 2 };
    const ratio = scale / view.scale;
    setHeld({ scale, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio });
  };
  const fit = () => setHeld(null);
  const onWheel = useEffectEvent((event: WheelEvent) => {
    event.preventDefault();
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    // Line-mode wheels report a few units per notch; pixel-mode trackpads report many.
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    zoom(Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.002)), {
      x: event.clientX - bounds.left,
      y: event.clientY - bounds.top,
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the canvas with ResizeObserver, and React's wheel listener is passive so it cannot stop the page zooming
  useEffect(() => {
    if (canvas === null) return;
    const stopObserving = observeResize(canvas, ([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stopObserving();
      canvas.removeEventListener("wheel", onWheel);
    };
  }, [canvas]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || view === null || drag.current !== null) return;
    if ((event.target as Element).closest("[data-agent-item]")) return;
    drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, origin: view };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null || current.pointerId !== event.pointerId) return;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (!dragging && Math.hypot(dx, dy) < 4) return;
    setDragging(true);
    setHeld({ ...current.origin, x: current.origin.x + dx, y: current.origin.y + dy });
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") zoom(1.25);
    else if (event.key === "-") zoom(0.8);
    else if (event.key === "0") fit();
    else return;
    event.preventDefault();
  };

  return (
    <>
      <div
        ref={setCanvas}
        data-agents-canvas=""
        data-dragging={dragging || undefined}
        className="relative min-h-0 flex-1 cursor-grab touch-none overflow-clip bg-background/50 select-none data-dragging:cursor-grabbing"
        style={
          view === null
            ? undefined
            : {
                backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
                backgroundSize: `${24 * view.scale}px ${24 * view.scale}px`,
                backgroundPosition: `${view.x}px ${view.y}px`,
              }
        }
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        onKeyDown={onKeyDown}
      >
        {view === null ? null : (
          <div
            data-agents-scene=""
            className="absolute top-0 left-0 origin-top-left in-data-dragging:will-change-transform"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            }}
          >
            {layout.band === null ? null : (
              <p
                style={{ left: layout.band.x, top: layout.band.y }}
                className="absolute text-2xs font-medium whitespace-nowrap text-muted-foreground"
              >
                {gt({ context: "heading: threads that started no other agents" })`Standalone`}
              </p>
            )}
            <svg
              aria-hidden
              width={layout.width}
              height={layout.height}
              className="absolute top-0 left-0 overflow-visible"
              fill="none"
              strokeLinecap="round"
            >
              {layout.edges.map((edge) => (
                <path
                  key={edge.id}
                  d={edge.d}
                  data-edge={edge.active ? "active" : "idle"}
                  stroke="currentColor"
                  strokeWidth={edge.active ? 2 : 1.25}
                  strokeDasharray={edge.crossMachine ? "6 4" : undefined}
                  className={edge.active ? "text-success" : "text-muted-foreground/50"}
                />
              ))}
            </svg>
            {layout.edges
              .filter((edge) => edge.crossMachine)
              .map((edge) => {
                const to = forest.nodes.get(edge.to);
                const machine = to === undefined ? undefined : card.machineOf(to.environmentId);
                return (
                  <span
                    key={`${edge.id}:pill`}
                    aria-hidden
                    style={{ left: edge.mid.x, top: edge.mid.y }}
                    className={cn(
                      "absolute max-w-32 -translate-1/2 truncate rounded-full border border-dashed bg-background px-1.5 text-2xs leading-4 whitespace-nowrap",
                      edge.active
                        ? "border-success/60 text-foreground"
                        : "border-border text-muted-foreground",
                    )}
                  >
                    {machine?.label ?? gt`Not connected`}
                  </span>
                );
              })}
            {[...layout.cards].map(([key, rect]) => {
              const node = forest.nodes.get(key);
              return node === undefined ? null : (
                <AgentCard key={key} node={node} rect={rect} card={card} />
              );
            })}
          </div>
        )}
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-border/60 bg-background/50 px-3 py-1">
        <AgentsLegend />
        <div className="flex shrink-0 items-center gap-3">
          {footer}
          <div className="flex shrink-0 items-center gap-1 rounded-lg border border-border/60 bg-popover/90 p-0.5 shadow-xs/5">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Zoom out`}
              onClick={() => zoom(0.8)}
            >
              <MinusIcon />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Zoom in`}
              onClick={() => zoom(1.25)}
            >
              <PlusIcon />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Fit the map to view`}
              disabled={held === null}
              onClick={fit}
            >
              <MaximizeIcon />
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}
