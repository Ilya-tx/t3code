import * as AsyncResult from "effect/reactivity/AsyncResult";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { resetConfirmDialogForTests } from "~/confirmDialog";
import { render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { AgentQueueView, type AgentQueueCommands, type AgentQueueWorkflow } from "./AgentQueue";

const environmentId = EnvironmentId.make("environment:host-a");
const otherEnvironmentId = EnvironmentId.make("environment:host-b");
const threadId = ThreadId.make("thread:agent-a");
const otherThreadId = ThreadId.make("thread:agent-b");
const activeRunId = RunId.make("run:active");

type QueuedEntry = AgentQueueWorkflow["queuedRuns"][number];

function entry(id: string, text: string, overrides: Partial<QueuedEntry> = {}): QueuedEntry {
  return {
    run: { id: RunId.make(id) },
    text,
    stopBlocksPromotion: false,
    startsOwnTurn: false,
    ...overrides,
  };
}

function workflow(overrides: Partial<AgentQueueWorkflow> = {}): AgentQueueWorkflow {
  return {
    activeRun: { id: activeRunId },
    queuedRuns: [],
    isHeld: false,
    canSendNow: false,
    canPromoteToSteer: true,
    promoteSkipsCompaction: false,
    ...overrides,
  };
}

function setup() {
  resetConfirmDialogForTests();
  const succeed = async () => AsyncResult.success({ sequence: 1 });
  return {
    promote: vi.fn<AgentQueueCommands["promote"]>(succeed),
    resume: vi.fn<AgentQueueCommands["resume"]>(succeed),
    cancel: vi.fn<AgentQueueCommands["cancel"]>(succeed),
  };
}

function queueView(
  commands: AgentQueueCommands,
  props: Partial<Parameters<typeof AgentQueueView>[0]> = {},
) {
  return (
    <>
      <ConfirmDialogHost />
      <AgentQueueView
        environmentId={environmentId}
        threadId={threadId}
        workflow={workflow()}
        runResumePending={false}
        connected
        canOperate
        commands={commands}
        {...props}
      />
    </>
  );
}

it("renders nothing when the agent has no queued work and is not paused", async () => {
  const commands = setup();
  await using screen = await render(queueView(commands));
  expect(screen.container.querySelector("[data-agent-queue]")).toBeNull();
});

it("shows the queue in order as short previews and sends the chosen message into the active run", async () => {
  const commands = setup();
  await using _screen = await render(
    queueView(commands, {
      workflow: workflow({
        queuedRuns: [
          entry("run:one", "First follow up"),
          entry("run:two", "Second follow up\nwith a long second line"),
        ],
      }),
    }),
  );

  const rows = page.getByRole("listitem");
  await expect.element(rows.nth(0)).toHaveTextContent("1First follow up");
  await expect.element(rows.nth(1)).toHaveTextContent("2Second follow up");
  expect(rows.nth(1).element().textContent).not.toContain("second line");
  await expect.element(page.getByText("2 queued", { exact: true })).toBeVisible();
  expect(document.body.textContent).not.toContain("Paused");

  await page.getByRole("button", { name: "Send now: Second follow up" }).click();
  await vi.waitFor(() =>
    expect(commands.promote).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { threadId, queuedRunId: "run:two", targetRunId: activeRunId },
    }),
  );
  expect(commands.resume).not.toHaveBeenCalled();
});

it("starts the chosen message itself when the agent is idle", async () => {
  const commands = setup();
  await using _screen = await render(
    queueView(commands, {
      workflow: workflow({
        activeRun: null,
        canSendNow: true,
        canPromoteToSteer: false,
        queuedRuns: [entry("run:one", "First follow up")],
      }),
    }),
  );
  await page.getByRole("button", { name: "Send now: First follow up" }).click();
  await vi.waitFor(() =>
    expect(commands.resume).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { threadId, runId: "run:one" },
    }),
  );
});

it("shows a paused queue and resumes only that agent's queue", async () => {
  const commands = setup();
  await using _screen = await render(
    queueView(commands, {
      workflow: workflow({
        activeRun: null,
        isHeld: true,
        canSendNow: true,
        canPromoteToSteer: false,
        queuedRuns: [entry("run:one", "Held follow up")],
      }),
    }),
  );
  await expect.element(page.getByText("Paused", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Resume queue" }).click();
  await vi.waitFor(() =>
    expect(commands.resume).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { threadId },
    }),
  );
});

it("leaves an interrupted turn's resume to the agent's own thread", async () => {
  const commands = setup();
  await using _screen = await render(
    queueView(commands, {
      runResumePending: true,
      workflow: workflow({
        activeRun: null,
        isHeld: true,
        canSendNow: true,
        canPromoteToSteer: false,
        queuedRuns: [entry("run:one", "Held follow up")],
      }),
    }),
  );
  await expect.element(page.getByRole("button", { name: "Resume queue" })).toBeDisabled();
});

it("blocks sending past a requested stop but still allows removal", async () => {
  const commands = setup();
  await using _screen = await render(
    queueView(commands, {
      workflow: workflow({
        queuedRuns: [entry("run:one", "After the stop", { stopBlocksPromotion: true })],
      }),
    }),
  );
  await expect
    .element(page.getByRole("button", { name: "Send now: After the stop" }))
    .toBeDisabled();
  await expect
    .element(page.getByRole("button", { name: "Remove from queue: After the stop" }))
    .toBeEnabled();
});

it("removes a queued message only after confirmation", async () => {
  const commands = setup();
  await using _screen = await render(
    queueView(commands, {
      workflow: workflow({
        queuedRuns: [entry("run:one", "Drop me"), entry("run:two", "Keep me")],
      }),
    }),
  );
  const remove = page.getByRole("button", { name: "Remove from queue: Drop me" });

  await remove.click();
  await expect.element(page.getByText(/Remove .Drop me. from this agent's queue/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(page.getByText(/from this agent's queue/)).not.toBeInTheDocument();
  expect(commands.cancel).not.toHaveBeenCalled();

  await remove.click();
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await vi.waitFor(() =>
    expect(commands.cancel).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { threadId, runId: "run:one" },
    }),
  );
});

it("shows the queue read-only without the operate permission", async () => {
  const commands = setup();
  await using _screen = await render(
    queueView(commands, {
      canOperate: false,
      workflow: workflow({ isHeld: true, queuedRuns: [entry("run:one", "Read only")] }),
    }),
  );
  await expect.element(page.getByText("Read only", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Paused", { exact: true })).toBeVisible();
  expect(
    page.getByRole("button", { name: /Send now|Remove from queue|Resume queue/ }).all(),
  ).toEqual([]);
});

it("disables every action while the host is disconnected", async () => {
  const commands = setup();
  await using _screen = await render(
    queueView(commands, {
      connected: false,
      workflow: workflow({
        isHeld: true,
        activeRun: null,
        canSendNow: true,
        queuedRuns: [entry("run:one", "Offline")],
      }),
    }),
  );
  await expect.element(page.getByRole("button", { name: "Send now: Offline" })).toBeDisabled();
  await expect
    .element(page.getByRole("button", { name: "Remove from queue: Offline" }))
    .toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Resume queue" })).toBeDisabled();
});

it("keeps a send in flight with its agent and targets the newly selected host and thread", async () => {
  const commands = setup();
  let finishFirstSend = () => {};
  commands.promote.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishFirstSend = () => resolve(AsyncResult.success({ sequence: 1 }));
      }),
  );
  await using screen = await render(
    queueView(commands, {
      workflow: workflow({ queuedRuns: [entry("run:a", "Agent A work")] }),
    }),
  );
  await page.getByRole("button", { name: "Send now: Agent A work" }).click();
  await expect.element(page.getByRole("button", { name: "Send now: Agent A work" })).toBeDisabled();

  await screen.rerender(
    queueView(commands, {
      environmentId: otherEnvironmentId,
      threadId: otherThreadId,
      workflow: workflow({ queuedRuns: [entry("run:b", "Agent B work")] }),
    }),
  );
  await expect.element(page.getByText("Agent B work", { exact: true })).toBeVisible();
  expect(document.body.textContent).not.toContain("Agent A work");
  const sendB = page.getByRole("button", { name: "Send now: Agent B work" });
  await expect.element(sendB).toBeEnabled();
  await sendB.click();
  await vi.waitFor(() =>
    expect(commands.promote).toHaveBeenLastCalledWith({
      environmentId: otherEnvironmentId,
      input: { threadId: otherThreadId, queuedRunId: "run:b", targetRunId: activeRunId },
    }),
  );
  finishFirstSend();
  expect(commands.promote).toHaveBeenNthCalledWith(1, {
    environmentId,
    input: { threadId, queuedRunId: "run:a", targetRunId: activeRunId },
  });
});
