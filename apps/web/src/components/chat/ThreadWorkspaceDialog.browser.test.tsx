import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { scopeProject, scopeThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { environmentCatalog } from "~/connection/catalog";
import { environmentProjects } from "~/state/projects";
import { environmentThreadShells } from "~/state/threads";
import { threadWorkspaceDialogAtom } from "~/state/threadWorkspace";
import { render } from "../../../test/render";
import { ThreadWorkspaceDialogHost } from "./ThreadWorkspaceDialog";

const ENVIRONMENT_ID = EnvironmentId.make("environment-render");
const SOURCE_ID = ProjectId.make("project-render");
const DESTINATION_ID = ProjectId.make("project-destination");
const SOURCE_ROOT = "/workspace/render";
const DESTINATION_ROOT = "/workspace/destination";
const CODEX = ProviderInstanceId.make("codex");
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");

const project = (id: ProjectId, title: string, workspaceRoot: string) =>
  scopeProject(ENVIRONMENT_ID, {
    id,
    title,
    workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-03-17T19:12:28.000Z",
    updatedAt: "2026-03-17T19:12:28.000Z",
  });
const PROJECTS = [
  project(SOURCE_ID, "render", SOURCE_ROOT),
  project(DESTINATION_ID, "destination", DESTINATION_ROOT),
];

/** A thread in the render project; `running` leaves its latest turn running. */
function threadShell(name: string, running: boolean) {
  const id = ThreadId.make(name);
  const runId = RunId.make(`${name}-run-0`);
  return scopeThreadShell(ENVIRONMENT_ID, {
    id,
    projectId: SOURCE_ID,
    title: `Thread ${name}`,
    providerInstanceId: CODEX,
    modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: runId,
    activeRunId: running ? runId : null,
    status: running ? "running" : "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: 2,
    visibleItemCount: 2,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: AT,
    deletedAt: null,
  });
}

/** The app's state for one thread and the projects it can move to, with its Move dialog open. */
function createTestRegistry(
  thread: ReturnType<typeof threadShell>,
  preselected?: ProjectId,
): AtomRegistry.AtomRegistry {
  const ref: ScopedThreadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const atoms: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A) => {
    atoms.push(atom);
    return Atom.initialValue(atom, value);
  };
  const registry = AtomRegistry.make({
    initialValues: [
      // No environment discovery: a catalog that changes would rebuild the seeded thread as missing.
      Atom.initialValue(
        environmentCatalog.catalogAtom,
        AsyncResult.success({ isReady: false, entries: new Map() }),
        { skipInitialRun: true },
      ),
      seed(threadWorkspaceDialogAtom, {
        id: 1,
        thread: ref,
        mode: "project",
        ...(preselected ? { projectId: preselected } : {}),
      }),
      seed(environmentThreadShells.threadShellAtom(ref), thread),
      seed(environmentProjects.projectsAtom, PROJECTS),
      ...PROJECTS.map((entry) =>
        seed(environmentProjects.projectAtom(scopeProjectRef(ENVIRONMENT_ID, entry.id)), entry),
      ),
    ],
  });
  for (const atom of atoms) registry.mount(atom);
  return registry;
}

function moveDialog() {
  const dialog = page.getByRole("dialog", { name: "Move thread to project" });
  return {
    dialog,
    move: dialog.getByRole("button", { name: "Move thread", exact: true }),
    cancel: dialog.getByRole("button", { name: "Cancel", exact: true }),
    destinations: dialog.getByRole("radiogroup", { name: "Destination project" }),
  };
}

/** The text between the end of `after` and the start of `before`, whitespace folded. */
function textBetween(after: Element, before: Element): string {
  const range = document.createRange();
  range.setStartAfter(after);
  range.setEndBefore(before);
  return range.toString().replace(/\s+/g, " ").trim();
}

it("shows where the thread moves from and to above the footer, and moves only once a project is picked", async () => {
  const registry = createTestRegistry(threadShell("move-idle", false));
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <ThreadWorkspaceDialogHost />
    </RegistryContext.Provider>,
  );
  const { dialog, move, cancel, destinations } = moveDialog();
  // The source shows once the thread's workspace is read; the radio list leaves out its project.
  await expect.element(dialog.getByText(SOURCE_ROOT, { exact: true })).toBeVisible();

  await expect.element(move).toBeDisabled();
  // One place for the source: the From row replaces the old Current folder block.
  await expect.element(dialog.getByText("Current folder", { exact: true })).not.toBeInTheDocument();
  await vi.waitFor(() =>
    expect(textBetween(destinations.element(), cancel.element())).toBe(
      `From ${SOURCE_ROOT} To Choose a destination`,
    ),
  );

  await destinations.getByRole("radio", { name: /destination/ }).click();

  await expect.element(move).toBeEnabled();
  await vi.waitFor(() =>
    expect(textBetween(destinations.element(), cancel.element())).toBe(
      `From ${SOURCE_ROOT} To ${DESTINATION_ROOT}`,
    ),
  );
});

it("keeps a thread with a running turn from moving and says why", async () => {
  const registry = createTestRegistry(threadShell("move-busy", true), DESTINATION_ID);
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <ThreadWorkspaceDialogHost />
    </RegistryContext.Provider>,
  );
  const { dialog, move } = moveDialog();
  await expect.element(dialog.getByText(SOURCE_ROOT, { exact: true })).toBeVisible();

  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent("Stop or finish the current turn to move this thread.");
  await expect.element(move).toBeDisabled();
});
