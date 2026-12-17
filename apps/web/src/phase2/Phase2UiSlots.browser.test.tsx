import {
  AccountHandleId,
  EnvironmentId,
  GrantEpoch,
  ParentEdgeId,
  ProjectId,
  ProviderDriverKind,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import {
  Phase2CommandPaletteSlot,
  Phase2ProviderSettingsSlot,
  Phase2ScheduledTasksSlot,
  renderPhase2UsageLimitBannerSlot,
  type Phase2UsageLimitBannerSlotProps,
} from "./Phase2UiSlots";
import {
  phase2AutomationEventsAtom,
  phase2BannerNoticesAtom,
  phase2FailoverPoolsAtom,
  phase2SearchResultsAtom,
  type Phase2AccountPool,
  type Phase2BannerNotice,
  type Phase2PastSessionHit,
  type Phase2PastSessions,
  type Phase2TaskTrigger,
} from "./phase2UiState";

const environmentId = EnvironmentId.make("environment:phase2-ui");
const runId = RunId.make("run:phase2-ui");
const query = "redirect";

interface Phase2Seed {
  readonly search?: Phase2PastSessions;
  readonly pools?: readonly Phase2AccountPool[];
  readonly triggers?: readonly Phase2TaskTrigger[];
  readonly notices?: readonly Phase2BannerNotice[];
}

/** Seeds the shared registry for one test and restores the default-off state on dispose. */
function seedPhase2(seed: Phase2Seed): Disposable {
  appAtomRegistry.set(phase2SearchResultsAtom, seed.search ?? null);
  appAtomRegistry.set(phase2FailoverPoolsAtom, seed.pools ?? []);
  appAtomRegistry.set(phase2AutomationEventsAtom, seed.triggers ?? []);
  appAtomRegistry.set(phase2BannerNoticesAtom, seed.notices ?? []);
  return {
    [Symbol.dispose]() {
      appAtomRegistry.set(phase2SearchResultsAtom, null);
      appAtomRegistry.set(phase2FailoverPoolsAtom, []);
      appAtomRegistry.set(phase2AutomationEventsAtom, []);
      appAtomRegistry.set(phase2BannerNoticesAtom, []);
    },
  };
}

function UsageLimitBannerSlot(props: Phase2UsageLimitBannerSlotProps) {
  return renderPhase2UsageLimitBannerSlot(props);
}

// The slots read no route and render no links, so they mount without a router.
const renderSlot = (ui: ReactNode) =>
  render(<AppAtomRegistryProvider>{ui}</AppAtomRegistryProvider>, { router: false });

function pastSessionHit(
  overrides: Pick<Phase2PastSessionHit, "title" | "snippet" | "projectName" | "providerDriver"> & {
    readonly id: string;
  },
): Phase2PastSessionHit {
  const projectId = ProjectId.make(`project:${overrides.projectName}`);
  return {
    threadId: ThreadId.make(`thread:${overrides.id}`),
    projectId,
    providerDriver: overrides.providerDriver,
    sourceKind: "message",
    title: overrides.title,
    snippet: overrides.snippet,
    projectName: overrides.projectName,
    rank: 0.5,
    createdAt: "2026-12-01T10:00:00.000Z",
    provenance: {
      projectId,
      sensitivityScope: "internal_engineering",
      provenanceState: "clean",
      grantEpoch: GrantEpoch.make(7),
    },
  };
}

const providerHits = [
  pastSessionHit({
    id: "claude",
    providerDriver: ProviderDriverKind.make("claudeAgent"),
    title: "Fix login redirect",
    snippet: "the redirect loop came from a stale session cookie",
    projectName: "Storefront",
  }),
  pastSessionHit({
    id: "codex",
    providerDriver: ProviderDriverKind.make("codex"),
    title: "Checkout cleanup",
    snippet: "moved the redirect after payment into the router",
    projectName: "Payments",
  }),
  pastSessionHit({
    id: "antigravity",
    providerDriver: ProviderDriverKind.make("antigravity"),
    title: "Docs migration",
    snippet: "old links now redirect to the new handbook",
    projectName: "Handbook",
  }),
];

function pastSessions(overrides: Partial<Phase2PastSessions> = {}): Phase2PastSessions {
  return {
    query,
    grantEpoch: GrantEpoch.make(7),
    verificationState: "EMIT",
    totalCount: 37,
    hits: providerHits,
    ...overrides,
  };
}

function textOf(screen: { readonly container: HTMLElement }) {
  return screen.container.textContent ?? "";
}

const handle = (label: string) => AccountHandleId.make(`handle:${label.toLowerCase()}`);
const resetsAt = "2026-12-16T14:20:00.000Z";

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
        <Phase2CommandPaletteSlot query={query} />
        <Phase2ProviderSettingsSlot environmentId={environmentId} readOnly={false} />
        <Phase2ScheduledTasksSlot environmentIds={[environmentId]} />
        <UsageLimitBannerSlot runId={runId} errorCode="usage_limit" />
      </>,
    );

    expect(screen.container.innerHTML).toBe("");
  });

  describe("command palette past sessions", () => {
    it("lists hits across providers with a provider badge, project and title · snippet", async () => {
      using _state = seedPhase2({ search: pastSessions() });
      await using screen = await renderSlot(<Phase2CommandPaletteSlot query={query} />);

      await expect.element(screen.getByText("Past sessions")).toBeVisible();
      for (const [hit, provider] of [
        [providerHits[0]!, /\bClaude\b/],
        [providerHits[1]!, /\bCodex\b/],
        [providerHits[2]!, /\bAntigravity\b/],
      ] as const) {
        await expect.element(screen.getByText(`${hit.title} · ${hit.snippet}`)).toBeVisible();
        await expect.element(screen.getByText(provider)).toBeVisible();
        expect(textOf(screen)).toContain(hit.projectName);
      }
      // Neither the total count nor a rank leaks into the palette.
      expect(textOf(screen)).not.toContain("37");
      expect(textOf(screen)).not.toContain("0.5");
    });

    it("shows at most eight rows however many hits arrive", async () => {
      const titles = [
        "Alpha",
        "Bravo",
        "Charlie",
        "Delta",
        "Echo",
        "Foxtrot",
        "Golf",
        "Hotel",
        "India",
        "Juliet",
        "Kilo",
        "Lima",
      ].map((word) => `Session ${word}`);
      const hits = titles.map((title) =>
        pastSessionHit({
          id: title,
          providerDriver: ProviderDriverKind.make("codex"),
          title,
          snippet: "a redirect note",
          projectName: "Storefront",
        }),
      );
      using _state = seedPhase2({ search: pastSessions({ hits, totalCount: hits.length }) });
      await using screen = await renderSlot(<Phase2CommandPaletteSlot query={query} />);

      await expect.element(screen.getByText("Past sessions")).toBeVisible();
      const shown = titles.filter((title) => textOf(screen).includes(title));
      expect(shown.length).toBeGreaterThan(0);
      expect(shown.length).toBeLessThanOrEqual(8);
      expect(textOf(screen)).not.toContain(String(hits.length));
    });

    it.each([
      [
        "a revoked grant epoch suppresses every hit",
        pastSessions({ verificationState: "SUPPRESS_ALL" }),
      ],
      [
        "unknown provenance on a hit",
        pastSessions({
          hits: providerHits.map((hit) => ({
            ...hit,
            provenance: { ...hit.provenance, provenanceState: "unknown" as const },
          })),
        }),
      ],
    ])("collapses to one muted row when %s", async (_name, search) => {
      using _state = seedPhase2({ search });
      await using screen = await renderSlot(<Phase2CommandPaletteSlot query={query} />);

      await expect.element(screen.getByText("Search unavailable for this scope")).toBeVisible();
      for (const hit of providerHits) {
        expect(textOf(screen)).not.toContain(hit.snippet);
        expect(textOf(screen)).not.toContain(hit.title);
      }
      expect(textOf(screen)).not.toMatch(/\d/);
    });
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
});
