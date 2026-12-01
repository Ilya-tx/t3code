import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { AgentsMapSidebarButton } from "./AgentsMapSidebarButton";

const state = vi.hoisted(() => ({ shells: [] as Array<Record<string, unknown>> }));
vi.mock("~/state/entities", () => ({ useQuietThreadShells: () => state.shells }));

const shell = (status: "running" | "completed") => ({
  archivedAt: null,
  runtime: { status },
  remoteWorking: false,
  blockedOnThreadWait: false,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  pendingBackgroundTasks: [],
  latestRun: null,
});

const button = (
  <SidebarProvider>
    <AgentsMapSidebarButton />
  </SidebarProvider>
);

describe("AgentsMapSidebarButton", () => {
  it("shows a live dot while agents run and opens the map", async () => {
    state.shells = [shell("running"), shell("running"), shell("completed")];
    await using screen = await render(button);
    const open = screen.getByRole("button", { name: "Agents map (2 running)" });
    await expect.element(open).toHaveAttribute("data-active", "false");
    await expect.element(screen.getByTestId("agents-running-dot")).toBeInTheDocument();
    await userEvent.click(open);
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/agents");
    await expect.element(open).toHaveAttribute("data-active", "true");
  });

  it("has no dot when nothing runs", async () => {
    state.shells = [shell("completed")];
    await using screen = await render(button, { router: "/agents" });
    await expect
      .element(screen.getByRole("button", { name: "Agents map" }))
      .toHaveAttribute("aria-current", "page");
    await expect.element(screen.getByTestId("agents-running-dot")).not.toBeInTheDocument();
  });
});
