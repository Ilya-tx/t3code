import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { AgentsMapSidebarButtonView } from "./AgentsMapSidebarButton";

const button = (running: number) => (
  <SidebarProvider>
    <AgentsMapSidebarButtonView running={running} />
  </SidebarProvider>
);

describe("AgentsMapSidebarButton", () => {
  it("shows a live dot while agents run and opens the map", async () => {
    await using screen = await render(button(2));
    const open = screen.getByRole("button", { name: "Agents map (2 running)" });
    await expect.element(open).toHaveAttribute("data-active", "false");
    await expect.element(screen.getByTestId("agents-running-dot")).toBeInTheDocument();
    await userEvent.click(open);
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/agents");
    await expect.element(open).toHaveAttribute("data-active", "true");
  });

  it("has no dot when nothing runs", async () => {
    await using screen = await render(button(0), { router: "/agents" });
    await expect
      .element(screen.getByRole("button", { name: "Agents map" }))
      .toHaveAttribute("aria-current", "page");
    await expect.element(screen.getByTestId("agents-running-dot")).not.toBeInTheDocument();
  });
});
