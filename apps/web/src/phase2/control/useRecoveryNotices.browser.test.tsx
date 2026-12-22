import {
  AccountEpoch,
  AccountHandleId,
  EnvironmentId,
  LeaseGeneration,
  ParentEdgeId,
  ProviderDriverKind,
  RunId,
  ProviderInstanceId,
  ThreadId,
  type FailoverStatus,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useUsageLimitRecoveryBannerItem } from "../../components/chat/UsageLimitRecoveryBanner";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import type { Phase2Command } from "../phase2UiState";
import type { RecoveryNoticeCommands, ReviewEdge } from "./useRecoveryNotices";

const environmentId = EnvironmentId.make("environment-recovery");
const threadId = ThreadId.make("thread-recovery");
const childThreadId = ThreadId.make("thread-recovery-child");
const runId = RunId.make("run:recovery");
const providerDriver = ProviderDriverKind.make("codex");
const handleId = AccountHandleId.make("codex_opaque7f3a");

class FakeRpcError extends Schema.TaggedError<FakeRpcError>()("FakeRpcError", {
  reason: Schema.String,
}) {}

const permitted = Atom.make(true);

function fakeCommand<Input, Success>(
  respond: (input: Input) => Effect.Effect<Success, FakeRpcError>,
  permission: Atom.Atom<boolean> = permitted,
) {
  const calls: Array<{ readonly environmentId: EnvironmentId; readonly input: Input }> = [];
  const completed = { count: 0 };
  const command: Phase2Command<Input, Success> = {
    label: "phase2:fake-command",
    run: (_registry, target) =>
      Effect.suspend(() => {
        calls.push(target);
        return respond(target.input);
      }).pipe(Effect.ensuring(Effect.sync(() => completed.count++))),
    permissionAtom: () => permission,
  };
  return { command, calls, completed };
}

function serverProvider(instanceId: string, displayName?: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: providerDriver,
    ...(displayName === undefined ? {} : { displayName }),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-17T08:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

// The production label path: the shown chat's provider entries, no preloaded pool.
const entriesWith = (displayName: string) =>
  providerInstanceEntriesFor(
    [serverProvider("codex"), serverProvider(handleId, displayName)],
    DEFAULT_SERVER_SETTINGS,
    null,
  );

function rotated(overrides: Partial<FailoverStatus> = {}): FailoverStatus {
  return {
    threadId,
    providerDriver,
    activeHandleId: handleId,
    accountEpoch: AccountEpoch.make(2),
    humanFloorEpoch: AccountEpoch.make(0),
    activeRunId: runId,
    state: "ROTATED",
    cooldowns: [],
    updatedAt: "2026-12-17T10:00:00.000Z",
    ...overrides,
  };
}

interface BannerOptions {
  readonly providerInstances?: ReturnType<typeof entriesWith>;
  readonly resumeEpoch?: AccountEpoch;
}

function Banner(props: { readonly commands: RecoveryNoticeCommands } & BannerOptions) {
  const item = useUsageLimitRecoveryBannerItem(
    {
      runId,
      ...(props.providerInstances ? { providerInstances: props.providerInstances } : {}),
      ...(props.resumeEpoch === undefined ? {} : { resumeEpoch: props.resumeEpoch }),
      environmentId,
      threadId,
      providerDriver,
      errorCode: null,
      resetAt: null,
      isRetry: false,
      stoppedAt: "2026-12-17T09:00:00.000Z",
      settled: false,
      requestPending: false,
      snoozedUntil: null,
      recovery: null,
      timestampFormat: "locale",
      onChange: async () => {},
    },
    undefined,
    props.commands,
  );
  if (item === null) return null;
  return (
    <div>
      <p>{item.title}</p>
      <p>{item.description}</p>
      {item.children}
    </div>
  );
}

const renderBanner = (commands: RecoveryNoticeCommands, options: BannerOptions = {}) =>
  render(
    <AppAtomRegistryProvider>
      <Banner commands={commands} {...options} />
    </AppAtomRegistryProvider>,
  );

describe("recovery banner notices", () => {
  it("opens the child of a human-only edge instead of reconciling it", async () => {
    const edge: ReviewEdge = {
      edgeId: ParentEdgeId.make("edge:human"),
      childThreadId,
      expectedLeaseGeneration: LeaseGeneration.make(4),
      state: "NEEDS_HUMAN_RECONCILE",
    };
    const listReviewEdges = fakeCommand(() => Effect.succeed({ edges: [edge] }));
    await using screen = await renderBanner({ listReviewEdges: listReviewEdges.command });

    const review = screen.getByRole("button", { name: "Review" });
    await expect.element(review).toBeEnabled();
    expect(listReviewEdges.calls).toEqual([{ environmentId, input: { threadId } }]);
    await userEvent.click(review);

    await expect
      .poll(() => screen.router?.state.location.pathname)
      .toBe(`/${environmentId}/${childThreadId}`);
  });

  it("names the rotated account only for a confirmed rotation of this run", async () => {
    const providerInstances = entriesWith("Backup");
    const listReviewEdges = fakeCommand(() =>
      Effect.fail(new FakeRpcError({ reason: "old host" })),
    );
    {
      const getStatus = fakeCommand(() => Effect.succeed(rotated()));
      await using screen = await renderBanner(
        { listReviewEdges: listReviewEdges.command, getStatus: getStatus.command },
        { providerInstances },
      );
      await expect.element(screen.getByText("Switched to another account")).toBeInTheDocument();
      await expect.element(screen.getByText(/Continuing on Backup/)).toBeInTheDocument();
      expect(screen.container.textContent).not.toContain(handleId);
      expect(getStatus.calls).toEqual([{ environmentId, input: { threadId, providerDriver } }]);
    }
    {
      const getStatus = fakeCommand(() =>
        Effect.succeed(rotated({ activeRunId: RunId.make("run:other") })),
      );
      await using screen = await renderBanner(
        { getStatus: getStatus.command },
        { providerInstances },
      );
      await expect.poll(() => getStatus.completed.count).toBe(1);
      await expect.element(screen.getByText("Usage limit reached")).toBeInTheDocument();
      expect(screen.container.textContent).not.toContain("Switched to another account");
    }
  });

  it("matches the limited run by rotatedFromRunId when the host reports it", async () => {
    const providerInstances = entriesWith("Backup");
    for (const activeRunId of [RunId.make("run:continuation"), null]) {
      const getStatus = fakeCommand(() =>
        Effect.succeed(rotated({ activeRunId, rotatedFromRunId: runId })),
      );
      await using screen = await renderBanner(
        { getStatus: getStatus.command },
        { providerInstances },
      );
      await expect.element(screen.getByText(/Continuing on Backup/)).toBeInTheDocument();
    }
    for (const rotatedFromRunId of [null, RunId.make("run:other")]) {
      const getStatus = fakeCommand(() =>
        Effect.succeed(rotated({ activeRunId: runId, rotatedFromRunId })),
      );
      await using screen = await renderBanner(
        { getStatus: getStatus.command },
        { providerInstances },
      );
      await expect.poll(() => getStatus.completed.count).toBe(1);
      await expect.element(screen.getByText("Usage limit reached")).toBeInTheDocument();
      expect(screen.container.textContent).not.toContain("Switched to another account");
    }
  });

  it("shows no account when the only label is email-shaped, an id, or another driver's", async () => {
    const cases = [
      { providerInstances: entriesWith("person@example.com"), status: rotated() },
      { providerInstances: entriesWith(handleId), status: rotated() },
      {
        providerInstances: entriesWith("Backup"),
        status: rotated({ providerDriver: ProviderDriverKind.make("claudeAgent") }),
      },
      { providerInstances: entriesWith("Backup"), status: rotated({ threadId: childThreadId }) },
      { providerInstances: entriesWith("Backup"), status: rotated({ state: "BOUND" }) },
    ];
    for (const { providerInstances, status } of cases) {
      const getStatus = fakeCommand(() => Effect.succeed(status));
      await using screen = await renderBanner(
        { getStatus: getStatus.command },
        { providerInstances },
      );
      await expect.poll(() => getStatus.completed.count).toBe(1);
      await expect.element(screen.getByText("Usage limit reached")).toBeInTheDocument();
      expect(screen.container.textContent).not.toContain("Switched to another account");
      expect(screen.container.textContent).not.toContain("example.com");
      expect(screen.container.textContent).not.toContain(handleId);
    }
  });

  it("names the account on the server's failover continuation only for its epoch", async () => {
    const providerInstances = entriesWith("Backup");
    {
      const getStatus = fakeCommand(() => Effect.succeed(rotated()));
      await using screen = await renderBanner(
        { getStatus: getStatus.command },
        { providerInstances, resumeEpoch: AccountEpoch.make(2) },
      );
      await expect.element(screen.getByText(/Continuing on Backup/)).toBeInTheDocument();
    }
    {
      const getStatus = fakeCommand(() => Effect.succeed(rotated()));
      await using screen = await renderBanner(
        { getStatus: getStatus.command },
        { providerInstances, resumeEpoch: AccountEpoch.make(3) },
      );
      await expect.poll(() => getStatus.completed.count).toBe(1);
      // A continuation is not a limited run, so nothing else may stand in for the notice.
      expect(screen.container.textContent).toBe("");
    }
  });

  it("drops a status read whose permission is revoked while it is pending", async () => {
    const permission = Atom.make(true).pipe(Atom.keepAlive);
    using _permission = {
      [Symbol.dispose]: () => appAtomRegistry.set(permission, true),
    };
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const getStatus = fakeCommand(
      () => Effect.promise(() => gate).pipe(Effect.as(rotated())),
      permission,
    );
    await using screen = await renderBanner(
      { getStatus: getStatus.command },
      { providerInstances: entriesWith("Backup") },
    );
    await expect.poll(() => getStatus.calls.length).toBe(1);
    appAtomRegistry.set(permission, false);
    release();
    await expect.poll(() => getStatus.completed.count).toBe(1);
    await expect.element(screen.getByText("Usage limit reached")).toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("Switched to another account");
    expect(getStatus.calls).toHaveLength(1);
  });
});
