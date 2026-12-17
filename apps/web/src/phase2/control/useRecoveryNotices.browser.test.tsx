import {
  AccountEpoch,
  AccountHandleId,
  EnvironmentId,
  LeaseGeneration,
  ParentEdgeId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  type FailoverStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useUsageLimitRecoveryBannerItem } from "../../components/chat/UsageLimitRecoveryBanner";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { phase2FailoverPoolsAtom, type Phase2Command } from "../phase2UiState";
import type { RecoveryNoticeCommands, ReviewEdge } from "./useRecoveryNotices";

const environmentId = EnvironmentId.make("environment-recovery");
const threadId = ThreadId.make("thread-recovery");
const childThreadId = ThreadId.make("thread-recovery-child");
const runId = RunId.make("run:recovery");
const providerDriver = ProviderDriverKind.make("codex");
const handleId = AccountHandleId.make("handle:opaque-7f3a");

class FakeRpcError extends Schema.TaggedError<FakeRpcError>()("FakeRpcError", {
  reason: Schema.String,
}) {}

const permitted = Atom.make(true);

function fakeCommand<Input, Success>(
  respond: (input: Input) => Effect.Effect<Success, FakeRpcError>,
) {
  const calls: Array<{ readonly environmentId: EnvironmentId; readonly input: Input }> = [];
  const command: Phase2Command<Input, Success> = {
    label: "phase2:fake-command",
    run: (_registry, target) =>
      Effect.suspend(() => {
        calls.push(target);
        return respond(target.input);
      }),
    permissionAtom: () => permitted,
  };
  return { command, calls };
}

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

function Banner(props: { readonly commands: RecoveryNoticeCommands }) {
  const item = useUsageLimitRecoveryBannerItem(
    {
      runId,
      environmentId,
      threadId,
      providerDriver,
      errorCode: null,
      resetAt: null,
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

const renderBanner = (commands: RecoveryNoticeCommands) =>
  render(
    <AppAtomRegistryProvider>
      <Banner commands={commands} />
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
    appAtomRegistry.set(phase2FailoverPoolsAtom, [
      {
        environmentId,
        providerDriver,
        state: "ROTATED",
        accounts: [{ handleId, label: "Backup", status: "active", resetsAt: null }],
        pinnedHandleId: null,
        pausedUntil: null,
      },
    ]);
    using _pools = { [Symbol.dispose]: () => appAtomRegistry.set(phase2FailoverPoolsAtom, []) };
    const listReviewEdges = fakeCommand(() =>
      Effect.fail(new FakeRpcError({ reason: "old host" })),
    );
    {
      const getStatus = fakeCommand(() => Effect.succeed(rotated()));
      await using screen = await renderBanner({
        listReviewEdges: listReviewEdges.command,
        getStatus: getStatus.command,
      });
      await expect.element(screen.getByText("Switched to another account")).toBeInTheDocument();
      await expect.element(screen.getByText(/Continuing on Backup/)).toBeInTheDocument();
      expect(screen.container.textContent).not.toContain(handleId);
      expect(getStatus.calls).toEqual([{ environmentId, input: { threadId, providerDriver } }]);
    }
    {
      const getStatus = fakeCommand(() =>
        Effect.succeed(rotated({ activeRunId: RunId.make("run:other") })),
      );
      await using screen = await renderBanner({ getStatus: getStatus.command });
      await expect.element(screen.getByText("Usage limit reached")).toBeInTheDocument();
      await expect.poll(() => getStatus.calls.length).toBe(1);
      expect(screen.container.textContent).not.toContain("Switched to another account");
    }
  });
});
