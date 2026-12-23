import { scopeThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  agentKey,
  agentListRows,
  agentStatusOf,
  agentThreadInput,
  buildAgentForest,
  countRunningMapAgents,
  filterAgentForest,
  isMapAgentShell,
  layoutAgentForest,
  type AgentRect,
  type AgentThreadInput,
} from "./agentsMap.logic";

const MAC = "env-mac";
const PC = "env-pc";

let clock = 0;
function thread(
  environmentId: string,
  threadId: string,
  overrides: Partial<AgentThreadInput> = {},
): AgentThreadInput {
  clock += 1;
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString();
  return {
    environmentId,
    threadId,
    title: threadId,
    model: "Opus 5.5",
    status: "done",
    parentThreadId: null,
    delegatedFrom: null,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

const from = (environmentId: string, threadId: string) => ({
  delegatedFrom: { environmentId, threadId, title: threadId },
});

/** Director on the Mac, two leads on the PC, builders and a judge under them. */
function threeTiers() {
  return [
    thread(MAC, "director", { status: "waiting" }),
    thread(PC, "lead-a", { ...from(MAC, "director"), status: "running" }),
    thread(PC, "lead-b", { ...from(MAC, "director") }),
    thread(PC, "builder-1", { parentThreadId: "lead-a", status: "running" }),
    thread(PC, "builder-2", { parentThreadId: "lead-a", status: "failed" }),
    thread(PC, "judge", { ...from(PC, "lead-b") }),
    thread(MAC, "solo", { status: "running" }),
    thread(PC, "old-solo"),
  ];
}

const labels = (id: string) => (id === MAC ? "MacBook" : "devbox");

function overlaps(a: AgentRect, b: AgentRect) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

describe("buildAgentForest", () => {
  it("joins a three-tier tree across machines", () => {
    const forest = buildAgentForest(threeTiers());
    expect(forest.trees).toEqual([agentKey(MAC, "director")]);
    const director = forest.nodes.get(agentKey(MAC, "director"))!;
    expect(director.childKeys).toEqual([agentKey(PC, "lead-a"), agentKey(PC, "lead-b")]);
    expect(director.descendantCount).toBe(5);
    expect(director.activeDescendantCount).toBe(2);

    const leadA = forest.nodes.get(agentKey(PC, "lead-a"))!;
    expect(leadA.crossMachine).toBe(true);
    expect(leadA.tier).toBe(1);
    expect(leadA.childKeys).toHaveLength(2);
    const builder = forest.nodes.get(agentKey(PC, "builder-1"))!;
    expect(builder.crossMachine).toBe(false);
    expect(builder.tier).toBe(2);
    // Delegated on the same machine: a link, not a cross-machine one.
    expect(forest.nodes.get(agentKey(PC, "judge"))!.crossMachine).toBe(false);
    expect(forest.nodes.get(agentKey(PC, "lead-b"))!.branchActive).toBe(false);
  });

  it("puts childless threads in the standalone band, active first", () => {
    const forest = buildAgentForest(threeTiers());
    expect(forest.standalone).toEqual([agentKey(MAC, "solo"), agentKey(PC, "old-solo")]);
  });

  it("puts trees with live work first", () => {
    const forest = buildAgentForest([
      thread(MAC, "idle-root"),
      thread(MAC, "idle-child", { parentThreadId: "idle-root" }),
      thread(MAC, "busy-root"),
      thread(MAC, "busy-child", { parentThreadId: "busy-root", status: "running" }),
    ]);
    expect(forest.trees).toEqual([agentKey(MAC, "busy-root"), agentKey(MAC, "idle-root")]);
  });

  it("draws a parent on a machine not connected here from what the child knows", () => {
    const forest = buildAgentForest([thread(PC, "lead", from(MAC, "gone"))]);
    const ghost = forest.nodes.get(agentKey(MAC, "gone"))!;
    expect(ghost.ghost).toBe(true);
    expect(ghost.title).toBe("gone");
    expect(forest.trees).toEqual([agentKey(MAC, "gone")]);
  });

  it("leaves a child whose same-machine parent is missing as a root", () => {
    const forest = buildAgentForest([thread(MAC, "orphan", { parentThreadId: "missing" })]);
    expect(forest.standalone).toEqual([agentKey(MAC, "orphan")]);
    expect(forest.nodes.size).toBe(1);
  });

  it("cuts a cycle instead of looping", () => {
    const forest = buildAgentForest([
      thread(MAC, "a", from(PC, "b")),
      thread(PC, "b", from(MAC, "a")),
      thread(MAC, "self", { parentThreadId: "self" }),
    ]);
    expect(forest.nodes.size).toBe(3);
    const roots = [...forest.trees, ...forest.standalone];
    expect(roots).toContain(agentKey(MAC, "self"));
    // Exactly one of the pair becomes the root, the other hangs under it.
    expect(roots.filter((key) => key !== agentKey(MAC, "self"))).toHaveLength(1);
  });
});

describe("filterAgentForest", () => {
  const forest = buildAgentForest(threeTiers());
  const base = { scope: "all" as const, environmentId: null, query: "", machineLabel: labels };

  it("keeps only live work when active", () => {
    const shown = filterAgentForest(forest, { ...base, scope: "active" });
    expect(shown.trees).toEqual([agentKey(MAC, "director")]);
    expect(shown.standalone).toEqual([agentKey(MAC, "solo")]);
  });

  it("keeps a whole tree that touches the machine", () => {
    const shown = filterAgentForest(forest, { ...base, environmentId: PC });
    expect(shown.trees).toEqual([agentKey(MAC, "director")]);
    expect(shown.standalone).toEqual([agentKey(PC, "old-solo")]);
  });

  it("finds by title, model and machine name", () => {
    const byTitle = filterAgentForest(forest, { ...base, query: "judge" });
    expect(byTitle.trees).toEqual([agentKey(MAC, "director")]);
    expect(byTitle.standalone).toEqual([]);
    expect([...byTitle.matches!]).toEqual([agentKey(PC, "judge")]);

    const byMachine = filterAgentForest(forest, { ...base, query: "macbook solo" });
    expect([...byMachine.matches!]).toEqual([agentKey(MAC, "solo")]);
    expect(byMachine.trees).toEqual([]);

    expect(filterAgentForest(forest, { ...base, query: "nothing-like-it" }).trees).toEqual([]);
  });
});

describe("layoutAgentForest", () => {
  it("lays every card out without overlap, parents above children", () => {
    const forest = buildAgentForest(threeTiers());
    const layout = layoutAgentForest(forest, forest, new Set());
    const rects = [...layout.cards.entries()];
    expect(rects).toHaveLength(forest.nodes.size);
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        expect(overlaps(rects[i]![1], rects[j]![1]), `${rects[i]![0]} / ${rects[j]![0]}`).toBe(
          false,
        );
      }
    }
    for (const edge of layout.edges) {
      expect(layout.cards.get(edge.from)!.y).toBeLessThan(layout.cards.get(edge.to)!.y);
    }
    expect(layout.edges).toHaveLength(5);
    expect(layout.edges.filter((edge) => edge.crossMachine)).toHaveLength(2);
    expect(layout.band).not.toBeNull();
    for (const rect of layout.cards.values()) {
      expect(rect.x + rect.width).toBeLessThanOrEqual(layout.width);
      expect(rect.y + rect.height).toBeLessThanOrEqual(layout.height);
    }
  });

  it("keeps wide sibling rows apart", () => {
    const threads = [thread(MAC, "root")];
    for (let lead = 0; lead < 4; lead += 1) {
      threads.push(thread(MAC, `lead-${lead}`, { parentThreadId: "root" }));
      for (let worker = 0; worker < 5; worker += 1) {
        threads.push(thread(MAC, `w-${lead}-${worker}`, { parentThreadId: `lead-${lead}` }));
      }
    }
    const forest = buildAgentForest(threads);
    const layout = layoutAgentForest(forest, forest, new Set());
    const rects = [...layout.cards.values()];
    expect(rects).toHaveLength(25);
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        expect(overlaps(rects[i]!, rects[j]!)).toBe(false);
      }
    }
  });

  it("hides what a collapsed card holds", () => {
    const forest = buildAgentForest(threeTiers());
    const collapsed = new Set([agentKey(PC, "lead-a")]);
    const layout = layoutAgentForest(forest, forest, collapsed);
    expect(layout.cards.has(agentKey(PC, "builder-1"))).toBe(false);
    expect(layout.cards.has(agentKey(PC, "lead-a"))).toBe(true);
    expect(agentListRows(forest, forest, collapsed).map((row) => row.node.threadId)).toEqual([
      "director",
      "lead-a",
      "lead-b",
      "judge",
      "solo",
      "old-solo",
    ]);
  });
});

describe("agentStatusOf", () => {
  const idle = {
    runtime: null,
    remoteWorking: false,
    blockedOnThreadWait: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingBackgroundTasks: [],
    latestRun: null,
  };
  const runtime = (status: "running" | "waiting" | "failed" | "completed") =>
    ({ status }) as unknown as typeof idle.runtime;

  it("reads the four states", () => {
    expect(agentStatusOf(idle)).toBe("done");
    expect(agentStatusOf({ ...idle, runtime: runtime("running") })).toBe("running");
    expect(agentStatusOf({ ...idle, remoteWorking: true })).toBe("running");
    expect(agentStatusOf({ ...idle, runtime: runtime("waiting") })).toBe("waiting");
    expect(agentStatusOf({ ...idle, runtime: runtime("running"), blockedOnThreadWait: true })).toBe(
      "waiting",
    );
    expect(agentStatusOf({ ...idle, hasPendingApprovals: true })).toBe("waiting");
    expect(agentStatusOf({ ...idle, runtime: runtime("failed") })).toBe("failed");
    expect(agentStatusOf({ ...idle, runtime: runtime("completed") })).toBe("done");
  });

  it("excludes side chats, archived, and deleted threads identically in the map and sidebar count", () => {
    const envId = EnvironmentId.make(MAC);
    const projectId = ProjectId.make("project-1");
    const codex = ProviderInstanceId.make("codex");
    const now = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
    const makeShell = (
      id: string,
      opts: {
        readonly status?: "running" | "completed";
        readonly sideChat?: boolean;
        readonly archived?: boolean;
        readonly deleted?: boolean;
      } = {},
    ) => {
      const threadId = ThreadId.make(id);
      const status = opts.status ?? "running";
      return scopeThreadShell(envId, {
        id: threadId,
        projectId,
        title: id,
        providerInstanceId: codex,
        modelSelection: { instanceId: codex, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          rootThreadId: threadId,
          parentThreadId: null,
          relationshipToParent: null,
          ...(opts.sideChat ? { sideChat: true } : {}),
        },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        latestRunId: RunId.make(`${id}-run`),
        activeRunId: status === "running" ? RunId.make(`${id}-run`) : null,
        status,
        pendingRuntimeRequest: null,
        latestVisibleMessage: null,
        latestUserMessageAt: now,
        hasActionableProposedPlan: false,
        itemCount: 1,
        visibleItemCount: 1,
        createdAt: now,
        updatedAt: now,
        archivedAt: opts.archived ? now : null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: now,
        deletedAt: opts.deleted ? now : null,
      });
    };

    const shells = [
      makeShell("running-root"),
      makeShell("running-side-chat", { sideChat: true }),
      makeShell("archived-running", { archived: true }),
      makeShell("deleted-running", { deleted: true }),
      makeShell("done-root", { status: "completed" }),
    ];

    expect(shells.filter(isMapAgentShell).map((shell) => shell.id)).toEqual([
      ThreadId.make("running-root"),
      ThreadId.make("done-root"),
    ]);
    const mapInputs = shells.flatMap((shell) => agentThreadInput(shell, "Codex") ?? []);
    expect(mapInputs.map((entry) => entry.threadId)).toEqual(["running-root", "done-root"]);
    expect(countRunningMapAgents(shells)).toBe(
      mapInputs.filter((entry) => entry.status === "running").length,
    );
    expect(countRunningMapAgents(shells)).toBe(1);
  });
});

describe("deep and cyclic chains", () => {
  it("builds, lays out and lists a 2,500-deep chain without recursion", () => {
    const depth = 2_500;
    const chain = Array.from({ length: depth }, (_, index) =>
      thread(PC, `agent-${index}`, index === 0 ? {} : { parentThreadId: `agent-${index - 1}` }),
    );
    const forest = buildAgentForest(chain);
    const root = forest.nodes.get(agentKey(PC, "agent-0"))!;
    expect(root.descendantCount).toBe(depth - 1);
    expect(forest.nodes.get(agentKey(PC, `agent-${depth - 1}`))!.tier).toBe(depth - 1);
    expect(forest.trees).toEqual([root.key]);

    const shown = filterAgentForest(forest, {
      scope: "all",
      environmentId: null,
      query: "",
      machineLabel: labels,
    });
    const layout = layoutAgentForest(forest, shown, new Set());
    expect(layout.cards.size).toBe(depth);
    expect(layout.edges).toHaveLength(depth - 1);
    const rows = agentListRows(forest, shown, new Set());
    expect(rows.map((row) => row.level)).toEqual(Array.from({ length: depth }, (_, i) => i));
  });

  it("breaks a cycle at its first-listed member and keeps the tail that leads into it", () => {
    const forest = buildAgentForest([
      thread(PC, "a", { parentThreadId: "c" }),
      thread(PC, "b", { parentThreadId: "a" }),
      thread(PC, "c", { parentThreadId: "b" }),
      thread(PC, "tail", { parentThreadId: "b" }),
    ]);
    expect(forest.trees).toEqual([agentKey(PC, "a")]);
    expect(forest.nodes.get(agentKey(PC, "a"))!.descendantCount).toBe(3);
    expect(forest.nodes.get(agentKey(PC, "tail"))!.parentKey).toBe(agentKey(PC, "b"));
  });
});
