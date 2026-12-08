import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { AgentsMapView, type AgentsMapMachine } from "./AgentsMap";
import type { AgentThreadInput } from "./agentsMap/agentsMap.logic";

const MAC = "env-mac";
const PC = "env-pc";

const machines: ReadonlyArray<AgentsMapMachine> = [
  { environmentId: MAC, label: "MacBook", kind: "laptop", remote: false },
  { environmentId: PC, label: "devbox", kind: "server", remote: true },
];

let clock = 0;
function thread(
  environmentId: string,
  threadId: string,
  title: string,
  overrides: Partial<AgentThreadInput> = {},
): AgentThreadInput {
  clock += 1;
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString();
  return {
    environmentId,
    threadId,
    title,
    model: "Opus 5.5",
    status: "done",
    parentThreadId: null,
    delegatedFrom: null,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

const delegated = (environmentId: string, threadId: string) => ({
  delegatedFrom: { environmentId, threadId, title: threadId },
});

const threads = [
  thread(MAC, "director", "Ship the release", { status: "waiting", model: "Neon" }),
  thread(PC, "lead", "Build the release notes", {
    ...delegated(MAC, "director"),
    status: "running",
  }),
  thread(PC, "builder", "Write the changelog", { parentThreadId: "lead", status: "running" }),
  thread(PC, "judge", "Audit the changelog", {
    parentThreadId: "lead",
    status: "failed",
    model: "GPT-6.2 Sol",
  }),
  thread(MAC, "solo", "Fix the flaky test", { status: "running" }),
  thread(MAC, "old", "Old idea"),
];

function Map({ onOpen }: { onOpen: (environmentId: string, threadId: string) => void }) {
  return (
    <div style={{ width: 1200, height: 800, display: "flex" }}>
      <AgentsMapView threads={threads} machines={machines} onOpen={onOpen} />
    </div>
  );
}

const card = (screen: { container: HTMLElement }, title: string) =>
  screen.container.querySelector<HTMLButtonElement>(
    `[data-agents-canvas] button[aria-label^="${title},"]`,
  );

describe("AgentsMapView", () => {
  it("draws the org chart with live status, model, machine and counts", async () => {
    await using screen = await render(<Map onOpen={vi.fn()} />);
    await expect.poll(() => card(screen, "Ship the release")).not.toBeNull();
    const director = card(screen, "Ship the release")!;
    expect(director.dataset.status).toBe("waiting");
    expect(director.textContent).toContain("Neon");
    expect(director.textContent).toContain("MacBook");
    expect(director.textContent).toContain("3 agents · 2 active");
    expect(card(screen, "Write the changelog")!.dataset.status).toBe("running");
    expect(card(screen, "Audit the changelog")!.dataset.status).toBe("failed");
    expect(card(screen, "Audit the changelog")!.textContent).toContain("devbox");
    // Active by default: the idle standalone thread waits for All.
    expect(card(screen, "Old idea")).toBeNull();
    expect(screen.container.textContent).toContain("Standalone");

    const lines = screen.container.querySelectorAll("[data-agents-canvas] svg path[data-edge]");
    expect(lines).toHaveLength(3);
    const dashed = [...lines].filter((line) => line.getAttribute("stroke-dasharray") !== null);
    expect(dashed).toHaveLength(1);
    expect(dashed[0]!.getAttribute("data-edge")).toBe("active");
    await expect.element(screen.getByText("5 agents, 4 active, 3 links")).toBeVisible();
    await expect.element(screen.getByText("Cross-machine link")).toBeVisible();
  });

  it("opens a thread on any machine with one click", async () => {
    const onOpen = vi.fn();
    await using screen = await render(<Map onOpen={onOpen} />);
    await expect.poll(() => card(screen, "Audit the changelog")).not.toBeNull();
    await userEvent.click(card(screen, "Audit the changelog")!);
    expect(onOpen).toHaveBeenCalledWith(PC, "judge");
  });

  it("searches, filters by scope and machine, and collapses a branch", async () => {
    await using screen = await render(<Map onOpen={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "All", exact: true }));
    await expect.poll(() => card(screen, "Old idea")).not.toBeNull();

    await userEvent.fill(screen.getByRole("searchbox"), "changelog");
    await expect.poll(() => card(screen, "Fix the flaky test")).toBeNull();
    expect(card(screen, "Ship the release")).not.toBeNull();
    expect(card(screen, "Ship the release")!.parentElement!.className).toContain("opacity-40");
    expect(card(screen, "Audit the changelog")!.parentElement!.className).not.toContain(
      "opacity-40",
    );
    await userEvent.fill(screen.getByRole("searchbox"), "");

    await userEvent.click(screen.getByRole("button", { name: "devbox", exact: true }));
    await expect.poll(() => card(screen, "Old idea")).toBeNull();
    expect(card(screen, "Ship the release")).not.toBeNull();

    await userEvent.click(
      screen.getByRole("button", { name: "Hide agents under Build the release notes" }),
    );
    await expect.poll(() => card(screen, "Write the changelog")).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Show agents under Build the release notes" }),
    );
    await expect.poll(() => card(screen, "Write the changelog")).not.toBeNull();
  });

  it("shows the same tree as an indented list", async () => {
    const onOpen = vi.fn();
    await using screen = await render(<Map onOpen={onOpen} />);
    await userEvent.click(screen.getByRole("button", { name: "List", exact: true }));
    const list = screen.getByRole("list", { name: "Agents" });
    await expect.element(list).toBeVisible();
    expect(screen.container.querySelector("[data-agents-canvas]")).toBeNull();
    const rows = [...list.element().querySelectorAll("li")];
    expect(rows.map((row) => row.style.paddingLeft)).toEqual([
      "0px",
      "20px",
      "40px",
      "40px",
      "0px",
    ]);
    await userEvent.click(list.getByRole("button", { name: /^Write the changelog,/ }));
    expect(onOpen).toHaveBeenCalledWith(PC, "builder");
  });

  it("keeps a held pan and zoom while agents join, until Fit", async () => {
    const view = (shown: ReadonlyArray<AgentThreadInput>) => (
      <div style={{ width: 1200, height: 800, display: "flex" }}>
        <AgentsMapView threads={shown} machines={machines} onOpen={vi.fn()} />
      </div>
    );
    const transform = () =>
      screen.container.querySelector<HTMLElement>("[data-agents-scene]")?.style.transform;
    await using screen = await render(view(threads));
    await expect.poll(transform).toBeTruthy();
    const fitted = transform();
    // Tests load no app stylesheet, so the unclipped scene covers the footer: click the button itself.
    const press = async (name: string) =>
      (screen.getByRole("button", { name }).element() as HTMLButtonElement).click();
    await press("Zoom in");
    await expect.poll(transform).not.toBe(fitted);
    const zoomed = transform();

    const helper = thread(PC, "helper", "Check the links", {
      parentThreadId: "lead",
      status: "running",
    });
    await screen.rerender(view([...threads, helper]));
    await expect.poll(() => card(screen, "Check the links")).not.toBeNull();
    expect(transform()).toBe(zoomed);

    await press("Fit the map to view");
    await expect.poll(transform).not.toBe(zoomed);
    await expect
      .element(screen.getByRole("button", { name: "Fit the map to view" }))
      .toBeDisabled();
  });

  it("falls back to all machines when the filtered machine's last thread goes", async () => {
    const BOX = "env-box";
    const three: ReadonlyArray<AgentsMapMachine> = [
      ...machines,
      { environmentId: BOX, label: "buildbox", kind: "server", remote: true },
    ];
    const boxThread = thread(BOX, "box-job", "Nightly build", { status: "running" });
    const view = (shown: ReadonlyArray<AgentThreadInput>) => (
      <div style={{ width: 1200, height: 800, display: "flex" }}>
        <AgentsMapView threads={shown} machines={three} onOpen={vi.fn()} />
      </div>
    );
    await using screen = await render(view([...threads, boxThread]));
    await userEvent.click(screen.getByRole("button", { name: "buildbox", exact: true }));
    await expect.poll(() => card(screen, "Fix the flaky test")).toBeNull();
    expect(card(screen, "Nightly build")).not.toBeNull();

    // Archived: its machine leaves the filter, and the map shows every machine again.
    await screen.rerender(view(threads));
    await expect.poll(() => card(screen, "Fix the flaky test")).not.toBeNull();
    expect(
      screen.getByRole("button", { name: "All machines", exact: true }).element().ariaPressed,
    ).toBe("true");

    // Filtering to the only machine left still offers the way back.
    await userEvent.click(screen.getByRole("button", { name: "devbox", exact: true }));
    await screen.rerender(view(threads.filter((entry) => entry.environmentId === PC)));
    await expect
      .element(screen.getByRole("button", { name: "All machines", exact: true }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "All machines", exact: true }));
    await expect.poll(() => card(screen, "Build the release notes")).not.toBeNull();
  });
});
