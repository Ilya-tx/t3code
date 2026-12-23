import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { orchestrationEnvironment } from "~/state/orchestration";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { act, render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const ENVIRONMENT_ID = EnvironmentId.make("environment-archived-lineage");
const PROJECT_ID = ProjectId.make("project-archived-lineage");
const CODEX = ProviderInstanceId.make("codex");
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
const PARENT_ID = ThreadId.make("parent");
const PARENT_REF = scopeThreadRef(ENVIRONMENT_ID, PARENT_ID);

function shell(name: string, title: string, parentThreadId: ThreadId | null) {
  const id = ThreadId.make(name);
  return {
    id,
    projectId: PROJECT_ID,
    title,
    providerInstanceId: CODEX,
    modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: parentThreadId ?? id, parentThreadId, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make(`${name}-run`),
    activeRunId: null,
    status: "completed",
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
  } satisfies OrchestrationV2ThreadShell;
}

const PARENT = shell("parent", "Parent thread", null);
const FORK = shell("fork-archived", "Archived fork", PARENT_ID);

const liveSnapshot = (children: ReadonlyArray<OrchestrationV2ThreadShell>) => ({
  schemaVersion: 1 as const,
  snapshotSequence: 1,
  projects: [],
  threads: [PARENT, ...children],
  archivedThreads: [],
});

it("folds a child that exists only in the archive and lets it be unarchived", async () => {
  const projection = makeThreadProjectionFixture();
  const snapshotAtom = threadEnvironment.snapshotAtom(ENVIRONMENT_ID);
  const structureAtom = environmentThreadDetails.quietThreadAtom(PARENT_REF);
  const archiveAtom = orchestrationEnvironment.archivedShellSnapshot({
    environmentId: ENVIRONMENT_ID,
    input: {},
  });
  // Live shells drop archived threads: the fork reaches the panel only through the archive.
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(snapshotAtom, liveSnapshot([])),
      Atom.initialValue(structureAtom, {
        environmentId: ENVIRONMENT_ID,
        projection: {
          ...projection,
          thread: {
            ...projection.thread,
            id: PARENT_ID,
            projectId: PROJECT_ID,
            title: PARENT.title,
          },
        },
      }),
      Atom.initialValue(
        archiveAtom,
        AsyncResult.success({
          schemaVersion: 1 as const,
          snapshotSequence: 1,
          projects: [],
          threads: [{ ...FORK, archivedAt: AT }],
        }),
      ),
    ],
  });
  const unmount = [
    registry.mount(snapshotAtom),
    registry.mount(structureAtom),
    registry.mount(archiveAtom),
  ];
  using _registryScope = {
    [Symbol.dispose]() {
      for (const release of unmount) release();
      registry.dispose();
    },
  };
  await using screen = await render(
    <RegistryContext value={registry}>
      <ThreadRelationshipsPanel
        environmentId={ENVIRONMENT_ID}
        threadId={PARENT_ID}
        showLineage
        showSideChats
      />
    </RegistryContext>,
    { router: `/${ENVIRONMENT_ID}/${PARENT_ID}` },
  );

  const earlier = screen.getByRole("button", { name: /^Earlier\b\D*1\b/ });
  await expect.element(earlier).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(screen.getByRole("button", { name: /^Archived fork/ }))
    .not.toBeInTheDocument();

  await earlier.click();
  await expect.element(screen.getByRole("button", { name: /^Archived fork/ })).toBeVisible();
  await screen.getByRole("button", { name: "Unarchive Archived fork" }).click();
  // The server confirms with the fork back in the live shells.
  await act(() => registry.ensureNode(snapshotAtom).setInitialValue(liveSnapshot([FORK])));

  await expect.element(screen.getByRole("button", { name: /^Archived fork/ })).toBeVisible();
  await expect.element(earlier).not.toBeInTheDocument();
});
