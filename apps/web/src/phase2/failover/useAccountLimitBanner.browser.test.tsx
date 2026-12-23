import {
  AccountEpoch,
  AccountHandleId,
  type FailoverStatus,
  type SetAccountPinInput,
} from "@t3tools/contracts/phase2/failover";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  LeaseGeneration,
  ParentEdgeId,
  type ReviewEdgeSummary,
} from "@t3tools/contracts/phase2/control";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { ComposerBannerStackItem } from "../../components/chat/ComposerBannerStack";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { fakeCommand } from "../fakeCommand.testkit";
import {
  useAccountLimitBanner,
  type AccountLimitCommands,
  type AccountLimitScope,
} from "./useAccountLimitBanner";

const environmentId = EnvironmentId.make("environment-limit");
const threadId = ThreadId.make("thread-limit");
const childThreadId = ThreadId.make("thread-limit-child");
const limitedRunId = RunId.make("run:limited");
const continuationRunId = RunId.make("run:continuation");
const providerDriver = ProviderDriverKind.make("codex");
const own = ProviderInstanceId.make("codex");
const other = ProviderInstanceId.make("codex_opaque7f3a");

const usageLimitBanner: ComposerBannerStackItem = {
  id: "usage-limit-recovery:run:limited",
  variant: "warning",
  icon: null,
  title: "Usage limit reached",
  description: "Resets 14:20",
};

function accountStatus(overrides: Partial<FailoverStatus> = {}): FailoverStatus {
  return {
    threadId,
    providerDriver,
    activeHandleId: AccountHandleId.make(other),
    accountEpoch: AccountEpoch.make(1),
    pinned: false,
    rotatedFromRunId: limitedRunId,
    state: "ROTATED",
    nextResetAt: null,
    cooldowns: [],
    updatedAt: "2026-12-17T10:00:00.000Z",
    ...overrides,
  };
}

function limitScope(
  options: { readonly continued?: boolean; readonly otherName?: string } = {},
): AccountLimitScope {
  const { continued = false, otherName = "Backup" } = options;
  const limited = {
    id: limitedRunId,
    completedAt: null,
    userMessageId: MessageId.make("message:person"),
    providerInstanceId: own,
  };
  const continuation = {
    id: continuationRunId,
    completedAt: null,
    userMessageId: MessageId.make(`failover-resume:${threadId}:${limitedRunId}:1`),
    providerInstanceId: other,
  };
  return {
    environmentId,
    threadId,
    limitedRunId: continued ? null : limitedRunId,
    latestRunId: continued ? continuationRunId : limitedRunId,
    runs: continued ? [limited, continuation] : [limited],
    providerInstances: [
      { instanceId: own, driverKind: providerDriver, displayName: "Main" },
      { instanceId: other, driverKind: providerDriver, displayName: otherName },
    ],
  };
}

function Banner(props: {
  readonly banner: ComposerBannerStackItem | null;
  readonly scope: AccountLimitScope;
  readonly commands: AccountLimitCommands;
}) {
  const item = useAccountLimitBanner(props.banner, props.scope, props.commands);
  return item === null ? null : (
    <div>
      <p>{item.title}</p>
      <p>{item.description}</p>
      {item.children}
    </div>
  );
}

function mount(options: {
  readonly scope?: AccountLimitScope;
  readonly banner?: ComposerBannerStackItem | null;
  readonly status?: Effect.Effect<FailoverStatus>;
  readonly edges?: readonly ReviewEdgeSummary[];
  readonly mayReadStatus?: Atom.Atom<boolean>;
}) {
  const getStatus = fakeCommand(
    () => options.status ?? Effect.succeed(accountStatus({ rotatedFromRunId: null })),
    options.mayReadStatus,
  );
  const setPin = fakeCommand((input: SetAccountPinInput) =>
    Effect.succeed(accountStatus({ rotatedFromRunId: null, pinned: input.pinned })),
  );
  const listReviewEdges = fakeCommand(() => Effect.succeed({ edges: options.edges ?? [] }));
  const screen = render(
    <AppAtomRegistryProvider>
      <Banner
        banner={options.banner === undefined ? usageLimitBanner : options.banner}
        scope={options.scope ?? limitScope()}
        commands={{
          getStatus: getStatus.command,
          setPin: setPin.command,
          listReviewEdges: listReviewEdges.command,
        }}
      />
    </AppAtomRegistryProvider>,
  );
  return { getStatus, setPin, screen };
}

describe("useAccountLimitBanner", () => {
  it("names the account a limited thread moved to while its continuation runs", async () => {
    const { getStatus, screen: mounted } = mount({
      banner: null,
      scope: limitScope({ continued: true }),
      status: Effect.succeed(accountStatus()),
    });
    await using screen = await mounted;
    await expect.element(screen.getByText("Switched to another account")).toBeInTheDocument();
    await expect.element(screen.getByText(/Continuing on Backup/)).toBeInTheDocument();
    expect(screen.container.textContent).not.toContain(other);
    expect(getStatus.calls).toEqual([{ environmentId, input: { threadId, providerDriver } }]);
  });

  it("says the pinned account is at its limit and releases it from the banner", async () => {
    const { setPin, screen: mounted } = mount({
      status: Effect.succeed(
        accountStatus({
          activeHandleId: AccountHandleId.make(own),
          rotatedFromRunId: null,
          pinned: true,
          state: "BOUND",
        }),
      ),
    });
    await using screen = await mounted;
    await expect
      .element(screen.getByText("Your pinned account reached its limit"))
      .toBeInTheDocument();
    await expect.element(screen.getByText("Resets 14:20")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Release" }));
    await expect
      .element(screen.getByText("Your pinned account reached its limit"))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("Usage limit reached")).toBeInTheDocument();
    expect(setPin.calls).toEqual([
      {
        environmentId,
        input: {
          threadId,
          providerDriver,
          pinned: false,
          expectedHandleId: AccountHandleId.make(own),
        },
      },
    ]);
  });

  it.each([
    ["an email-shaped name", limitScope({ otherName: "person@example.com" }), accountStatus()],
    ["only an id", limitScope({ otherName: other }), accountStatus()],
    [
      "a switch for another run",
      limitScope(),
      accountStatus({ rotatedFromRunId: RunId.make("run:other") }),
    ],
  ])("keeps the plain usage-limit banner for %s", async (_name, scope, status) => {
    const { getStatus, screen: mounted } = mount({ scope, status: Effect.succeed(status) });
    await using screen = await mounted;
    await expect.poll(() => getStatus.completed.count).toBe(1);
    await expect.element(screen.getByText("Usage limit reached")).toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("Switched");
    expect(screen.container.textContent).not.toContain("example.com");
    expect(screen.container.textContent).not.toContain(other);
  });

  it("opens the child whose step needs a check", async () => {
    const { screen: mounted } = mount({
      edges: [
        {
          edgeId: ParentEdgeId.make("edge:human"),
          childThreadId,
          expectedLeaseGeneration: LeaseGeneration.make(4),
          state: "NEEDS_HUMAN_RECONCILE",
        },
      ],
    });
    await using screen = await mounted;
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    await expect
      .poll(() => screen.router?.state.location.pathname)
      .toBe(`/${environmentId}/${childThreadId}`);
  });

  it("drops a status read whose permission is revoked while it is pending", async () => {
    const mayReadStatus = Atom.make(true).pipe(Atom.keepAlive);
    const gate = Promise.withResolvers<void>();
    const { getStatus, screen: mounted } = mount({
      status: Effect.promise(() => gate.promise).pipe(Effect.as(accountStatus())),
      mayReadStatus,
    });
    await using screen = await mounted;
    await expect.poll(() => getStatus.calls.length).toBe(1);
    appAtomRegistry.set(mayReadStatus, false);
    gate.resolve();
    await expect.poll(() => getStatus.completed.count).toBe(1);
    await expect.element(screen.getByText("Usage limit reached")).toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("Switched");
  });
});
