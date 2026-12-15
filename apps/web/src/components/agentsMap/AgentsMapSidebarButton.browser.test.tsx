import { RegistryContext } from "@effect/atom-react";
import {
  scopeThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { environmentThreadShells } from "~/state/threads";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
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
    pendingRuntimeRequest: null,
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
    await userEvent.click(open);
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/agents");
    await expect.element(open).toHaveAttribute("data-active", "true");
  });

  it("shows no running dot when only excluded threads such as side chats are running", async () => {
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
  });
});
