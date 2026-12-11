import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ThreadId,
  type ReadAloudSettings,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

type PlayerState = { id: string | null; status: string; error?: string };

/** The read-aloud player, faked: each start plays until `finish`, a stop, or the next start. */
const fake = vi.hoisted(() => ({
  keys: { elevenlabs: true } as Record<string, boolean>,
  cleaned: null as string | null,
  threads: new Map<string, unknown>(),
  starts: [] as Array<{ id: string; text: string; settings: ReadAloudSettings }>,
  state: { id: null, status: "idle" } as PlayerState,
  listeners: new Set<() => void>(),
  /** The next reading fails with this message. */
  failure: null as string | null,
  end: null as ((error?: string) => void) | null,
}));

vi.mock(import("../../speech/readAloud"), () => {
  const publish = (next: PlayerState) => {
    fake.state = next;
    for (const listener of fake.listeners) listener();
  };
  const controller = {
    getSnapshot: () => fake.state,
    subscribe: (listener: () => void) => {
      fake.listeners.add(listener);
      return () => {
        fake.listeners.delete(listener);
      };
    },
    stop: () => fake.end?.(),
    start: (id: string, text: string, settings: ReadAloudSettings) => {
      fake.end?.();
      fake.starts.push({ id, text, settings });
      if (settings.provider === "off") return Promise.resolve();
      return new Promise<void>((resolve) => {
        const end = (error?: string) => {
          if (fake.end !== end) return;
          fake.end = null;
          publish(error ? { id, status: "error", error } : { id: null, status: "idle" });
          resolve();
        };
        fake.end = end;
        publish({ id, status: "playing" });
        const failure = fake.failure;
        fake.failure = null;
        if (failure !== null) queueMicrotask(() => end(failure));
      });
    },
  };
  return { readAloudController: controller as never, warmReadAloud: (() => () => {}) as never };
});

const threadAtom = (threadId: string) => {
  let atom = fake.threads.get(threadId);
  if (atom === undefined) {
    atom = Atom.make({ status: "live", data: Option.none() } as unknown).pipe(Atom.keepAlive);
    fake.threads.set(threadId, atom);
  }
  return atom as Atom.Writable<unknown>;
};

vi.mock(import("../../state/threads"), () => ({
  environmentThreadDetails: {
    stateAtom: (ref: { threadId: string }) => threadAtom(ref.threadId),
  } as never,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  readPreparedConnection: () => ({}) as never,
}));
// The requests are faked as plain promises, so running one is just awaiting it.
vi.mock(import("../../speech/runEnvironmentSpeech"), () => ({
  runEnvironmentSpeech: ((request: Promise<unknown>) => request) as never,
}));
vi.mock(import("@t3tools/client-runtime/voice-input"), async (importOriginal) => ({
  ...(await importOriginal()),
  getCloudSpeechKeys: (() => Promise.resolve(fake.keys)) as never,
  prepareReadAloud: ((_prepared: unknown, text: string) =>
    Promise.resolve(
      fake.cleaned === null ? { text, cleaned: false } : { text: fake.cleaned, cleaned: true },
    )) as never,
}));

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import stylesheet from "../../index.css?inline";
import {
  handsFreeArmedOwnerAtom,
  readAloudActiveAtom,
  silenceReadAloud,
} from "../../readAloud/readAloud";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { toastManager } from "../ui/toast";
import { ReadAloudThreadWatch, ReadAloudToggle } from "./ReadAloudToggle";

const LABEL = "Live voice: read replies aloud";
const ENVIRONMENT = EnvironmentId.make("environment");
const READ_ALOUD: ReadAloudSettings = {
  ...DEFAULT_CLIENT_SETTINGS.readAloud,
  provider: "elevenlabs",
  environmentId: ENVIRONMENT,
  speed: 1.25,
};

/** The composer's button beside the watch the chat view keeps on its thread. */
const toggle = (threadId: string, isServerThread = true) => (
  <AppAtomRegistryProvider>
    <ReadAloudThreadWatch
      environmentId={ENVIRONMENT}
      threadId={ThreadId.make(threadId)}
      isServerThread={isServerThread}
    />
    <ReadAloudToggle />
  </AppAtomRegistryProvider>
);

/** The id a reply's own read-aloud button uses for that message. */
const messageReading = (threadId: string) =>
  `${scopedThreadKey(scopeThreadRef(ENVIRONMENT, ThreadId.make(threadId)))}:${threadId}-message`;

function receive(threadId: string, text: string, streaming = false) {
  appAtomRegistry.set(threadAtom(threadId), {
    status: "live",
    data: Option.some({
      runs: [{ id: "run", status: "running" }],
      visibleTurnItems: [
        {
          visibility: "local",
          item: {
            id: `${threadId}-reply`,
            messageId: `${threadId}-message`,
            type: "assistant_message",
            threadId,
            runId: "run",
            status: streaming ? "running" : "completed",
            streaming,
            text,
          },
        },
      ],
    }),
  });
}

const emptyThread = (threadId: string) =>
  appAtomRegistry.set(threadAtom(threadId), {
    status: "live",
    data: Option.some({ runs: [], visibleTurnItems: [] }),
  });

function reset(options: { readAloud?: Partial<ReadAloudSettings>; cleanup?: boolean } = {}) {
  fake.end?.();
  fake.keys = { elevenlabs: true };
  fake.cleaned = null;
  fake.failure = null;
  fake.starts.length = 0;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    readAloud: { ...READ_ALOUD, ...options.readAloud },
    readAloudCleanupEnabled: options.cleanup ?? false,
  });
}

it("is off until clicked, then reads each finished reply as written through the one player", async () => {
  reset();
  emptyThread("first");
  await using screen = await render(toggle("first"));
  const button = screen.getByRole("button", { name: LABEL });
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "true");

  receive("first", "Hello there. Seco", true);
  // The player reads whole messages, so nothing starts while one is still being written.
  expect(fake.starts).toEqual([]);
  receive("first", "Hello there. Second one. Run `x` now");
  await expect.poll(() => fake.starts.length).toBe(1);
  // The message's own id and text, so its button and word highlight follow along, with the
  // provider, environment and speed chosen in Settings.
  expect(fake.starts[0]).toEqual({
    id: messageReading("first"),
    text: "Hello there. Second one. Run `x` now",
    settings: READ_ALOUD,
  });
  // Busy until the player has finished, so hands-free keeps the microphone shut.
  expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(true);
  fake.end?.();
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(false);

  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
});

it("cleans a reply up first and reads the spoken words in its place", async () => {
  reset({ cleanup: true });
  fake.cleaned = "I fixed the speech file.";
  emptyThread("cleaned");
  await using screen = await render(toggle("cleaned"));
  await screen.getByRole("button", { name: LABEL }).click();
  receive("cleaned", "## Done\n\nFixed `apps/web/src/speech.ts`.");
  await expect.poll(() => fake.starts.length).toBe(1);
  expect(fake.starts[0]).toMatchObject({
    // Not the message as shown, so the highlight leaves the message alone.
    id: `${messageReading("cleaned")}:live-voice`,
    text: "I fixed the speech file.",
  });
});

it("starts hands-free listening inside the press that turns live voice on", async () => {
  reset();
  const onTurnOn = vi.fn();
  emptyThread("hands-free");
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ReadAloudToggle onTurnOn={onTurnOn} />
    </AppAtomRegistryProvider>,
  );
  const button = screen.getByRole("button", {
    name: "Live voice: talk hands-free and hear replies",
  });
  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "true");
  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  expect(onTurnOn).toHaveBeenCalledOnce();
});

it.each([
  {
    why: "no key",
    setup: () => reset(),
    keys: { elevenlabs: false },
    title: "No ElevenLabs API key found",
  },
  {
    why: "no speech provider",
    setup: () => reset({ readAloud: { provider: "off", environmentId: null } }),
    keys: { elevenlabs: true },
    title: "Choose a speech provider in Settings → Voice.",
  },
])("stays off and says why when there is $why", async ({ why, setup, keys, title }) => {
  setup();
  fake.keys = keys;
  const threadId = `stays-off-${why.replaceAll(" ", "-")}`;
  appAtomRegistry.set(handsFreeArmedOwnerAtom, threadId);
  using add = vi.spyOn(toastManager, "add");
  emptyThread(threadId);
  await using screen = await render(toggle(threadId));
  const button = screen.getByRole("button", { name: LABEL });
  await button.click();
  await expect.poll(() => add.mock.calls.map(([toast]) => toast.title)).toContain(title);
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  // Live voice failed to start, so no composer may go on to open its microphone.
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
  receive(threadId, "Nobody hears this.");
  expect(fake.starts).toEqual([]);
});

it("cuts the reading on a thread switch and when the user interrupts", async () => {
  reset();
  emptyThread("left");
  emptyThread("right");
  await using screen = await render(toggle("left"));
  await screen.getByRole("button", { name: LABEL }).click();

  receive("left", "From the left.");
  await expect.poll(() => fake.state.id).toBe(messageReading("left"));
  await screen.rerender(toggle("right"));
  await expect.poll(() => fake.state.status).toBe("idle");
  receive("right", "From the right.");
  await expect.poll(() => fake.state.id).toBe(messageReading("right"));
  expect(fake.starts.map((start) => start.text)).toEqual(["From the left.", "From the right."]);

  silenceReadAloud();
  expect(fake.state.status).toBe("idle");
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(false);
});

it("lets a reply the person chose to hear finish before speaking the next", async () => {
  reset();
  emptyThread("manual");
  await using screen = await render(toggle("manual"));
  await screen.getByRole("button", { name: LABEL }).click();
  const { readAloudController } = await import("../../speech/readAloud");
  void readAloudController.start("chosen", "An older reply.", READ_ALOUD);
  receive("manual", "A new reply.");
  // Waiting for the player counts as busy, so hands-free stays shut.
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(true);
  expect(fake.starts.map((start) => start.id)).toEqual(["chosen"]);
  fake.end?.();
  await expect
    .poll(() => fake.starts.map((start) => start.id))
    .toEqual(["chosen", messageReading("manual")]);
});

it("says why a reading failed and goes quiet until the next reply", async () => {
  reset();
  using add = vi.spyOn(toastManager, "add");
  emptyThread("failing");
  await using screen = await render(toggle("failing"));
  await screen.getByRole("button", { name: LABEL }).click();
  fake.failure = "ElevenLabs rejected the API key. Check its permissions and billing.";
  receive("failing", "This one fails.");
  await expect
    .poll(() => add.mock.calls.map(([toast]) => [toast.title, toast.description]))
    .toContainEqual([
      "Could not read the reply aloud",
      "ElevenLabs rejected the API key. Check its permissions and billing.",
    ]);
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(false);
  // Live voice stays on; only that reply is dropped.
  await expect
    .element(screen.getByRole("button", { name: LABEL }))
    .toHaveAttribute("aria-pressed", "true");
});

it("speaks a new thread's first reply while the draft turns into a saved thread", async () => {
  reset();
  emptyThread("draft");
  await using screen = await render(toggle("draft", false));
  await screen.getByRole("button", { name: LABEL }).click();
  receive("draft", "First words.");
  await screen.rerender(toggle("draft"));
  await expect.poll(() => fake.starts.map((start) => start.text)).toEqual(["First words."]);
});

it("pulses the bars only while a reply is audible, and not with reduced motion", async () => {
  reset();
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  emptyThread("pulse");
  await using screen = await render(toggle("pulse"));
  const button = screen.getByRole("button", { name: LABEL });
  const bars = () =>
    [...button.element().querySelectorAll("line")].map((bar) => {
      const { animationName, animationDelay } = getComputedStyle(bar);
      return `${animationName} ${animationDelay}`;
    });
  const still = ["none 0s", "none 0s", "none 0s"];
  await button.click();
  expect(bars()).toEqual(still);

  receive("pulse", "Something long to say.");
  await expect.poll(bars).toEqual(["live-voice 0s", "live-voice 0.15s", "live-voice 0.3s"]);
  {
    const motion = (value: string) =>
      cdp().send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value }],
      });
    await motion("reduce");
    await using _motion = { [Symbol.asyncDispose]: async () => void (await motion("")) };
    expect(bars().map((bar) => bar.split(" ")[0])).toEqual(["none", "none", "none"]);
  }

  silenceReadAloud();
  await expect.poll(bars).toEqual(still);
});
