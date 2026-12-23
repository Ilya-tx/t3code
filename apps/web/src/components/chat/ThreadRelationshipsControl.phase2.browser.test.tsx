import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { act, render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const ENVIRONMENT_ID = EnvironmentId.make("environment-lineage");
const PROJECT_ID = ProjectId.make("project-lineage");
const CODEX = ProviderInstanceId.make("codex");
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
const PARENT_ID = ThreadId.make("parent");
const PARENT_REF = scopeThreadRef(ENVIRONMENT_ID, PARENT_ID);

type Child = {
  readonly kind: "subagent" | "fork" | "side-chat";
  readonly status?: "running" | "completed";
  readonly archived?: boolean;
  readonly settled?: boolean;
};

function shell(name: string, title: string, child: Child | null): OrchestrationV2ThreadShell {
  const id = ThreadId.make(name);
  const status = child?.status ?? "completed";
  const runId = RunId.make(`${name}-run`);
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
    lineage: {
      rootThreadId: child === null ? id : PARENT_ID,
      parentThreadId: child === null ? null : PARENT_ID,
      relationshipToParent: child?.kind === "subagent" ? "subagent" : null,
      ...(child?.kind === "side-chat" ? { sideChat: true } : {}),
    },
    forkedFrom: null,
    createdBy: child?.kind === "subagent" ? "agent" : "user",
    creationSource: "web",
    latestRunId: runId,
    activeRunId: status === "running" ? runId : null,
    status,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: 2,
    visibleItemCount: 2,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: child?.archived ? AT : null,
    settledOverride: child?.settled ? "settled" : null,
    settledAt: child?.settled ? AT : null,
    lastVisitedAt: AT,
    deletedAt: null,
  };
}

const PARENT = shell("parent", "Parent thread", null);
const ACTIVE_AGENT = shell("agent-active", "Active agent", { kind: "subagent", status: "running" });
const FINISHED_AGENT = shell("agent-done", "Finished agent", { kind: "subagent" });
// Still in the loaded shells, so the fold can count it without the archived snapshot.
const ARCHIVED_FORK = shell("fork-archived", "Archived fork", { kind: "fork", archived: true });
const SETTLED_SIDE_CHAT = shell("side-settled", "Release notes chat", {
  kind: "side-chat",
  settled: true,
});

function parentStructure(): EnvironmentThreadStructure {
  const projection = makeThreadProjectionFixture();
  return {
    environmentId: ENVIRONMENT_ID,
    projection: {
      ...projection,
      thread: { ...projection.thread, id: PARENT_ID, projectId: PROJECT_ID, title: PARENT.title },
    },
  };
}

const shellSnapshot = (
  children: ReadonlyArray<OrchestrationV2ThreadShell>,
): OrchestrationV2ShellSnapshot => ({
  schemaVersion: 1,
  snapshotSequence: 1,
  projects: [],
  threads: [PARENT, ...children],
  archivedThreads: [],
});

/** Serves the parent's detail and its environment's shell snapshot, as the streams would. */
function lineageRegistry(children: ReadonlyArray<OrchestrationV2ThreadShell>) {
  const snapshotAtom = threadEnvironment.snapshotAtom(ENVIRONMENT_ID);
  const structureAtom = environmentThreadDetails.quietThreadAtom(PARENT_REF);
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(snapshotAtom, shellSnapshot(children)),
      Atom.initialValue(structureAtom, parentStructure()),
    ],
  });
  const unmount = [registry.mount(snapshotAtom), registry.mount(structureAtom)];
  return {
    registry,
    /** The server's next shell snapshot for the environment. */
    publish: (next: ReadonlyArray<OrchestrationV2ThreadShell>) =>
      registry.ensureNode(snapshotAtom).setInitialValue(shellSnapshot(next)),
    [Symbol.dispose]() {
      for (const release of unmount) release();
      registry.dispose();
    },
  };
}

function panel(registry: AtomRegistry.AtomRegistry) {
  return (
    <RegistryContext value={registry}>
      <ThreadRelationshipsPanel
        environmentId={ENVIRONMENT_ID}
        threadId={PARENT_ID}
        showLineage
        showSideChats
      />
    </RegistryContext>
  );
}

it("folds finished, archived and settled children under counted rows and reveals them on expand", async () => {
  using lineage = lineageRegistry([ACTIVE_AGENT, FINISHED_AGENT, ARCHIVED_FORK, SETTLED_SIDE_CHAT]);
  await using screen = await render(panel(lineage.registry), {
    router: `/${ENVIRONMENT_ID}/${PARENT_ID}`,
  });

  await expect.element(screen.getByRole("button", { name: /^Active agent/ })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /^Finished agent/ }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /^Archived fork/ }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /^Release notes chat/ }))
    .not.toBeInTheDocument();

  // One fold for the mixed agents and forks, counted while it is closed.
  const earlier = screen.getByRole("button", { name: /^Earlier\b\D*2\b/ });
  await expect.element(earlier).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(screen.getByRole("button", { name: /^Previous agents\b/ }))
    .not.toBeInTheDocument();
  const settledSideChats = screen.getByRole("button", { name: /^Settled side chats\b\D*1\b/ });
  await expect.element(settledSideChats).toHaveAttribute("aria-expanded", "false");

  await earlier.click();
  await expect.element(earlier).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByRole("button", { name: /^Finished agent/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^Archived fork/ })).toBeVisible();
  // The two folds are separate: opening one leaves the other closed.
  await expect.element(settledSideChats).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(screen.getByRole("button", { name: /^Release notes chat/ }))
    .not.toBeInTheDocument();

  await settledSideChats.click();
  await expect.element(settledSideChats).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByRole("button", { name: /^Release notes chat/ })).toBeVisible();
});

it("moves an un-settled side chat back above the fold without toggling it", async () => {
  const unsettled: OrchestrationV2ThreadShell = {
    ...SETTLED_SIDE_CHAT,
    settledOverride: null,
    settledAt: null,
  };
  using lineage = lineageRegistry([ACTIVE_AGENT, SETTLED_SIDE_CHAT]);
  await using screen = await render(panel(lineage.registry), {
    router: `/${ENVIRONMENT_ID}/${PARENT_ID}`,
  });

  const fold = screen.getByRole("button", { name: /^Settled side chats\b/ });
  await fold.click();
  await screen.getByRole("button", { name: /^Un-?settle\b/i }).click();
  // The server confirms with the side chat's unsettled shell.
  await act(() => lineage.publish([ACTIVE_AGENT, unsettled]));

  await expect.element(screen.getByRole("button", { name: /^Release notes chat/ })).toBeVisible();
  await expect.element(fold).not.toBeInTheDocument();
});

it("keeps the side chats heading and its fold when every side chat is settled", async () => {
  using lineage = lineageRegistry([SETTLED_SIDE_CHAT]);
  await using screen = await render(panel(lineage.registry), {
    router: `/${ENVIRONMENT_ID}/${PARENT_ID}`,
  });

  await expect.element(screen.getByRole("heading", { name: "Side chats" })).toBeVisible();
  const fold = screen.getByRole("button", { name: /^Settled side chats\b\D*1\b/ });
  await expect.element(fold).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(screen.getByRole("button", { name: /^Release notes chat/ }))
    .not.toBeInTheDocument();

  await fold.click();
  await expect.element(screen.getByRole("button", { name: /^Release notes chat/ })).toBeVisible();
});
