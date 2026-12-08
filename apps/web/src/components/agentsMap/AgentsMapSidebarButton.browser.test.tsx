import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { AgentsMapSidebarButton } from "./AgentsMapSidebarButton";

const state = vi.hoisted(() => ({ badges: { runningCount: 0, needsYouCount: 0 } }));
vi.mock("~/state/agentChat", () => ({ useAgentChatBadges: () => state.badges }));

const button = (
  <SidebarProvider>
    <AgentsMapSidebarButton />
  </SidebarProvider>
);

describe("AgentsMapSidebarButton", () => {
  it("shows a live dot while agents run and opens the agent chat", async () => {
    state.badges = { runningCount: 2, needsYouCount: 0 };
    await using screen = await render(button);
    const open = screen.getByRole("button", { name: "Agents map (2 running)" });
    await expect.element(open).toHaveAttribute("data-active", "false");
    await expect.element(screen.getByTestId("agents-running-dot")).toBeInTheDocument();
    await expect.element(screen.getByTestId("agents-needs-you-badge")).not.toBeInTheDocument();
    await userEvent.click(open);
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/agents");
    await expect.element(open).toHaveAttribute("data-active", "true");
  });

  it("counts agents that need you ahead of the running dot", async () => {
    state.badges = { runningCount: 0, needsYouCount: 3 };
    await using screen = await render(button);
    await expect
      .element(screen.getByRole("button", { name: "Agents map (3 need you)" }))
      .toBeInTheDocument();
    await expect.element(screen.getByTestId("agents-needs-you-badge")).toHaveTextContent("3");
    await expect.element(screen.getByTestId("agents-running-dot")).not.toBeInTheDocument();
  });

  it("caps the needs-you count and keeps the running dot beside it", async () => {
    state.badges = { runningCount: 1, needsYouCount: 12 };
    await using screen = await render(button);
    await expect
      .element(screen.getByRole("button", { name: "Agents map (12 need you, 1 running)" }))
      .toBeInTheDocument();
    await expect.element(screen.getByTestId("agents-needs-you-badge")).toHaveTextContent("9+");
    await expect.element(screen.getByTestId("agents-running-dot")).toBeInTheDocument();
  });

  it("has no dot or badge when nothing runs", async () => {
    state.badges = { runningCount: 0, needsYouCount: 0 };
    await using screen = await render(button, { router: "/agents" });
    await expect
      .element(screen.getByRole("button", { name: "Agents map" }))
      .toHaveAttribute("aria-current", "page");
    await expect.element(screen.getByTestId("agents-running-dot")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("agents-needs-you-badge")).not.toBeInTheDocument();
  });
});
