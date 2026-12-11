import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// Its own file: the app's shell subscription outlives a test, and it must list this thread.
it("puts the live voice button beside the composer microphone, with or without one", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const thread = threadWithHistory("thread-read-aloud", 1);
  const other = threadWithHistory("thread-read-aloud-silent", 1);
  using _environment = installFakeEnvironment([thread, other]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-read-aloud.")).toBeVisible();

  const liveVoice = page.getByRole("button", {
    name: "Live voice: talk hands-free and hear replies",
  });
  const microphone = page.getByRole("button", { name: "Start voice input" });
  await expect.element(microphone).toBeVisible();
  await expect.element(liveVoice).toHaveAttribute("aria-pressed", "false");
  // The microphone shares one pill with Send, so the pill is what sits beside live voice.
  const pill = microphone.element().closest("[data-composer-joined-actions]");
  expect(liveVoice.element().nextElementSibling).toBe(pill);
  expect(liveVoice.element().closest("[data-chat-composer-footer]")).not.toBeNull();
  const middle = (element: Element) => {
    const { top, height } = element.getBoundingClientRect();
    return top + height / 2;
  };
  expect(middle(liveVoice.element())).toBe(middle(microphone.element()));

  // A browser that cannot record has no microphone button.
  using _devices = vi.spyOn(navigator, "mediaDevices", "get").mockReturnValue(undefined as never);
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText("Answer 0 for thread-read-aloud-silent.")).toBeVisible();
  await expect.element(microphone).not.toBeInTheDocument();
  await expect.element(liveVoice).toBeVisible();
});
