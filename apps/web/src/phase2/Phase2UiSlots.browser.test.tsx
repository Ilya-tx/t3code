import {
  AccountEpoch,
  AccountHandleId,
  EnvironmentId,
  LeaseGeneration,
  ParentEdgeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type FailoverStatus,
  type SwitchHumanAccountResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { ScheduledTaskMemoryBadge, TriggerBadgeSlot } from "./automation/TriggerBadgeSlot";
import { FailoverReconcileBannerSlot } from "./control/FailoverReconcileBannerSlot";
import { AccountPoolSlot, type AccountPoolInstance } from "./failover/AccountPoolSlot";
import {
  Phase2ProviderSettingsSlot,
  Phase2ScheduledTasksSlot,
  renderPhase2UsageLimitBannerSlot,
  type Phase2UsageLimitBannerSlotProps,
} from "./Phase2UiSlots";
import {
  phase2AutomationEventsAtom,
  phase2BannerNoticesAtom,
  phase2FailoverPoolsAtom,
  type Phase2AccountPool,
  type Phase2BannerNotice,
  type Phase2Command,
  type Phase2TaskTrigger,
} from "./phase2UiState";

const environmentId = EnvironmentId.make("environment:phase2-ui");
const runId = RunId.make("run:phase2-ui");

interface Phase2Seed {
  readonly pools?: readonly Phase2AccountPool[];
  readonly triggers?: readonly Phase2TaskTrigger[];
  readonly notices?: readonly Phase2BannerNotice[];
}

/** Seeds the shared registry for one test and restores the default-off state on dispose. */
function seedPhase2(seed: Phase2Seed): Disposable {
  appAtomRegistry.set(phase2FailoverPoolsAtom, seed.pools ?? []);
  appAtomRegistry.set(phase2AutomationEventsAtom, seed.triggers ?? []);
  appAtomRegistry.set(phase2BannerNoticesAtom, seed.notices ?? []);
  return {
    [Symbol.dispose]() {
      appAtomRegistry.set(phase2FailoverPoolsAtom, []);
      appAtomRegistry.set(phase2AutomationEventsAtom, []);
      appAtomRegistry.set(phase2BannerNoticesAtom, []);
    },
  };
}

const permittedAtom = Atom.make(true);

class FakeRpcError extends Schema.TaggedError<FakeRpcError>()("FakeRpcError", {
  reason: Schema.String,
}) {}

/** A stand-in environment command that records each call and answers with `respond`. */
function fakeCommand<Input, Success>(
  respond: (input: Input) => Effect.Effect<Success, FakeRpcError>,
  permission: Atom.Atom<boolean> = permittedAtom,
) {
  const calls: Array<{ readonly environmentId: EnvironmentId; readonly input: Input }> = [];
  const command: Phase2Command<Input, Success> = {
    label: "phase2:fake-command",
    run: (_registry, target) =>
      Effect.suspend(() => {
        calls.push(target);
        return respond(target.input);
      }),
    permissionAtom: () => permission,
  };
  return { command, calls };
}

function UsageLimitBannerSlot(props: Phase2UsageLimitBannerSlotProps) {
  return renderPhase2UsageLimitBannerSlot(props);
}

// The slots read no route and render no links, so they mount without a router.
const renderSlot = (ui: ReactNode) =>
  render(<AppAtomRegistryProvider>{ui}</AppAtomRegistryProvider>, { router: false });

function textOf(screen: { readonly container: HTMLElement }) {
  return screen.container.textContent ?? "";
}

const handle = (label: string) => AccountHandleId.make(`handle:${label.toLowerCase()}`);
const resetsAt = "2026-12-16T14:20:00.000Z";

/** Rows carrying the verified current-account marker, by their text. */
function currentRows(screen: Awaited<ReturnType<typeof renderSlot>>) {
  return screen
    .getByText("Current", { exact: true })
    .elements()
    .map((element) => element.closest("li")?.textContent);
}

function accountPool(overrides: Partial<Phase2AccountPool> = {}): Phase2AccountPool {
  return {
    environmentId,
    providerDriver: ProviderDriverKind.make("claudeAgent"),
    state: "BOUND",
    accounts: [
      { handleId: handle("Work"), label: "Work", status: "active", resetsAt: null },
      { handleId: handle("Personal"), label: "Personal", status: "active", resetsAt: null },
      { handleId: handle("Backup"), label: "Backup", status: "cooling_down", resetsAt },
    ],
    pinnedHandleId: handle("Work"),
    pausedUntil: null,
    ...overrides,
  };
}

describe("phase 2 inline slots", () => {
  it("render nothing while every phase 2 atom is empty", async () => {
    using _state = seedPhase2({});
    await using screen = await renderSlot(
      <>
        <Phase2ProviderSettingsSlot environmentId={environmentId} readOnly={false} />
        <Phase2ScheduledTasksSlot environmentIds={[environmentId]} />
        <UsageLimitBannerSlot runId={runId} errorCode="usage_limit" />
      </>,
    );

    expect(screen.container.innerHTML).toBe("");
  });

  describe("provider settings accounts pool", () => {
    it("summarizes readiness and reveals opaque accounts with the human pin", async () => {
      using _state = seedPhase2({ pools: [accountPool()] });
      await using screen = await renderSlot(
        <Phase2ProviderSettingsSlot environmentId={environmentId} readOnly={false} />,
      );

      await expect.element(screen.getByText("Accounts", { exact: true })).toBeVisible();
      await expect.element(screen.getByText("2 of 3 ready")).toBeVisible();

      await userEvent.click(screen.getByRole("button", { expanded: false }));

      for (const label of ["Work", "Personal", "Backup"]) {
        await expect.element(screen.getByText(label, { exact: true })).toBeVisible();
      }
      await expect.element(screen.getByText(/^Cooling down · resets .+/)).toBeVisible();
      expect(screen.getByText("Active", { exact: true }).elements()).toHaveLength(2);
      await expect.element(screen.getByText("Pinned by you")).toBeVisible();
      await expect.element(screen.getByText("Current", { exact: true })).toBeVisible();
      expect(currentRows(screen)).toEqual([expect.stringContaining("Work")]);
      await expect.element(screen.getByRole("button", { name: "Release" })).toBeVisible();
    });

    it("pauses an exhausted pool without offering a retry", async () => {
      using _state = seedPhase2({
        pools: [
          accountPool({
            state: "PAUSED_EXHAUSTED",
            accounts: accountPool().accounts.map((account) => ({
              ...account,
              status: "exhausted" as const,
              resetsAt,
            })),
            pinnedHandleId: null,
            pausedUntil: resetsAt,
          }),
        ],
      });
      await using screen = await renderSlot(
        <Phase2ProviderSettingsSlot environmentId={environmentId} readOnly={false} />,
      );

      await expect.element(screen.getByText(/^All accounts paused until .+/)).toBeVisible();
      expect(screen.getByRole("button", { name: /retry/i }).elements()).toHaveLength(0);

      await userEvent.click(screen.getByRole("button", { expanded: false }));
      await expect.element(screen.getByText("Exhausted", { exact: true }).first()).toBeVisible();
      expect(screen.getByText("Exhausted", { exact: true }).elements()).toHaveLength(3);
    });
  });

  describe("scheduled task trigger badges", () => {
    const rule = {
      taskId: ScheduledTaskId.make("task:on-push"),
      source: "push",
      coalesceWindowSeconds: 30,
      dedupeTtlSeconds: 600,
      missedRunPolicy: { graceMs: 0, spreadMs: 0, coalescePolicy: "latest" as const },
      enabled: true,
    };

    it("badges event-triggered and unknown triggers without a second switch", async () => {
      using _state = seedPhase2({
        triggers: [
          { kind: "event", environmentId, taskTitle: "Review pushes", rule },
          {
            kind: "unknown",
            environmentId,
            taskTitle: "Legacy hook",
            taskId: ScheduledTaskId.make("task:legacy"),
          },
        ],
      });
      await using screen = await renderSlot(
        <Phase2ScheduledTasksSlot environmentIds={[environmentId]} />,
      );

      await expect.element(screen.getByText("On push", { exact: true })).toBeVisible();
      await expect.element(screen.getByText("Trigger unavailable")).toBeVisible();
      // The host row's existing Switch is the one-click disable.
      expect(screen.getByRole("switch").elements()).toHaveLength(0);
    });
  });

  describe("usage limit banner notices", () => {
    it("announces a quiet failover onto another account", async () => {
      using _state = seedPhase2({
        notices: [{ kind: "failover", runId, accountLabel: "Backup" }],
      });
      await using screen = await renderSlot(
        <UsageLimitBannerSlot runId={runId} errorCode="usage_limit" />,
      );

      await expect.element(screen.getByText("Switched to another account")).toBeVisible();
      await expect
        .element(screen.getByText("Continuing on Backup after a usage limit."))
        .toBeVisible();
      expect(screen.getByRole("button", { name: "Review" }).elements()).toHaveLength(0);
    });

    it("asks for a human check when a step may have run before the drop", async () => {
      using _state = seedPhase2({
        notices: [{ kind: "reconcile", runId, edgeId: ParentEdgeId.make("edge:phase2-ui") }],
      });
      await using screen = await renderSlot(
        <UsageLimitBannerSlot runId={runId} errorCode="usage_limit" />,
      );

      await expect.element(screen.getByText("Needs your check")).toBeVisible();
      await expect
        .element(
          screen.getByText(
            "A step may have run before the connection dropped. Review before resuming.",
          ),
        )
        .toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Review" })).toBeVisible();
    });

    it("renders nothing when the notices belong to another run", async () => {
      const otherRunId = RunId.make("run:phase2-other");
      using _state = seedPhase2({
        notices: [
          { kind: "failover", runId: otherRunId, accountLabel: "Backup" },
          { kind: "reconcile", runId: otherRunId, edgeId: ParentEdgeId.make("edge:other") },
        ],
      });
      await using screen = await renderSlot(
        <UsageLimitBannerSlot runId={runId} errorCode="usage_limit" />,
      );

      expect(screen.container.innerHTML).toBe("");
    });
  });
  describe("live commands", () => {
    it("releases a pinned account by switching the thread to a ready one", async () => {
      const threadId = ThreadId.make("thread:pinned");
      using _state = seedPhase2({ pools: [accountPool({ threadId })] });
      const getStatus = fakeCommand(() =>
        Effect.succeed({
          threadId,
          providerDriver: ProviderDriverKind.make("claudeAgent"),
          activeHandleId: handle("Work"),
          accountEpoch: AccountEpoch.make(3),
          humanFloorEpoch: AccountEpoch.make(3),
          activeRunId: runId,
          state: "BOUND" as const,
          cooldowns: [],
          updatedAt: "2026-12-16T12:00:00.000Z",
        }),
      );
      const switchHumanAccount = fakeCommand(() =>
        Effect.succeed({
          threadId,
          activeHandleId: handle("Personal"),
          accountEpoch: AccountEpoch.make(4),
          humanFloorEpoch: AccountEpoch.make(4),
        }),
      );
      await using screen = await renderSlot(
        <AccountPoolSlot
          environmentId={environmentId}
          readOnly={false}
          commands={{
            getStatus: getStatus.command,
            switchHumanAccount: switchHumanAccount.command,
          }}
        />,
      );

      await userEvent.click(screen.getByRole("button", { expanded: false }));
      const release = screen.getByRole("button", { name: "Release" });
      await expect.element(release).toBeEnabled();
      expect(getStatus.calls[0]?.input).toEqual({
        threadId,
        providerDriver: ProviderDriverKind.make("claudeAgent"),
      });
      await expect
        .poll(() => appAtomRegistry.get(phase2FailoverPoolsAtom)[0]?.activeRunId)
        .toBe(runId);

      await userEvent.click(release);

      await expect
        .poll(() => appAtomRegistry.get(phase2FailoverPoolsAtom)[0]?.pinnedHandleId)
        .toBe(handle("Personal"));
      expect(appAtomRegistry.get(phase2FailoverPoolsAtom)[0]).toMatchObject({
        state: "BOUND",
        pinnedHandleId: handle("Personal"),
      });
      expect(
        appAtomRegistry
          .get(phase2FailoverPoolsAtom)[0]
          ?.accounts.find((account) => account.handleId === handle("Personal"))?.status,
      ).toBe("active");
      await expect
        .poll(() => screen.getByText("Pinned by you").element().closest("li")?.textContent)
        .toContain("Personal");
      expect(currentRows(screen)).toEqual([expect.stringContaining("Personal")]);
      expect(switchHumanAccount.calls).toEqual([
        {
          environmentId,
          input: {
            threadId,
            providerDriver: ProviderDriverKind.make("claudeAgent"),
            targetHandleId: handle("Personal"),
            activeRunId: runId,
          },
        },
      ]);
    });

    it("keeps Release disabled for a read-only viewer", async () => {
      using _state = seedPhase2({
        pools: [accountPool({ threadId: ThreadId.make("thread:pinned") })],
      });
      const getStatus = fakeCommand(() => Effect.fail(new FakeRpcError({ reason: "offline" })));
      const switchHumanAccount = fakeCommand(() =>
        Effect.fail(new FakeRpcError({ reason: "unreachable" })),
      );
      await using screen = await renderSlot(
        <AccountPoolSlot
          environmentId={environmentId}
          readOnly
          commands={{
            getStatus: getStatus.command,
            switchHumanAccount: switchHumanAccount.command,
          }}
        />,
      );

      await userEvent.click(screen.getByRole("button", { expanded: false }));
      await expect.element(screen.getByRole("button", { name: "Release" })).toBeDisabled();
      expect(switchHumanAccount.calls).toHaveLength(0);
    });

    it("reconciles the edge from Review and clears the settled notice", async () => {
      const edgeId = ParentEdgeId.make("edge:phase2-ui");
      using _state = seedPhase2({
        notices: [
          {
            kind: "reconcile",
            runId,
            edgeId,
            environmentId,
            expectedLeaseGeneration: LeaseGeneration.make(3),
            effectClass: "EXTERNAL_SIDE_EFFECT",
          },
        ],
      });
      const reconcileEdge = fakeCommand(() =>
        Effect.succeed({
          edgeId,
          state: "ADOPTED" as const,
          leaseGeneration: LeaseGeneration.make(1),
          adoptedReceipt: null,
        }),
      );
      await using screen = await renderSlot(
        <FailoverReconcileBannerSlot
          runId={runId}
          controlCommands={{ reconcileEdge: reconcileEdge.command }}
        />,
      );

      const review = screen.getByRole("button", { name: "Review" });
      await expect.element(review).toBeEnabled();
      await userEvent.click(review);

      await expect.element(screen.getByText("Needs your check")).not.toBeInTheDocument();
      expect(reconcileEdge.calls).toEqual([
        {
          environmentId,
          input: {
            edgeId,
            expectedLeaseGeneration: LeaseGeneration.make(3),
            effectClass: "EXTERNAL_SIDE_EFFECT",
          },
        },
      ]);
      expect(appAtomRegistry.get(phase2BannerNoticesAtom)).toEqual([]);
    });

    it("keeps Review disabled for a notice without the lease generation it fences on", async () => {
      using _state = seedPhase2({
        notices: [
          { kind: "reconcile", runId, edgeId: ParentEdgeId.make("edge:no-lease"), environmentId },
        ],
      });
      const reconcileEdge = fakeCommand(() =>
        Effect.fail(new FakeRpcError({ reason: "must not be called" })),
      );
      await using screen = await renderSlot(
        <FailoverReconcileBannerSlot
          runId={runId}
          controlCommands={{ reconcileEdge: reconcileEdge.command }}
        />,
      );

      await expect.element(screen.getByRole("button", { name: "Review" })).toBeDisabled();
      expect(reconcileEdge.calls).toHaveLength(0);
    });

    it("shows a live job memory badge for event triggers and nothing when empty", async () => {
      const taskId = ScheduledTaskId.make("task:on-push");
      const readJobMemory = fakeCommand(() =>
        Effect.succeed({
          taskId,
          contentMd: "last seen push: main",
          byteLen: 2_048,
          maxBytes: 32_768,
          updatedAt: "2026-12-16T12:00:00.000Z",
        }),
      );
      const commands = { readJobMemory: readJobMemory.command };
      {
        using _state = seedPhase2({});
        await using empty = await renderSlot(
          <TriggerBadgeSlot environmentIds={[environmentId]} commands={commands} />,
        );
        expect(empty.container.innerHTML).toBe("");
        expect(readJobMemory.calls).toHaveLength(0);
      }

      using _state = seedPhase2({
        triggers: [
          {
            kind: "event",
            environmentId,
            taskTitle: "Review pushes",
            rule: {
              taskId,
              source: "push",
              coalesceWindowSeconds: 30,
              dedupeTtlSeconds: 600,
              missedRunPolicy: { graceMs: 0, spreadMs: 0, coalescePolicy: "latest" },
              enabled: true,
            },
          },
        ],
      });
      await using screen = await renderSlot(
        <TriggerBadgeSlot environmentIds={[environmentId]} commands={commands} />,
      );

      await expect.element(screen.getByText(/^Memory .+ of .+/)).toBeVisible();
      expect(readJobMemory.calls).toEqual([
        { environmentId, input: { taskId, metadataOnly: true } },
      ]);
      expect(screen.getByRole("switch").elements()).toHaveLength(0);
    });

    describe("pools derived from enabled instances and live status", () => {
      const claude = ProviderDriverKind.make("claudeAgent");
      const threadId = ThreadId.make("thread:explicit");
      const instances: readonly AccountPoolInstance[] = [
        { instanceId: ProviderInstanceId.make("claude_work"), driver: claude, label: "Work" },
        { instanceId: ProviderInstanceId.make("claude_spare"), driver: claude, label: "Spare" },
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          label: "Codex",
        },
      ];
      const workHandle = AccountHandleId.make("claude_work");
      const spareHandle = AccountHandleId.make("claude_spare");
      const liveStatus = (
        overrides: {
          activeRunId?: RunId | null;
          canSwitchAccount?: boolean | "absent";
        } = {},
      ) => {
        const { canSwitchAccount = true } = overrides;
        return fakeCommand(() =>
          Effect.succeed({
            threadId,
            providerDriver: claude,
            activeHandleId: workHandle,
            accountEpoch: AccountEpoch.make(2),
            humanFloorEpoch: AccountEpoch.make(2),
            activeRunId: overrides.activeRunId ?? null,
            state: "BOUND" as const,
            cooldowns: [],
            updatedAt: "2026-12-16T12:00:00.000Z",
            ...(canSwitchAccount === "absent" ? {} : { canSwitchAccount }),
          }),
        );
      };
      const rejectSwitch = () =>
        fakeCommand(() => Effect.fail(new FakeRpcError({ reason: "must not be called" })));

      it("renders a pool from live status without writing the shared pool atom", async () => {
        using _state = seedPhase2({});
        const getStatus = fakeCommand(() =>
          Effect.succeed({
            threadId,
            providerDriver: claude,
            activeHandleId: workHandle,
            accountEpoch: AccountEpoch.make(2),
            humanFloorEpoch: AccountEpoch.make(2),
            activeRunId: null,
            state: "BOUND" as const,
            canSwitchAccount: true,
            cooldowns: [
              {
                handleId: spareHandle,
                providerDriver: claude,
                resetsAt,
                attemptCount: 1,
                exhaustedUntil: null,
              },
            ],
            updatedAt: "2026-12-16T12:00:00.000Z",
          }),
        );
        const switchHumanAccount = fakeCommand(() =>
          Effect.succeed({
            threadId,
            activeHandleId: spareHandle,
            accountEpoch: AccountEpoch.make(3),
            humanFloorEpoch: AccountEpoch.make(3),
          }),
        );
        await using screen = await renderSlot(
          <AccountPoolSlot
            environmentId={environmentId}
            readOnly={false}
            instances={instances}
            threadId={threadId}
            commands={{
              getStatus: getStatus.command,
              switchHumanAccount: switchHumanAccount.command,
            }}
          />,
        );

        await expect.element(screen.getByText("1 of 2 ready")).toBeVisible();
        // A single-instance driver forms no pool and is never asked about.
        expect(getStatus.calls).toEqual([
          { environmentId, input: { threadId, providerDriver: claude } },
        ]);
        await userEvent.click(screen.getByRole("button", { expanded: false }));
        await expect.element(screen.getByText(/^Cooling down · resets .+/)).toBeVisible();
        await expect
          .poll(() => screen.getByText("Pinned by you").element().closest("li")?.textContent)
          .toContain("Work");
        expect(currentRows(screen)).toEqual([expect.stringContaining("Work")]);
        expect(textOf(screen)).not.toMatch(/claude_|thread:|@/);

        // Only the ready Work pin exists, so Release has no ready target yet.
        await expect.element(screen.getByRole("button", { name: "Release" })).toBeDisabled();
        expect(switchHumanAccount.calls).toHaveLength(0);
        expect(appAtomRegistry.get(phase2FailoverPoolsAtom)).toEqual([]);
      });

      it("releases a derived pin onto the other enabled instance", async () => {
        using _state = seedPhase2({});
        const getStatus = liveStatus();
        const switchHumanAccount = fakeCommand(() =>
          Effect.succeed({
            threadId,
            activeHandleId: spareHandle,
            accountEpoch: AccountEpoch.make(3),
            humanFloorEpoch: AccountEpoch.make(3),
          }),
        );
        await using screen = await renderSlot(
          <AccountPoolSlot
            environmentId={environmentId}
            readOnly={false}
            instances={instances}
            threadId={threadId}
            commands={{
              getStatus: getStatus.command,
              switchHumanAccount: switchHumanAccount.command,
            }}
          />,
        );

        await expect.element(screen.getByText("2 of 2 ready")).toBeVisible();
        await userEvent.click(screen.getByRole("button", { expanded: false }));
        await expect.poll(() => currentRows(screen)).toEqual([expect.stringContaining("Work")]);
        await userEvent.click(screen.getByRole("button", { name: "Release" }));

        await expect
          .poll(() => screen.getByText("Pinned by you").element().closest("li")?.textContent)
          .toContain("Spare");
        expect(currentRows(screen)).toEqual([expect.stringContaining("Spare")]);
        await userEvent.click(screen.getByRole("button", { expanded: true }));
        await userEvent.click(screen.getByRole("button", { expanded: false }));
        await expect.poll(() => currentRows(screen)).toEqual([expect.stringContaining("Spare")]);
        expect(switchHumanAccount.calls).toEqual([
          {
            environmentId,
            input: {
              threadId,
              providerDriver: claude,
              targetHandleId: spareHandle,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(2),
              expectedHandleId: workHandle,
            },
          },
        ]);
        expect(appAtomRegistry.get(phase2FailoverPoolsAtom)).toEqual([]);
      });

      const renderRelease = (
        result: {
          readonly threadId: ThreadId;
          readonly activeHandleId: AccountHandleId;
          readonly accountEpoch: number;
          readonly humanFloorEpoch: number;
        },
        poolInstances: readonly AccountPoolInstance[] = instances,
      ) => {
        const switchHumanAccount = fakeCommand(() =>
          Effect.succeed({
            ...result,
            accountEpoch: AccountEpoch.make(result.accountEpoch),
            humanFloorEpoch: AccountEpoch.make(result.humanFloorEpoch),
          }),
        );
        const mounted = renderSlot(
          <AccountPoolSlot
            environmentId={environmentId}
            readOnly={false}
            instances={poolInstances}
            threadId={threadId}
            commands={{
              getStatus: liveStatus().command,
              switchHumanAccount: switchHumanAccount.command,
            }}
          />,
        );
        return { switchHumanAccount, mounted };
      };

      it("drops the pin without re-pinning when the server released it", async () => {
        using _state = seedPhase2({});
        const { switchHumanAccount, mounted } = renderRelease({
          threadId,
          activeHandleId: spareHandle,
          accountEpoch: 3,
          humanFloorEpoch: 2,
        });
        await using screen = await mounted;

        await expect.element(screen.getByText("2 of 2 ready")).toBeVisible();
        await userEvent.click(screen.getByRole("button", { expanded: false }));
        await userEvent.click(screen.getByRole("button", { name: "Release" }));

        await expect.poll(() => switchHumanAccount.calls).toHaveLength(1);
        await expect.poll(() => screen.getByText("Pinned by you").elements()).toHaveLength(0);
        expect(screen.getByRole("button", { name: "Release" }).elements()).toHaveLength(0);
        expect(screen.getByText("Spare").element().closest("li")?.textContent).not.toContain(
          "Pinned",
        );
        expect(currentRows(screen)).toEqual([expect.stringContaining("Spare")]);
      });

      it.each([
        [
          "another thread",
          {
            threadId: ThreadId.make("thread:other"),
            activeHandleId: spareHandle,
            accountEpoch: 3,
            humanFloorEpoch: 2,
          },
        ],
        [
          "another account",
          { threadId, activeHandleId: workHandle, accountEpoch: 3, humanFloorEpoch: 2 },
        ],
        [
          "a stale epoch",
          { threadId, activeHandleId: spareHandle, accountEpoch: 2, humanFloorEpoch: 1 },
        ],
        [
          "a floor above the epoch",
          { threadId, activeHandleId: spareHandle, accountEpoch: 3, humanFloorEpoch: 4 },
        ],
      ])("keeps the shown pin when a release answer names %s", async (_name, result) => {
        using _state = seedPhase2({});
        const { switchHumanAccount, mounted } = renderRelease(result);
        await using screen = await mounted;

        await expect.element(screen.getByText("2 of 2 ready")).toBeVisible();
        await userEvent.click(screen.getByRole("button", { expanded: false }));
        await userEvent.click(screen.getByRole("button", { name: "Release" }));

        await expect.poll(() => switchHumanAccount.calls).toHaveLength(1);
        await expect.element(screen.getByRole("button", { name: "Release" })).toBeEnabled();
        expect(screen.getByText("Pinned by you").element().closest("li")?.textContent).toContain(
          "Work",
        );
        expect(currentRows(screen)).toEqual([expect.stringContaining("Work")]);
      });

      it("keeps Release disabled when the pin is not the thread's current instance", async () => {
        using _state = seedPhase2({});
        const { switchHumanAccount, mounted } = renderRelease(
          { threadId, activeHandleId: spareHandle, accountEpoch: 3, humanFloorEpoch: 3 },
          instances.map((instance) =>
            instance.label === "Spare" ? { ...instance, active: true } : instance,
          ),
        );
        await using screen = await mounted;

        await expect.element(screen.getByText("2 of 2 ready")).toBeVisible();
        await userEvent.click(screen.getByRole("button", { expanded: false }));
        await expect.element(screen.getByRole("button", { name: "Release" })).toBeDisabled();
        expect(switchHumanAccount.calls).toHaveLength(0);
      });

      it("keeps Release disabled while the thread has a running turn", async () => {
        using _state = seedPhase2({});
        const switchHumanAccount = rejectSwitch();
        await using screen = await renderSlot(
          <AccountPoolSlot
            environmentId={environmentId}
            readOnly={false}
            instances={instances}
            threadId={threadId}
            commands={{
              getStatus: liveStatus({ activeRunId: runId }).command,
              switchHumanAccount: switchHumanAccount.command,
            }}
          />,
        );

        await userEvent.click(screen.getByRole("button", { expanded: false }));
        await expect.element(screen.getByRole("button", { name: "Release" })).toBeDisabled();
        expect(switchHumanAccount.calls).toHaveLength(0);
      });

      it.each([
        ["an older host without the switch flag", "absent" as const],
        ["a host that cannot switch now", false],
      ])("keeps the pool read-only for %s", async (_name, canSwitchAccount) => {
        using _state = seedPhase2({});
        const switchHumanAccount = rejectSwitch();
        await using screen = await renderSlot(
          <AccountPoolSlot
            environmentId={environmentId}
            readOnly={false}
            instances={instances}
            threadId={threadId}
            commands={{
              getStatus: liveStatus({ canSwitchAccount }).command,
              switchHumanAccount: switchHumanAccount.command,
            }}
          />,
        );

        await expect.element(screen.getByText("2 of 2 ready")).toBeVisible();
        await userEvent.click(screen.getByRole("button", { expanded: false }));
        await expect
          .poll(() => screen.getByText("Pinned by you").element().closest("li")?.textContent)
          .toContain("Work");
        expect(currentRows(screen)).toEqual([expect.stringContaining("Work")]);
        await expect.element(screen.getByRole("button", { name: "Release" })).toBeDisabled();
        expect(switchHumanAccount.calls).toHaveLength(0);
      });

      it("stays quiet without a thread, without permission, or when status fails", async () => {
        using _state = seedPhase2({});
        const denied = liveStatus();
        const deniedCommand = { ...denied.command, permissionAtom: () => Atom.make(false) };
        const failing = fakeCommand(() => Effect.fail(new FakeRpcError({ reason: "offline" })));
        const noThread = liveStatus();
        await using screen = await renderSlot(
          <>
            <AccountPoolSlot
              environmentId={environmentId}
              readOnly={false}
              instances={instances}
              commands={{ getStatus: noThread.command, switchHumanAccount: rejectSwitch().command }}
            />
            <AccountPoolSlot
              environmentId={environmentId}
              readOnly={false}
              instances={instances}
              threadId={threadId}
              commands={{ getStatus: deniedCommand, switchHumanAccount: rejectSwitch().command }}
            />
            <AccountPoolSlot
              environmentId={environmentId}
              readOnly={false}
              instances={instances}
              threadId={threadId}
              commands={{ getStatus: failing.command, switchHumanAccount: rejectSwitch().command }}
            />
          </>,
        );

        await expect.poll(() => failing.calls).toHaveLength(1);
        expect(noThread.calls).toHaveLength(0);
        expect(denied.calls).toHaveLength(0);
        expect(screen.container.textContent).toBe("");
      });

      it("discards a derived pool when read permission is revoked, even after it returns", async () => {
        using _state = seedPhase2({});
        const mayRead = Atom.make(true).pipe(Atom.keepAlive);
        let answer = true;
        const getStatus = fakeCommand(
          () =>
            answer
              ? Effect.succeed({
                  threadId,
                  providerDriver: claude,
                  activeHandleId: workHandle,
                  accountEpoch: AccountEpoch.make(2),
                  humanFloorEpoch: AccountEpoch.make(2),
                  activeRunId: null,
                  state: "BOUND" as const,
                  cooldowns: [],
                  updatedAt: "2026-12-16T12:00:00.000Z",
                })
              : Effect.fail(new FakeRpcError({ reason: "offline" })),
          mayRead,
        );
        await using screen = await renderSlot(
          <AccountPoolSlot
            environmentId={environmentId}
            readOnly={false}
            instances={instances}
            threadId={threadId}
            commands={{ getStatus: getStatus.command, switchHumanAccount: rejectSwitch().command }}
          />,
        );
        await expect.element(screen.getByText("2 of 2 ready")).toBeVisible();

        await act(() => appAtomRegistry.set(mayRead, false));
        expect(screen.container.textContent).toBe("");
        answer = false;
        await act(() => appAtomRegistry.set(mayRead, true));
        await expect.poll(() => getStatus.calls).toHaveLength(2);
        expect(screen.container.textContent).toBe("");
      });

      describe("pinning the thread's current instance", () => {
        const activeWork = instances.map((instance) =>
          instance.label === "Work" ? { ...instance, active: true } : instance,
        );
        const neutral: FailoverStatus = {
          threadId,
          providerDriver: claude,
          activeHandleId: null,
          accountEpoch: AccountEpoch.make(0),
          humanFloorEpoch: AccountEpoch.make(0),
          activeRunId: null,
          state: "BOUND",
          cooldowns: [],
          updatedAt: "2026-12-16T12:00:00.000Z",
        };
        const pinned: SwitchHumanAccountResult = {
          threadId,
          activeHandleId: workHandle,
          accountEpoch: AccountEpoch.make(1),
          humanFloorEpoch: AccountEpoch.make(1),
        };
        const renderPin = (options: {
          readonly canSwitchAccount?: boolean | "absent";
          readonly status?: Partial<FailoverStatus>;
          readonly instances?: readonly AccountPoolInstance[];
          readonly readOnly?: boolean;
          readonly maySwitch?: boolean;
          readonly answer?: Effect.Effect<SwitchHumanAccountResult, FakeRpcError>;
        }) => {
          const switchHumanAccount = fakeCommand(
            () => options.answer ?? Effect.succeed(pinned),
            Atom.make(options.maySwitch ?? true),
          );
          const { canSwitchAccount = true } = options;
          const status: FailoverStatus = {
            ...neutral,
            ...(canSwitchAccount === "absent" ? {} : { canSwitchAccount }),
            ...options.status,
          };
          const mounted = renderSlot(
            <AccountPoolSlot
              environmentId={environmentId}
              readOnly={options.readOnly ?? false}
              instances={options.instances ?? activeWork}
              threadId={threadId}
              commands={{
                getStatus: fakeCommand(() => Effect.succeed(status)).command,
                switchHumanAccount: switchHumanAccount.command,
              }}
            />,
          );
          return { switchHumanAccount, mounted };
        };

        it("pins only the thread's current instance on an explicit click", async () => {
          using _state = seedPhase2({});
          const { switchHumanAccount, mounted } = renderPin({});
          await using screen = await mounted;

          await expect.element(screen.getByText("2 of 2 ready")).toBeVisible();
          expect(screen.getByRole("button", { name: "Pin" }).elements()).toHaveLength(0);
          await userEvent.click(screen.getByRole("button", { expanded: false }));
          const pin = screen.getByRole("button", { name: "Pin" });
          expect(pin.elements()).toHaveLength(1);
          expect(pin.element().closest("li")?.textContent).toContain("Work");
          expect(switchHumanAccount.calls).toHaveLength(0);

          await userEvent.click(pin);
          await expect
            .poll(() => screen.getByText("Pinned by you").element().closest("li")?.textContent)
            .toContain("Work");
          expect(switchHumanAccount.calls).toEqual([
            {
              environmentId,
              input: {
                threadId,
                providerDriver: claude,
                targetHandleId: workHandle,
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(0),
                expectedHandleId: workHandle,
              },
            },
          ]);
          expect(screen.getByRole("button", { name: "Pin" }).elements()).toHaveLength(0);
          expect(currentRows(screen)).toEqual([expect.stringContaining("Work")]);
          await expect.element(screen.getByRole("button", { name: "Release" })).toBeEnabled();
          expect(appAtomRegistry.get(phase2FailoverPoolsAtom)).toEqual([]);
        });

        it.each<[string, Parameters<typeof renderPin>[0]]>([
          ["no current instance", { instances }],
          [
            "two current instances",
            { instances: instances.map((instance) => ({ ...instance, active: true })) },
          ],
          [
            "a cooling-down current instance",
            {
              status: {
                cooldowns: [
                  {
                    handleId: workHandle,
                    providerDriver: claude,
                    resetsAt,
                    attemptCount: 1,
                    exhaustedUntil: null,
                  },
                ],
              },
            },
          ],
          ["a running turn", { status: { activeRunId: runId } }],
          ["a bound handle", { status: { activeHandleId: workHandle } }],
          [
            "a later unpinned epoch",
            {
              status: {
                activeHandleId: workHandle,
                accountEpoch: AccountEpoch.make(2),
                humanFloorEpoch: AccountEpoch.make(1),
              },
            },
          ],
          ["a paused pool", { status: { state: "PAUSED_EXHAUSTED" } }],
          ["a read-only viewer", { readOnly: true }],
          ["no switch permission", { maySwitch: false }],
          ["an older host without the switch flag", { canSwitchAccount: "absent" }],
          ["a host that cannot switch now", { canSwitchAccount: false }],
        ])("offers no Pin with %s", async (_name, options) => {
          using _state = seedPhase2({});
          const { switchHumanAccount, mounted } = renderPin(options);
          await using screen = await mounted;

          await expect.element(screen.getByText(/of 2 ready|paused/)).toBeVisible();
          await userEvent.click(screen.getByRole("button", { expanded: false }));
          await expect.element(screen.getByText("Spare")).toBeVisible();
          expect(screen.getByRole("button", { name: "Pin" }).elements()).toHaveLength(0);
          expect(switchHumanAccount.calls).toHaveLength(0);
        });

        it.each<[string, Effect.Effect<SwitchHumanAccountResult, FakeRpcError>]>([
          ["an error", Effect.fail(new FakeRpcError({ reason: "old host" }))],
          [
            "another thread",
            Effect.succeed({ ...pinned, threadId: ThreadId.make("thread:other") }),
          ],
          ["another account", Effect.succeed({ ...pinned, activeHandleId: spareHandle })],
          [
            "an unadvanced epoch",
            Effect.succeed({
              ...pinned,
              accountEpoch: AccountEpoch.make(0),
              humanFloorEpoch: AccountEpoch.make(0),
            }),
          ],
          [
            "a floor below the epoch",
            Effect.succeed({ ...pinned, humanFloorEpoch: AccountEpoch.make(0) }),
          ],
        ])("shows no pin when the answer is %s", async (_name, answer) => {
          using _state = seedPhase2({});
          const { switchHumanAccount, mounted } = renderPin({ answer });
          await using screen = await mounted;

          await expect.element(screen.getByText("2 of 2 ready")).toBeVisible();
          await userEvent.click(screen.getByRole("button", { expanded: false }));
          await userEvent.click(screen.getByRole("button", { name: "Pin" }));

          await expect.poll(() => switchHumanAccount.calls).toHaveLength(1);
          await expect.element(screen.getByRole("button", { name: "Pin" })).toBeEnabled();
          expect(screen.getByText("Pinned by you").elements()).toHaveLength(0);
          expect(currentRows(screen)).toEqual([]);
          expect(screen.getByRole("button", { name: "Release" }).elements()).toHaveLength(0);
        });
      });

      it("renders nothing from the settings slot without an explicit thread", async () => {
        using _state = seedPhase2({});
        await using screen = await renderSlot(
          <Phase2ProviderSettingsSlot
            environmentId={environmentId}
            readOnly={false}
            instances={instances}
          />,
        );
        expect(screen.container.textContent).toBe("");
      });
    });

    it("badges a listed webhook task's own memory and nothing for other schedules", async () => {
      using _state = seedPhase2({});
      const webhookTaskId = ScheduledTaskId.make("task:webhook");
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
      await using screen = await renderSlot(
        <>
          <ScheduledTaskMemoryBadge
            environmentId={environmentId}
            task={{ id: webhookTaskId, schedule: { type: "webhook", signature: null } }}
            commands={commands}
          />
          <ScheduledTaskMemoryBadge
            environmentId={environmentId}
            task={{
              id: ScheduledTaskId.make("task:interval"),
              schedule: { type: "interval", everyMs: 60_000 },
            }}
            commands={commands}
          />
        </>,
      );

      await expect.element(screen.getByText(/^Memory .+ of .+/)).toBeVisible();
      expect(screen.getByText(/^Memory /).elements()).toHaveLength(1);
      expect(readJobMemory.calls).toEqual([
        { environmentId, input: { taskId: webhookTaskId, metadataOnly: true } },
      ]);
      expect(appAtomRegistry.get(phase2AutomationEventsAtom)).toEqual([]);
      expect(screen.getByText(/^On /).elements()).toHaveLength(0);
    });

    it("drops a webhook memory badge when its environment or permission changes", async () => {
      using _state = seedPhase2({});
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
            : Effect.fail(new FakeRpcError({ reason: "offline" })),
        mayRead,
      );
      const badge = (target: EnvironmentId) => (
        <ScheduledTaskMemoryBadge
          environmentId={target}
          task={{ id: taskId, schedule: { type: "webhook", signature: null } }}
          commands={{ readJobMemory: readJobMemory.command }}
        />
      );
      await using screen = await renderSlot(badge(environmentId));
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

    it("hides a webhook task's memory badge without read permission", async () => {
      using _state = seedPhase2({});
      const readJobMemory = fakeCommand(
        () => Effect.fail(new FakeRpcError({ reason: "must not be called" })),
        Atom.make(false),
      );
      await using screen = await renderSlot(
        <ScheduledTaskMemoryBadge
          environmentId={environmentId}
          task={{
            id: ScheduledTaskId.make("task:webhook"),
            schedule: { type: "webhook", signature: null },
          }}
          commands={{ readJobMemory: readJobMemory.command }}
        />,
      );
      expect(screen.container.textContent).toBe("");
      expect(readJobMemory.calls).toHaveLength(0);
    });
  });
});
