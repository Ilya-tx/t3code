import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { AgentRoster } from "./AgentRoster";
import type { AgentChatMember } from "./types";

const ENV = EnvironmentId.make("env-laptop");

function member(id: string, name: string, overrides: Partial<AgentChatMember> = {}) {
  return {
    id,
    key: id,
    name,
    initials: name.slice(0, 2),
    tier: "helper",
    roleLabel: "Helper",
    model: "Review",
    hostLabel: "laptop",
    environmentId: ENV,
    threadId: ThreadId.make(`thread-${id}`),
    projectSlug: "api-service",
    status: "running",
    needsAttention: false,
    isContractor: false,
    isRemote: false,
    lastSyncAgoSec: 12,
    locks: [],
    ...overrides,
  } satisfies AgentChatMember;
}

const MEMBERS = [
  member("asker", "Asker", { status: "waiting", pendingUserInputQuestion: "Which port?" }),
  member("crashed", "Crashed", { status: "failed", latestError: "Out of memory" }),
  member("runner", "Runner", { branch: "feat/login", currentGoal: "Fix the login form" }),
  member("sleeper", "Sleeper", { status: "done" }),
  member("ghost", "Board Ghost", { environmentId: undefined, threadId: undefined }),
];

function roster(members: ReadonlyArray<AgentChatMember>) {
  const onOpenProfile = vi.fn<(memberId: string) => void>();
  const onOpenThread = vi.fn<(ref: { environmentId: string; threadId: string }) => void>();
  return {
    onOpenProfile,
    onOpenThread,
    ui: (
      <div className="flex h-[600px] w-[420px] flex-col">
        <AgentRoster members={members} onOpenProfile={onOpenProfile} onOpenThread={onOpenThread} />
      </div>
    ),
  };
}

it("keeps every unlinked worker reachable without adding a second paging control", async () => {
  const { ui, onOpenProfile } = roster([
    ...Array.from({ length: 61 }, (_, i) => member(`linked-${i}`, `Worker ${i}`)),
    ...Array.from({ length: 62 }, (_, i) =>
      member(`board-${i}`, `Guest ${i}`, { threadId: undefined }),
    ),
  ]);
  await using screen = await render(ui);
  expect(screen.container.querySelectorAll("[data-worker]")).toHaveLength(120);
  await userEvent.click(screen.getByRole("button", { name: "Show 3 more" }));
  await expect.poll(() => screen.container.querySelectorAll("[data-worker]").length).toBe(123);
  await userEvent.click(screen.getByRole("button", { name: /^Guest 61/ }));
  expect(onOpenProfile).toHaveBeenCalledWith("board-61");
});

it("groups workers under quiet status headings with no pills, links or per-row status", async () => {
  const { ui, onOpenProfile, onOpenThread } = roster(MEMBERS);
  await using screen = await render(ui);

  const headings = [...screen.container.querySelectorAll("[data-roster-group] h3")].map(
    (heading) => heading.textContent,
  );
  expect(headings).toEqual([
    "Needs you1",
    "Failed1",
    "Running1",
    "Idle1",
    "Not linked to a thread1",
  ]);
  await expect
    .element(screen.getByRole("list", { name: "Needs you" }).getByText("Which port?"))
    .toBeVisible();
  await expect
    .element(screen.getByRole("list", { name: "Not linked to a thread" }).getByText("Board Ghost"))
    .toBeVisible();

  expect(screen.container.querySelector("[role=searchbox]")).toBeNull();
  expect(screen.container.querySelector("[role=group]")).toBeNull();
  expect(screen.container.querySelectorAll("button:not([data-worker-open])")).toHaveLength(0);
  const runner = screen.getByRole("button", { name: /^Runner/ });
  expect(runner.element().textContent).not.toMatch(/Running|Idle|Failed|Needs you/);
  await expect.element(runner).toHaveAttribute("aria-keyshortcuts", "Shift+Enter");

  await userEvent.click(runner);
  expect(onOpenProfile).toHaveBeenLastCalledWith("runner");
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(screen.getByRole("button", { name: /^Sleeper/ })).toHaveFocus();
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  expect(onOpenThread).toHaveBeenLastCalledWith({
    environmentId: ENV,
    threadId: ThreadId.make("thread-sleeper"),
  });
  expect(onOpenProfile).toHaveBeenCalledTimes(1);
});

it("searches a long roster with slash, by name, branch or status, and keeps the query", async () => {
  const many = [
    ...MEMBERS,
    ...Array.from({ length: 70 }, (_, index) =>
      member(`idle-${index}`, `Idle ${String(index).padStart(2, "0")}`, { status: "done" }),
    ),
  ];
  const { ui, onOpenProfile } = roster(many);
  await using screen = await render(ui);
  const rows = () => screen.container.querySelectorAll("[data-worker]").length;
  expect(rows()).toBe(61);

  await userEvent.click(screen.getByRole("button", { name: /^Runner/ }));
  await userEvent.keyboard("/");
  const search = screen.getByRole("searchbox", { name: "Search workers" });
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("feat/login");
  await expect.poll(rows).toBe(1);

  await userEvent.fill(search, "failed");
  await expect.poll(rows).toBe(1);
  await userEvent.keyboard("{Enter}");
  expect(onOpenProfile).toHaveBeenLastCalledWith("crashed");

  await screen.rerender(roster(many.slice(0, 4)).ui);
  await expect
    .element(screen.getByRole("searchbox", { name: "Search workers" }))
    .toHaveValue("failed");
  await userEvent.fill(screen.getByRole("searchbox", { name: "Search workers" }), "nobody");
  await expect.element(screen.getByText("No workers match")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
  await expect.poll(rows).toBe(4);
});
