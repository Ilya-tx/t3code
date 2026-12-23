import { RegistryContext } from "@effect/atom-react";
import {
  scopeThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { environmentThreadShells } from "~/state/threads";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { countRunningMapAgents } from "./agentsMap.logic";
import { AgentsMapSidebarButton } from "./AgentsMapSidebarButton";

const ENVIRONMENT_ID = EnvironmentId.make("environment-agents-map");
const PROJECT_ID = ProjectId.make("project-agents-map");
const CODEX = ProviderInstanceId.make("codex");
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");

function makeShell(
  name: string,
  options: {
    readonly status?: "running" | "completed";
    readonly sideChat?: boolean;
    readonly parentThreadId?: ThreadId | null;
    readonly archived?: boolean;
    readonly deleted?: boolean;
    readonly pendingApproval?: boolean;
    readonly runningSubagentCount?: number;
  } = {},
): EnvironmentThreadShell {
  const id = ThreadId.make(name);
  const status = options.status ?? "completed";
  return scopeThreadShell(ENVIRONMENT_ID, {
    id,
    projectId: PROJECT_ID,
    title: `Thread ${name}`,
    providerInstanceId: CODEX,
    modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: options.parentThreadId ?? id,
      parentThreadId: options.parentThreadId ?? null,
      relationshipToParent: options.parentThreadId ? "subagent" : null,
      ...(options.sideChat ? { sideChat: true } : {}),
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make(`${name}-run-0`),
    activeRunId: status === "running" ? RunId.make(`${name}-run-0`) : null,
    status,
    runningSubagentCount: options.runningSubagentCount ?? 0,
    pendingRuntimeRequest: options.pendingApproval
      ? { id: RuntimeRequestId.make(`${name}-req`), kind: "command", createdAt: AT }
      : null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: 2,
    visibleItemCount: 2,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: options.archived ? AT : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: AT,
    deletedAt: options.deleted ? AT : null,
  });
}

function button(shells: ReadonlyArray<EnvironmentThreadShell>) {
  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(environmentThreadShells.quietThreadShellsAtom, shells)],
  });
  registry.mount(environmentThreadShells.quietThreadShellsAtom);
  return (
    <RegistryContext.Provider value={registry}>
      <SidebarProvider>
        <AgentsMapSidebarButton />
      </SidebarProvider>
    </RegistryContext.Provider>
  );
}

describe("AgentsMapSidebarButton", () => {
  it("counts only map-eligible running agents from a mixed set and opens the map", async () => {
    const root = makeShell("root", { status: "running" });
    const mixed = [
      root,
      makeShell("subagent", { status: "running", parentThreadId: root.id }),
      makeShell("side-chat", { status: "running", sideChat: true }),
      makeShell("archived-running", { status: "running", archived: true }),
      makeShell("deleted-running", { status: "running", deleted: true }),
      makeShell("done-agent", { status: "completed" }),
    ];
    await using screen = await render(button(mixed));
    const open = screen.getByRole("button", { name: "Agents map (2 running)" });
    await expect.element(open).toHaveAttribute("data-active", "false");
    await expect.element(screen.getByTestId("agents-running-dot")).toBeInTheDocument();
    await expect.element(screen.getByTestId("agents-needs-you-badge")).not.toBeInTheDocument();
    await userEvent.click(open);
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/agents");
    await expect.element(open).toHaveAttribute("data-active", "true");
  });

  it("counts agents that need you ahead of the running dot", async () => {
    const waiting = [
      makeShell("need-1", { pendingApproval: true }),
      makeShell("need-2", { pendingApproval: true }),
      makeShell("need-3", { pendingApproval: true }),
    ];
    await using screen = await render(button(waiting));
    await expect
      .element(screen.getByRole("button", { name: "Agents map (3 need you)" }))
      .toBeInTheDocument();
    await expect.element(screen.getByTestId("agents-needs-you-badge")).toHaveTextContent("3");
    await expect.element(screen.getByTestId("agents-running-dot")).not.toBeInTheDocument();
  });

  it("caps the needs-you count and keeps the running dot beside it", async () => {
    const mixed = [
      ...Array.from({ length: 12 }, (_, index) =>
        makeShell(`need-${index}`, { pendingApproval: true }),
      ),
      makeShell("active-1", { status: "running" }),
    ];
    await using screen = await render(button(mixed));
    await expect
      .element(screen.getByRole("button", { name: "Agents map (12 need you, 1 running)" }))
      .toBeInTheDocument();
    await expect.element(screen.getByTestId("agents-needs-you-badge")).toHaveTextContent("9+");
    await expect.element(screen.getByTestId("agents-running-dot")).toBeInTheDocument();
  });

  it("shows no running dot or badge when only excluded threads such as side chats are running", async () => {
    const excluded = [
      makeShell("side-chat", { status: "running", sideChat: true }),
      makeShell("deleted-running", { status: "running", deleted: true }),
      makeShell("done-agent", { status: "completed" }),
    ];
    await using screen = await render(button(excluded), { router: "/agents" });
    await expect
      .element(screen.getByRole("button", { name: "Agents map" }))
      .toHaveAttribute("aria-current", "page");
    await expect.element(screen.getByTestId("agents-running-dot")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("agents-needs-you-badge")).not.toBeInTheDocument();
  });
});

it("P2 sidebar counts one running child under a completed parent", async () => {
  const parent = makeShell("parent", { runningSubagentCount: 1 });
  const shells = [parent, makeShell("worker", { status: "running", parentThreadId: parent.id })];
  expect(countRunningMapAgents(shells)).toBe(1);
  await using screen = await render(button(shells));
  const label = screen
    .getByRole("button", { name: /Agents map/ })
    .element()
    .getAttribute("aria-label");
  expect(label).toBe("Agents map (1 running)");
});
