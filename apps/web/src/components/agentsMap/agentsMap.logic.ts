import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

export type AgentStatus = "running" | "waiting" | "done" | "failed";

/** One thread as the map reads it: enough to place it, colour it and open it. */
export interface AgentThreadInput {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly model: string;
  readonly status: AgentStatus;
  /** A same-machine parent: a subagent or a workflow step. */
  readonly parentThreadId: string | null;
  /** The thread on any machine that delegated this one. */
  readonly delegatedFrom: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly title: string;
  } | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentNode {
  readonly key: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly model: string;
  readonly status: AgentStatus;
  /** Known only from a delegated child: its machine is not connected here. */
  readonly ghost: boolean;
  readonly parentKey: string | null;
  /** The parent runs on another machine. */
  readonly crossMachine: boolean;
  readonly childKeys: ReadonlyArray<string>;
  readonly descendantCount: number;
  readonly activeDescendantCount: number;
  /** This node or something under it is running or waiting. */
  readonly branchActive: boolean;
  readonly tier: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentForest {
  readonly nodes: ReadonlyMap<string, AgentNode>;
  /** Roots with children, orchestrators first. */
  readonly trees: ReadonlyArray<string>;
  /** Roots with no children. */
  readonly standalone: ReadonlyArray<string>;
}

export const agentKey = (environmentId: string, threadId: string) =>
  `${environmentId}\u0000${threadId}`;

export const isActiveStatus = (status: AgentStatus) => status === "running" || status === "waiting";

/** Running, waiting on someone, failed, or done: the four states a card can show. */
export function agentStatusOf(
  thread: Pick<
    EnvironmentThreadShell,
    | "runtime"
    | "remoteWorking"
    | "blockedOnThreadWait"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingBackgroundTasks"
    | "latestRun"
  >,
): AgentStatus {
  const status = thread.runtime?.status;
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    (thread.pendingSubagentRequest ?? null) !== null ||
    status === "waiting" ||
    (status === "running" && thread.blockedOnThreadWait === true)
  ) {
    return "waiting";
  }
  if (
    thread.remoteWorking === true ||
    status === "running" ||
    status === "preparing" ||
    status === "starting" ||
    status === "queued"
  ) {
    return "running";
  }
  if (status === "failed" || thread.latestRun?.status === "failed") return "failed";
  if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks)) return "waiting";
  return "done";
}

/** Whether a thread shell belongs on the agents map (excludes archived, deleted, and side chats). */
export function isMapAgentShell(
  shell: Pick<EnvironmentThreadShell, "archivedAt" | "deletedAt" | "lineage">,
): boolean {
  return shell.archivedAt === null && shell.deletedAt === null && shell.lineage.sideChat !== true;
}

/** Count of map-eligible threads currently running; shared by the sidebar indicator and map. */
export function countRunningMapAgents(shells: ReadonlyArray<EnvironmentThreadShell>): number {
  let running = 0;
  for (const shell of shells) {
    if (isMapAgentShell(shell) && agentStatusOf(shell) === "running") running += 1;
  }
  return running;
}

/** The map's view of a shell; side chats are conversations, not agents, so they stay out. */
export function agentThreadInput(
  shell: EnvironmentThreadShell,
  model: string,
): AgentThreadInput | null {
  if (!isMapAgentShell(shell)) {
    return null;
  }
  const { lineage } = shell;
  const childOfParent =
    lineage.parentThreadId !== null &&
    (lineage.relationshipToParent === "subagent" || lineage.workflowStep === true);
  return {
    environmentId: shell.environmentId,
    threadId: shell.id,
    title: shell.title,
    model,
    status: agentStatusOf(shell),
    parentThreadId: childOfParent ? lineage.parentThreadId : null,
    delegatedFrom: shell.delegatedFrom ?? null,
    createdAt: shell.createdAt,
    updatedAt: shell.updatedAt,
  };
}

const byCreated = (left: AgentNode, right: AgentNode) =>
  left.createdAt.localeCompare(right.createdAt);

/**
 * Joins every thread to its parent across all machines. A parent that is missing on its own
 * machine leaves the child a root; one on a machine not connected here is drawn from what the
 * child knows of it. A cycle is cut where it closes.
 */
export function buildAgentForest(threads: ReadonlyArray<AgentThreadInput>): AgentForest {
  const byKey = new Map<string, AgentThreadInput>();
  for (const thread of threads) byKey.set(agentKey(thread.environmentId, thread.threadId), thread);

  const ghosts = new Map<string, AgentThreadInput>();
  const parentOf = new Map<string, { key: string; crossMachine: boolean }>();
  for (const [key, thread] of byKey) {
    const delegated = thread.delegatedFrom;
    if (delegated !== null) {
      const parentKey = agentKey(delegated.environmentId, delegated.threadId);
      if (parentKey === key) continue;
      if (!byKey.has(parentKey) && !ghosts.has(parentKey)) {
        ghosts.set(parentKey, {
          environmentId: delegated.environmentId,
          threadId: delegated.threadId,
          title: delegated.title,
          model: "",
          status: "done",
          parentThreadId: null,
          delegatedFrom: null,
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
        });
      }
      parentOf.set(key, {
        key: parentKey,
        crossMachine: delegated.environmentId !== thread.environmentId,
      });
      continue;
    }
    if (thread.parentThreadId !== null) {
      const parentKey = agentKey(thread.environmentId, thread.parentThreadId);
      if (parentKey !== key && byKey.has(parentKey)) {
        parentOf.set(key, { key: parentKey, crossMachine: false });
      }
    }
  }

  // Walk up from each node, at most once overall; meeting the walk's own path closes a cycle,
  // broken at its member listed first.
  const order = new Map([...parentOf.keys()].map((key, index) => [key, index]));
  const visited = new Map<string, "walking" | "done">();
  for (const start of parentOf.keys()) {
    if (visited.has(start)) continue;
    const path: string[] = [];
    let current: string | undefined = start;
    while (current !== undefined && !visited.has(current)) {
      visited.set(current, "walking");
      path.push(current);
      current = parentOf.get(current)?.key;
    }
    if (current !== undefined && visited.get(current) === "walking") {
      const cycle = path.slice(path.indexOf(current));
      parentOf.delete(
        cycle.reduce((first, key) => (order.get(key)! < order.get(first)! ? key : first)),
      );
    }
    for (const key of path) visited.set(key, "done");
  }

  const childrenOf = new Map<string, string[]>();
  for (const [child, parent] of parentOf) {
    const list = childrenOf.get(parent.key);
    if (list === undefined) childrenOf.set(parent.key, [child]);
    else list.push(child);
  }

  const nodes = new Map<string, AgentNode>();
  const all = new Map([...ghosts, ...byKey]);
  const makeNode = (key: string, tier: number): AgentNode => {
    const thread = all.get(key)!;
    const children = (childrenOf.get(key) ?? []).map((child) => nodes.get(child)!);
    children.sort(byCreated);
    const parent = parentOf.get(key);
    const node: AgentNode = {
      key,
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      title: thread.title,
      model: thread.model,
      status: thread.status,
      ghost: ghosts.has(key),
      parentKey: parent?.key ?? null,
      crossMachine: parent?.crossMachine ?? false,
      childKeys: children.map((child) => child.key),
      descendantCount: children.reduce((sum, child) => sum + 1 + child.descendantCount, 0),
      activeDescendantCount: children.reduce(
        (sum, child) => sum + (isActiveStatus(child.status) ? 1 : 0) + child.activeDescendantCount,
        0,
      ),
      branchActive: isActiveStatus(thread.status) || children.some((child) => child.branchActive),
      tier,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
    };
    nodes.set(key, node);
    return node;
  };
  // Children first, without recursion, so a chain thousands deep cannot overflow the stack.
  const build = (rootKey: string): AgentNode => {
    const stack: Array<{ readonly key: string; readonly tier: number; expanded: boolean }> = [
      { key: rootKey, tier: 0, expanded: false },
    ];
    while (stack.length > 0) {
      const top = stack.at(-1)!;
      if (top.expanded) {
        stack.pop();
        makeNode(top.key, top.tier);
        continue;
      }
      top.expanded = true;
      for (const child of childrenOf.get(top.key) ?? []) {
        stack.push({ key: child, tier: top.tier + 1, expanded: false });
      }
    }
    return nodes.get(rootKey)!;
  };

  const roots = [...all.keys()].filter((key) => !parentOf.has(key)).map(build);
  const latest = (node: AgentNode) => node.updatedAt;
  const trees = roots
    .filter((root) => root.childKeys.length > 0)
    .sort(
      (left, right) =>
        Number(right.branchActive) - Number(left.branchActive) ||
        right.activeDescendantCount - left.activeDescendantCount ||
        latest(right).localeCompare(latest(left)),
    )
    .map((root) => root.key);
  const standalone = roots
    .filter((root) => root.childKeys.length === 0)
    .sort(
      (left, right) =>
        Number(isActiveStatus(right.status)) - Number(isActiveStatus(left.status)) ||
        latest(right).localeCompare(latest(left)),
    )
    .map((root) => root.key);
  return { nodes, trees, standalone };
}

export type AgentScope = "active" | "all";

export interface AgentFilter {
  readonly scope: AgentScope;
  /** Keep only work that touches this machine. */
  readonly environmentId: string | null;
  readonly query: string;
  readonly machineLabel: (environmentId: string) => string;
}

export interface FilteredAgents {
  readonly trees: ReadonlyArray<string>;
  readonly standalone: ReadonlyArray<string>;
  /** Nodes the search names; null when nothing is searched for. */
  readonly matches: ReadonlySet<string> | null;
}

export function agentSubtree(forest: AgentForest, rootKey: string): ReadonlyArray<AgentNode> {
  const out: AgentNode[] = [];
  const stack = [rootKey];
  while (stack.length > 0) {
    const node = forest.nodes.get(stack.pop()!);
    if (node === undefined) continue;
    out.push(node);
    for (let index = node.childKeys.length - 1; index >= 0; index -= 1) {
      stack.push(node.childKeys[index]!);
    }
  }
  return out;
}

/** Keys under `rootKey` in reading order, skipping what collapsed branches hide. */
function agentSubtreeKeys(
  forest: AgentForest,
  rootKey: string,
  collapsed: ReadonlySet<string>,
): ReadonlyArray<string> {
  const out: string[] = [];
  const stack = [rootKey];
  while (stack.length > 0) {
    const key = stack.pop()!;
    const node = forest.nodes.get(key);
    if (node === undefined) continue;
    out.push(key);
    if (collapsed.has(key)) continue;
    for (let index = node.childKeys.length - 1; index >= 0; index -= 1) {
      stack.push(node.childKeys[index]!);
    }
  }
  return out;
}

/**
 * A tree stays whole when anything in it passes, so a match never shows without its chain of
 * command. Standalone threads pass one by one.
 */
export function filterAgentForest(forest: AgentForest, filter: AgentFilter): FilteredAgents {
  const terms = filter.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches =
    terms.length === 0
      ? null
      : new Set(
          [...forest.nodes.values()]
            .filter((node) => {
              const haystack =
                `${node.title} ${node.model} ${filter.machineLabel(node.environmentId)}`.toLowerCase();
              return terms.every((term) => haystack.includes(term));
            })
            .map((node) => node.key),
        );
  const passes = (members: ReadonlyArray<AgentNode>) =>
    (filter.scope === "all" || members.some((node) => isActiveStatus(node.status))) &&
    (filter.environmentId === null ||
      members.some((node) => node.environmentId === filter.environmentId)) &&
    (matches === null || members.some((node) => matches.has(node.key)));
  return {
    trees: forest.trees.filter((key) => passes(agentSubtree(forest, key))),
    standalone: forest.standalone.filter((key) => {
      const node = forest.nodes.get(key);
      return node !== undefined && passes([node]);
    }),
    matches,
  };
}

const AGENT_CARD = { width: 232, height: 96 };
const GAP_X = 20;
const GAP_Y = 64;
const TREE_GAP = 56;
const BAND_GAP = 72;
const BAND_TITLE = 28;
const PAD = 24;

export interface AgentRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface AgentEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly d: string;
  readonly active: boolean;
  readonly crossMachine: boolean;
  /** Where a cross-machine line's machine pill sits. */
  readonly mid: { readonly x: number; readonly y: number };
}

export interface AgentLayout {
  readonly width: number;
  readonly height: number;
  readonly cards: ReadonlyMap<string, AgentRect>;
  readonly edges: ReadonlyArray<AgentEdge>;
  /** Where the standalone band's title sits; null when the band is empty. */
  readonly band: { readonly x: number; readonly y: number } | null;
}

/**
 * Top-down tidy trees side by side, then a grid of standalone threads under them. Each subtree
 * takes a slot as wide as its widest row, so no two cards can overlap.
 */
export function layoutAgentForest(
  forest: AgentForest,
  shown: Pick<FilteredAgents, "trees" | "standalone">,
  collapsed: ReadonlySet<string>,
  bandColumns = 4,
): AgentLayout {
  const cards = new Map<string, AgentRect>();
  const edges: AgentEdge[] = [];
  const { width: W, height: H } = AGENT_CARD;
  const childrenShown = (node: AgentNode) => (collapsed.has(node.key) ? [] : node.childKeys);

  const slotWidth = new Map<string, number>();
  // Iterative throughout, so a very deep chain cannot overflow the stack.
  const measure = (rootKey: string): number => {
    const order = agentSubtreeKeys(forest, rootKey, collapsed);
    for (let index = order.length - 1; index >= 0; index -= 1) {
      const key = order[index]!;
      const children = childrenShown(forest.nodes.get(key)!);
      slotWidth.set(
        key,
        children.length === 0
          ? W
          : Math.max(
              W,
              children.reduce((sum, child) => sum + slotWidth.get(child)!, 0) +
                GAP_X * (children.length - 1),
            ),
      );
    }
    return slotWidth.get(rootKey)!;
  };
  const place = (rootKey: string, rootLeft: number, rootTop: number) => {
    const pending = [{ key: rootKey, left: rootLeft, top: rootTop }];
    while (pending.length > 0) {
      const { key, left, top } = pending.pop()!;
      const node = forest.nodes.get(key)!;
      const slot = slotWidth.get(key)!;
      cards.set(key, { x: left + (slot - W) / 2, y: top, width: W, height: H });
      const children = childrenShown(node);
      const childrenWidth =
        children.reduce((sum, child) => sum + slotWidth.get(child)!, 0) +
        GAP_X * Math.max(0, children.length - 1);
      let cursor = left + (slot - childrenWidth) / 2;
      const placed = children.map((childKey) => {
        const at = { key: childKey, left: cursor, top: top + H + GAP_Y };
        cursor += slotWidth.get(childKey)! + GAP_X;
        return at;
      });
      // Reversed, so cards are placed in reading order.
      pending.push(...placed.reverse());
    }
  };
  const connect = (rootKey: string) => {
    for (const key of agentSubtreeKeys(forest, rootKey, collapsed)) {
      const rect = cards.get(key)!;
      for (const childKey of childrenShown(forest.nodes.get(key)!)) {
        const child = cards.get(childKey)!;
        const x1 = rect.x + W / 2;
        const y1 = rect.y + H;
        const x2 = child.x + W / 2;
        const y2 = child.y;
        const bend = (y2 - y1) / 2;
        const childNode = forest.nodes.get(childKey)!;
        edges.push({
          id: `${key}->${childKey}`,
          from: key,
          to: childKey,
          d: `M${x1} ${y1}C${x1} ${y1 + bend} ${x2} ${y2 - bend} ${x2} ${y2}`,
          active: childNode.branchActive,
          crossMachine: childNode.crossMachine,
          mid: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 },
        });
      }
    }
  };

  let cursor = PAD;
  let bottom = PAD;
  for (const root of shown.trees) {
    const width = measure(root);
    place(root, cursor, PAD);
    connect(root);
    cursor += width + TREE_GAP;
  }
  for (const rect of cards.values()) bottom = Math.max(bottom, rect.y + rect.height);
  const treesWidth = shown.trees.length === 0 ? PAD : cursor - TREE_GAP;

  let band: AgentLayout["band"] = null;
  if (shown.standalone.length > 0) {
    const top = shown.trees.length === 0 ? PAD : bottom + BAND_GAP;
    band = { x: PAD, y: top };
    const columns = Math.max(
      1,
      Math.min(
        shown.standalone.length,
        Math.max(bandColumns, Math.floor((treesWidth - PAD + GAP_X) / (W + GAP_X))),
      ),
    );
    shown.standalone.forEach((key, index) => {
      const rect = {
        x: PAD + (index % columns) * (W + GAP_X),
        y: top + BAND_TITLE + Math.floor(index / columns) * (H + GAP_X),
        width: W,
        height: H,
      };
      cards.set(key, rect);
      bottom = Math.max(bottom, rect.y + H);
    });
  }
  let right = PAD;
  for (const rect of cards.values()) right = Math.max(right, rect.x + rect.width);
  return { width: right + PAD, height: bottom + PAD, cards, edges, band };
}

/** The scale and offset that fit the whole layout in the canvas, never zoomed past 1. */
export function fitAgentLayout(
  layout: Pick<AgentLayout, "width" | "height">,
  size: { readonly width: number; readonly height: number },
) {
  const scale = Math.max(0.2, Math.min(1, size.width / layout.width, size.height / layout.height));
  return {
    scale,
    x: (size.width - layout.width * scale) / 2,
    y: Math.max(0, (size.height - layout.height * scale) / 2),
  };
}

export interface AgentListRow {
  readonly node: AgentNode;
  readonly level: number;
}

/** The same trees as indented rows, collapsed branches folded, standalone threads last. */
export function agentListRows(
  forest: AgentForest,
  shown: Pick<FilteredAgents, "trees" | "standalone">,
  collapsed: ReadonlySet<string>,
): ReadonlyArray<AgentListRow> {
  const rows: AgentListRow[] = [];
  const stack = [...shown.trees, ...shown.standalone].reverse().map((key) => ({ key, level: 0 }));
  while (stack.length > 0) {
    const { key, level } = stack.pop()!;
    const node = forest.nodes.get(key);
    if (node === undefined) continue;
    rows.push({ node, level });
    if (collapsed.has(key)) continue;
    for (let index = node.childKeys.length - 1; index >= 0; index -= 1) {
      stack.push({ key: node.childKeys[index]!, level: level + 1 });
    }
  }
  return rows;
}
