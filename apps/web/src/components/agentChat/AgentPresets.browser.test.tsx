import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { useAgentProfileStore, type AgentProfileScope } from "../../agentProfileStore";
import { render } from "../../../test/render";
import { AgentPresets } from "./AgentPresets";

// Each test owns its project, cleared first, so the real persisted store never leaks between tests.
function freshScope(name: string): AgentProfileScope {
  const scope = {
    environmentId: EnvironmentId.make("environment:presets-test"),
    projectId: ProjectId.make(`project:${name}`),
  };
  const store = useAgentProfileStore.getState();
  for (const profile of store.getProfiles(scope)) store.removeProfile(scope, profile.id);
  return scope;
}

function storedProfiles(scope: AgentProfileScope) {
  return useAgentProfileStore.getState().getProfiles(scope);
}

it("creates a preset and inserts its instructions, adding notes only when chosen", async () => {
  const scope = freshScope("create");
  const onInsert = vi.fn<(text: string) => void>();
  await using screen = await render(
    <AgentPresets scope={scope} disabled={false} onInsert={onInsert} />,
  );

  await expect.element(screen.getByText("No presets yet.")).toBeVisible();
  await expect.element(screen.getByText(/on this device for this project/)).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "New preset" }));
  await userEvent.fill(screen.getByRole("textbox", { name: "Preset name" }), "Reviewer");
  await userEvent.fill(
    screen.getByRole("textbox", { name: "Instructions" }),
    "Review the diff and list risks.",
  );
  await userEvent.fill(screen.getByRole("textbox", { name: /Project notes/ }), "Uses pnpm.");
  await userEvent.click(screen.getByRole("button", { name: "Save preset" }));

  await expect.element(screen.getByRole("button", { name: "Reviewer" })).toBeVisible();
  expect(storedProfiles(scope)).toEqual([
    expect.objectContaining({
      name: "Reviewer",
      instructions: "Review the diff and list risks.",
      notes: "Uses pnpm.",
    }),
  ]);

  await expect
    .element(screen.getByRole("button", { name: "Reviewer" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Review the diff and list risks.")).toBeVisible();
  const includeNotes = screen.getByRole("checkbox", { name: "Include project notes" });
  await expect.element(includeNotes).not.toBeChecked();

  await userEvent.click(screen.getByRole("button", { name: "Insert in draft" }));
  expect(onInsert).toHaveBeenLastCalledWith("Review the diff and list risks.");

  await userEvent.click(includeNotes);
  await userEvent.click(screen.getByRole("button", { name: "Insert in draft" }));
  expect(onInsert).toHaveBeenLastCalledWith("Review the diff and list risks.\n\nUses pnpm.");
  expect(onInsert).toHaveBeenCalledTimes(2);
});

it("edits, backs out of delete, then deletes after confirming", async () => {
  const scope = freshScope("edit");
  const saved = useAgentProfileStore
    .getState()
    .saveProfile(scope, { name: "Fixer", instructions: "Fix the failing test.", notes: "" });
  expect(saved).not.toBeNull();
  await using screen = await render(
    <AgentPresets scope={scope} disabled={false} onInsert={vi.fn()} />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Fixer" }));
  await expect
    .element(screen.getByRole("checkbox", { name: "Include project notes" }))
    .not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  const instructions = screen.getByRole("textbox", { name: "Instructions" });
  await expect.element(instructions).toHaveValue("Fix the failing test.");
  await userEvent.fill(instructions, "Fix the failing test, then rerun it.");
  await userEvent.click(screen.getByRole("button", { name: "Save preset" }));
  expect(storedProfiles(scope)).toEqual([
    expect.objectContaining({
      id: saved!.id,
      instructions: "Fix the failing test, then rerun it.",
    }),
  ]);

  await userEvent.click(screen.getByRole("button", { name: "Delete" }));
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(storedProfiles(scope)).toHaveLength(1);

  await userEvent.click(screen.getByRole("button", { name: "Delete" }));
  await userEvent.click(screen.getByRole("button", { name: "Delete preset" }));
  await expect.element(screen.getByText("No presets yet.")).toBeVisible();
  expect(storedProfiles(scope)).toHaveLength(0);
});

it("keeps typed text when saving fails, and Escape discards a form without saving", async () => {
  const scope = freshScope("save-error");
  await using screen = await render(
    <AgentPresets scope={scope} disabled={false} onInsert={vi.fn()} />,
  );
  await userEvent.click(screen.getByRole("button", { name: "New preset" }));
  await userEvent.fill(screen.getByRole("textbox", { name: "Preset name" }), "Planner");
  await userEvent.fill(screen.getByRole("textbox", { name: "Instructions" }), "Plan first.");

  {
    using _quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    await userEvent.click(screen.getByRole("button", { name: "Save preset" }));
  }
  await expect.element(screen.getByRole("alert").getByText(/save on this device/)).toBeVisible();
  await expect
    .element(screen.getByRole("textbox", { name: "Instructions" }))
    .toHaveValue("Plan first.");
  expect(storedProfiles(scope)).toHaveLength(0);

  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByText("No presets yet.")).toBeVisible();
  expect(storedProfiles(scope)).toHaveLength(0);
});

it("does not insert while the agent cannot be steered", async () => {
  const scope = freshScope("disabled");
  useAgentProfileStore
    .getState()
    .saveProfile(scope, { name: "Fixer", instructions: "Fix it.", notes: "" });
  const onInsert = vi.fn<(text: string) => void>();
  await using screen = await render(<AgentPresets scope={scope} disabled onInsert={onInsert} />);

  await userEvent.click(screen.getByRole("button", { name: "Fixer" }));
  await expect.element(screen.getByRole("button", { name: "Insert in draft" })).toBeDisabled();
  expect(onInsert).not.toHaveBeenCalled();
});
