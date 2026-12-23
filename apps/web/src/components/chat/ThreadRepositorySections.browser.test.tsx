import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
} from "@t3tools/contracts/filesystem";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { useThreadRepositoryPinsStore } from "~/threadRepositoryPinsStore";
import { act, render } from "../../../test/render";
import { ThreadRepositorySections } from "./ThreadRepositorySections";

const ENVIRONMENT_ID = EnvironmentId.make("environment-repositories");
const THREAD_REF = {
  environmentId: ENVIRONMENT_ID,
  threadId: ThreadId.make("thread-repositories"),
};
const LIVE = "/workspace/app";
const MISSING = "/workspace/gone";
const PLAIN = "/workspace/notes";
const METADATA = new Map<string, FilesystemEntryMetadata | null>([
  [LIVE, { kind: "directory", isGitRepository: true }],
  [MISSING, null],
  [PLAIN, { kind: "directory", isGitRepository: false }],
]);
const STATUS_READER = "environment-data:vcs:status-reader:";
const GET_METADATA = "environment-data:filesystem:get-metadata:";

/**
 * Answers `filesystem.getMetadata` from `METADATA`, at once or on `release`, and counts the
 * `vcs.status` reads each folder gets.
 */
function repositoryEnvironment(options: { readonly holdMetadata?: boolean } = {}) {
  const registry = AtomRegistry.make();
  const statusReads = new Map<string, number>();
  const held: Array<() => void> = [];
  registry.onNodeAdded = (node) => {
    const label = node.atom.label?.[0] ?? "";
    if (label.startsWith(STATUS_READER)) {
      const [{ cwd }] = JSON.parse(label.slice(STATUS_READER.length)) as [{ cwd: string }];
      statusReads.set(cwd, (statusReads.get(cwd) ?? 0) + 1);
      return;
    }
    if (!label.startsWith(GET_METADATA)) return;
    const key = label.slice(GET_METADATA.length);
    const [, input] = JSON.parse(key.slice(0, key.lastIndexOf("]") + 1)) as [
      string,
      FilesystemGetMetadataInput,
    ];
    let query: Atom.Atom<unknown> = node.atom;
    while (query.initialValueTarget) query = query.initialValueTarget;
    const answer = () =>
      registry
        .ensureNode(query)
        .setInitialValue(
          AsyncResult.success({ entries: input.paths.map((path) => METADATA.get(path) ?? null) }),
        );
    if (options.holdMetadata) held.push(answer);
    else answer();
  };
  return {
    registry,
    statusReads: (path: string) => statusReads.get(path) ?? 0,
    release: () => act(() => held.splice(0).forEach((answer) => answer())),
    [Symbol.dispose]() {
      registry.dispose();
      useThreadRepositoryPinsStore.setState(useThreadRepositoryPinsStore.getInitialState());
    },
  };
}

function sections(registry: AtomRegistry.AtomRegistry, paths: ReadonlyArray<string>) {
  for (const path of paths) {
    useThreadRepositoryPinsStore
      .getState()
      .pin(THREAD_REF, { repositoryPath: path, name: path.slice(path.lastIndexOf("/") + 1) });
  }
  return (
    <RegistryContext value={registry}>
      <ThreadRepositorySections
        environmentId={ENVIRONMENT_ID}
        threadId={THREAD_REF.threadId}
        projectId={ProjectId.make("project-repositories")}
        isServerThread={false}
        threadCwd={null}
        taskFolder={null}
        reachesTracked
        onTaskFolderChange={() => {}}
        explainsEmpty
        showActions={false}
      />
    </RegistryContext>
  );
}

it("folds missing and non-Git folders into one row that never reads their Git status", async () => {
  using environment = repositoryEnvironment();
  await using screen = await render(sections(environment.registry, [LIVE, MISSING, PLAIN]));

  const fold = screen.getByRole("button", { name: "2 inactive folders" });
  await expect.element(fold).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByRole("group", { name: "Repository app" })).toBeVisible();
  await expect
    .element(screen.getByRole("group", { name: "Repository gone" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("group", { name: "Repository notes" }))
    .not.toBeInTheDocument();
  expect(environment.statusReads(LIVE)).toBeGreaterThan(0);
  expect(environment.statusReads(MISSING)).toBe(0);
  expect(environment.statusReads(PLAIN)).toBe(0);

  await fold.click();
  const hide = screen.getByRole("button", { name: "Hide inactive folders" });
  await expect.element(hide).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText(MISSING, { exact: true })).toBeVisible();
  await expect.element(screen.getByText(PLAIN, { exact: true })).toBeVisible();
  // Flat rows: no section to expand, so still no Git read.
  await expect
    .element(screen.getByRole("group", { name: "Repository gone" }))
    .not.toBeInTheDocument();
  expect(environment.statusReads(MISSING)).toBe(0);
  expect(environment.statusReads(PLAIN)).toBe(0);

  await hide.click();
  await expect
    .element(screen.getByRole("button", { name: "2 inactive folders" }))
    .toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText(MISSING, { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText(PLAIN, { exact: true })).not.toBeInTheDocument();
});

it("shows folders as today until their metadata arrives, then the empty hint and the fold", async () => {
  using environment = repositoryEnvironment({ holdMetadata: true });
  await using screen = await render(sections(environment.registry, [MISSING, PLAIN]));

  // Nothing is known dead yet, so nothing moves into a fold that would then jump.
  await expect.element(screen.getByRole("group", { name: "Repository gone" })).toBeVisible();
  await expect.element(screen.getByRole("group", { name: "Repository notes" })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /inactive folder/ }))
    .not.toBeInTheDocument();

  await environment.release();

  await expect
    .element(screen.getByText("Repositories appear here once this thread changes them."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "2 inactive folders" }))
    .toHaveAttribute("aria-expanded", "false");
  await expect
    .element(screen.getByRole("group", { name: "Repository gone" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("group", { name: "Repository notes" }))
    .not.toBeInTheDocument();
});
