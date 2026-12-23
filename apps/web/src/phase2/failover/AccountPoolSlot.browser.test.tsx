import {
  AccountEpoch,
  AccountHandleId,
  type FailoverStatus,
  type SetAccountPinInput,
} from "@t3tools/contracts/phase2/failover";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { fakeCommand } from "../fakeCommand.testkit";
import { AccountPoolSlot, type AccountPoolInstance } from "./AccountPoolSlot";

const environmentId = EnvironmentId.make("environment:pool");
const threadId = ThreadId.make("thread:pool");
const claude = ProviderDriverKind.make("claudeAgent");
const workHandle = AccountHandleId.make("claude_work");
const spareHandle = AccountHandleId.make("claude_spare");
const resetsAt = "2026-12-16T14:20:00.000Z";
const instances: readonly AccountPoolInstance[] = [
  {
    instanceId: ProviderInstanceId.make(workHandle),
    driver: claude,
    label: "Work",
    active: true,
  },
  { instanceId: ProviderInstanceId.make(spareHandle), driver: claude, label: "Spare" },
];

class FakeRpcError extends Schema.TaggedError<FakeRpcError>()("FakeRpcError", {}) {}

const limited = (handleId: AccountHandleId) => ({
  handleId,
  providerDriver: claude,
  resetsAt,
  attemptCount: 1,
});

function poolStatus(overrides: Partial<FailoverStatus> = {}): FailoverStatus {
  return {
    threadId,
    providerDriver: claude,
    activeHandleId: null,
    accountEpoch: AccountEpoch.make(0),
    pinned: false,
    rotatedFromRunId: null,
    state: "BOUND",
    nextResetAt: null,
    cooldowns: [],
    updatedAt: "2026-12-16T12:00:00.000Z",
    ...overrides,
  };
}

function mount(
  options: {
    readonly status?: Partial<FailoverStatus>;
    readonly statusFails?: boolean;
    readonly refusesPin?: boolean;
    readonly mayPin?: boolean;
    readonly mayRead?: Atom.Atom<boolean>;
    readonly slot?: Partial<Parameters<typeof AccountPoolSlot>[0]>;
  } = {},
) {
  const getStatus = fakeCommand(
    () =>
      options.statusFails
        ? Effect.fail(new FakeRpcError())
        : Effect.succeed(poolStatus(options.status)),
    options.mayRead,
  );
  const setPin = fakeCommand(
    (input: SetAccountPinInput) =>
      options.refusesPin
        ? Effect.fail(new FakeRpcError())
        : Effect.succeed(poolStatus({ ...options.status, pinned: input.pinned })),
    Atom.make(options.mayPin ?? true),
  );
  const screen = render(
    <AppAtomRegistryProvider>
      <AccountPoolSlot
        environmentId={environmentId}
        readOnly={false}
        instances={instances}
        threadId={threadId}
        commands={{ getStatus: getStatus.command, setPin: setPin.command }}
        {...options.slot}
      />
    </AppAtomRegistryProvider>,
    { router: false },
  );
  return { getStatus, setPin, screen };
}

describe("AccountPoolSlot", () => {
  it("pins the thread's own account and releases it again", async () => {
    const { getStatus, setPin, screen: mounted } = mount();
    await using screen = await mounted;
    await expect.element(screen.getByText("2 of 2 ready")).toBeVisible();
    expect(getStatus.calls).toEqual([
      { environmentId, input: { threadId, providerDriver: claude } },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Show accounts" }));
    const pin = screen.getByRole("button", { name: "Pin" });
    expect(pin.elements()).toHaveLength(1);
    expect(pin.element().closest("li")?.textContent).toContain("Work");
    await expect.element(screen.getByText(/continues on another ready account/)).toBeVisible();

    await userEvent.click(pin);
    await expect.element(screen.getByText("Pinned by you")).toBeVisible();
    await expect.element(screen.getByText(/stays on its account and waits/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Release" }));
    await expect.element(screen.getByRole("button", { name: "Pin" })).toBeEnabled();
    expect(screen.getByText("Pinned by you").elements()).toHaveLength(0);

    const input = { threadId, providerDriver: claude, expectedHandleId: workHandle };
    expect(setPin.calls.map((call) => call.input)).toEqual([
      { ...input, pinned: true },
      { ...input, pinned: false },
    ]);
  });

  it("shows which accounts are limited and still lets a limited one be pinned", async () => {
    const { screen: mounted } = mount({ status: { cooldowns: [limited(workHandle)] } });
    await using screen = await mounted;
    await expect.element(screen.getByText("1 of 2 ready")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Show accounts" }));
    expect(
      screen
        .getByText(/^Limit reached · resets .+/)
        .element()
        .closest("li")?.textContent,
    ).toContain("Work");
    await expect.element(screen.getByRole("button", { name: "Pin" })).toBeEnabled();
    expect(screen.container.textContent).not.toMatch(/claude_|thread:/);
  });

  it("says when the first account resets while every account is limited", async () => {
    const { screen: mounted } = mount({
      status: {
        state: "PAUSED_EXHAUSTED",
        nextResetAt: resetsAt,
        cooldowns: [limited(workHandle), limited(spareHandle)],
      },
    });
    await using screen = await mounted;
    await expect.element(screen.getByText(/^All accounts paused until .+/)).toBeVisible();
  });

  it("keeps the shown state when the server refuses the pin", async () => {
    const { setPin, screen: mounted } = mount({ refusesPin: true });
    await using screen = await mounted;
    await userEvent.click(screen.getByRole("button", { name: "Show accounts" }));
    await userEvent.click(screen.getByRole("button", { name: "Pin" }));
    await expect.poll(() => setPin.calls).toHaveLength(1);
    await expect.element(screen.getByRole("button", { name: "Pin" })).toBeEnabled();
    expect(screen.getByText("Pinned by you").elements()).toHaveLength(0);
  });

  it.each([
    ["a read-only viewer", { slot: { readOnly: true } }],
    ["no pin permission", { mayPin: false }],
  ])("disables Pin for %s", async (_name, options) => {
    const { screen: mounted } = mount(options);
    await using screen = await mounted;
    await userEvent.click(screen.getByRole("button", { name: "Show accounts" }));
    await expect.element(screen.getByRole("button", { name: "Pin" })).toBeDisabled();
  });

  it.each([
    ["no thread", { slot: { threadId: undefined } }],
    ["one account", { slot: { instances: instances.slice(0, 1) } }],
    ["no current account", { slot: { instances: instances.slice(1) } }],
  ])("asks for nothing and shows nothing with %s", async (_name, options) => {
    const { getStatus, screen: mounted } = mount(options);
    await using screen = await mounted;
    expect(getStatus.calls).toHaveLength(0);
    expect(screen.container.textContent).toBe("");
  });

  it("drops the shown accounts when read permission is revoked", async () => {
    const mayRead = Atom.make(true).pipe(Atom.keepAlive);
    const { getStatus, screen: mounted } = mount({ mayRead });
    await using screen = await mounted;
    await expect.element(screen.getByText("2 of 2 ready")).toBeVisible();
    await act(() => appAtomRegistry.set(mayRead, false));
    expect(screen.container.textContent).toBe("");
    expect(getStatus.calls).toHaveLength(1);
  });
});
