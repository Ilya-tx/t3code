import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type { ReactNode } from "react";
import { describe, expect, it } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { fakeCommand } from "../fakeCommand.testkit";
import { ScheduledTaskMemoryBadge } from "./ScheduledTaskMemoryBadge";

const environmentId = EnvironmentId.make("environment:memory");

class FakeRpcError extends Schema.TaggedError<FakeRpcError>()("FakeRpcError", {}) {}

const renderBadge = (ui: ReactNode) =>
  render(<AppAtomRegistryProvider>{ui}</AppAtomRegistryProvider>, { router: false });

describe("ScheduledTaskMemoryBadge", () => {
  it("badges each listed task's own memory, whatever its schedule", async () => {
    const taskIds = ["task:webhook", "task:interval"].map((id) => ScheduledTaskId.make(id));
    const readJobMemory = fakeCommand((input: { readonly taskId: ScheduledTaskId }) =>
      Effect.succeed({
        taskId: input.taskId,
        contentMd: "last delivery: ok",
        byteLen: 1_024,
        maxBytes: 32_768,
        updatedAt: "2026-12-16T12:00:00.000Z",
      }),
    );
    const commands = { readJobMemory: readJobMemory.command };
    await using screen = await renderBadge(
      <>
        {taskIds.map((id) => (
          <ScheduledTaskMemoryBadge
            key={id}
            environmentId={environmentId}
            task={{ id }}
            commands={commands}
          />
        ))}
      </>,
    );

    await expect.poll(() => screen.getByText(/^Memory .+ of .+/).elements()).toHaveLength(2);
    expect(readJobMemory.calls).toEqual(
      taskIds.map((taskId) => ({ environmentId, input: { taskId, metadataOnly: true } })),
    );
  });

  it("drops a memory badge when its environment or permission changes", async () => {
    const taskId = ScheduledTaskId.make("task:webhook");
    const otherEnvironmentId = EnvironmentId.make("environment:phase2-other");
    const mayRead = Atom.make(true).pipe(Atom.keepAlive);
    let answer = true;
    const readJobMemory = fakeCommand(
      (input: { readonly taskId: ScheduledTaskId }) =>
        answer
          ? Effect.succeed({
              taskId: input.taskId,
              contentMd: "last delivery: ok",
              byteLen: 1_024,
              maxBytes: 32_768,
              updatedAt: "2026-12-16T12:00:00.000Z",
            })
          : Effect.fail(new FakeRpcError()),
      mayRead,
    );
    const badge = (target: EnvironmentId) => (
      <ScheduledTaskMemoryBadge
        environmentId={target}
        task={{ id: taskId }}
        commands={{ readJobMemory: readJobMemory.command }}
      />
    );
    await using screen = await renderBadge(badge(environmentId));
    await expect.element(screen.getByText(/^Memory .+ of .+/)).toBeVisible();
    answer = false;

    // The same task id in another environment must not inherit this one's memory.
    await screen.rerender(
      <AppAtomRegistryProvider>{badge(otherEnvironmentId)}</AppAtomRegistryProvider>,
    );
    await expect.poll(() => readJobMemory.calls).toHaveLength(2);
    expect(screen.container.textContent).toBe("");

    await screen.rerender(
      <AppAtomRegistryProvider>{badge(environmentId)}</AppAtomRegistryProvider>,
    );
    await expect.poll(() => readJobMemory.calls).toHaveLength(3);
    await act(() => appAtomRegistry.set(mayRead, false));
    await act(() => appAtomRegistry.set(mayRead, true));
    await expect.poll(() => readJobMemory.calls).toHaveLength(4);
    expect(screen.container.textContent).toBe("");
  });

  it("hides a task's memory badge without read permission", async () => {
    const readJobMemory = fakeCommand(() => Effect.fail(new FakeRpcError()), Atom.make(false));
    await using screen = await renderBadge(
      <ScheduledTaskMemoryBadge
        environmentId={environmentId}
        task={{ id: ScheduledTaskId.make("task:webhook") }}
        commands={{ readJobMemory: readJobMemory.command }}
      />,
    );
    expect(screen.container.textContent).toBe("");
    expect(readJobMemory.calls).toHaveLength(0);
  });
});
