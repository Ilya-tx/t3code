import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_READ_ALOUD_SETTINGS,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

const fake = vi.hoisted(() => ({
  available: true,
  seconds: 0.1,
  spoken: [] as string[],
  threads: new Map<string, unknown>(),
}));

/** Silence, as a real file the browser can decode. */
function silentWave(seconds: number) {
  const samples = Math.round(16_000 * seconds);
  const view = new DataView(new ArrayBuffer(44 + samples * 2));
  const tag = (at: number, value: string) =>
    [...value].forEach((char, index) => view.setUint8(at + index, char.charCodeAt(0)));
  tag(0, "RIFF");
  view.setUint32(4, view.byteLength - 8, true);
  tag(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, samples * 2, true);
  return new Uint8Array(view.buffer);
}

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
  getReadAloudStatus: (() => Promise.resolve({ available: fake.available })) as never,
  synthesizeReadAloud: ((_prepared: unknown, text: string) => {
    fake.spoken.push(text);
    return Promise.resolve(silentWave(fake.seconds));
  }) as never,
}));

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import stylesheet from "../../index.css?inline";
import { createAudioPlayer } from "../../readAloud/audioPlayer";
import {
  handsFreeArmedOwnerAtom,
  readAloudActiveAtom,
  readAloudSpeakingAtom,
  silenceReadAloud,
} from "../../readAloud/readAloud";
import { readAloudController } from "../../speech/readAloud";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { toastManager } from "../ui/toast";
import { ReadAloudThreadWatch, ReadAloudToggle } from "./ReadAloudToggle";

const LABEL = "Live voice: read replies aloud";

/** The composer's button beside the watch the chat view keeps on its thread. */
const toggle = (threadId: string, isServerThread = true) => (
  <AppAtomRegistryProvider>
    <ReadAloudThreadWatch
      environmentId={EnvironmentId.make("environment")}
      threadId={ThreadId.make(threadId)}
      isServerThread={isServerThread}
    />
    <ReadAloudToggle environmentId={EnvironmentId.make("environment")} />
  </AppAtomRegistryProvider>
);

function receive(threadId: string, text: string, streaming = true, id = `${threadId}-reply`) {
  appAtomRegistry.set(threadAtom(threadId), {
    status: "live",
    data: Option.some({
      runs: [{ id: "run", status: "running" }],
      visibleTurnItems: [
        {
          visibility: "local",
          item: {
            id,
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

function reset(options: { available?: boolean; seconds?: number } = {}) {
  fake.available = options.available ?? true;
  fake.seconds = options.seconds ?? 0.1;
  fake.spoken.length = 0;
  // Cleanup waits for whole messages; these tests follow sentences as they stream.
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, readAloudCleanupEnabled: false });
}

it("is off until clicked, then plays a streaming reply in order without overlap", async () => {
  reset();
  const starts: Array<{ at: number; duration: number }> = [];
  const start = AudioBufferSourceNode.prototype.start;
  using _start = vi.spyOn(AudioBufferSourceNode.prototype, "start").mockImplementation(function (
    this: AudioBufferSourceNode,
    at = 0,
  ) {
    starts.push({ at, duration: this.buffer!.duration });
    start.call(this, at);
  });
  emptyThread("first");
  await using screen = await render(toggle("first"));
  const button = screen.getByRole("button", { name: LABEL });
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "true");

  receive("first", "Hello there. Seco");
  // Busy from the first sentence on, before any audio exists, so hands-free keeps the mic shut.
  expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(true);
  await expect.poll(() => starts.length).toBe(1);
  receive("first", "Hello there. Second one. Run `x` now", false);
  await expect.poll(() => starts.length).toBe(3);
  expect(fake.spoken).toEqual(["Hello there.", "Second one.", "Run now"]);
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(false);
  for (let index = 1; index < starts.length; index++) {
    const before = starts[index - 1]!;
    expect(starts[index]!.at).toBeGreaterThanOrEqual(before.at + before.duration - 1e-6);
  }

  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
});

it("starts hands-free listening inside the press that turns live voice on", async () => {
  reset();
  const onTurnOn = vi.fn();
  emptyThread("hands-free");
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ReadAloudToggle environmentId={EnvironmentId.make("environment")} onTurnOn={onTurnOn} />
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

it("stays off and says why when there is no key", async () => {
  reset({ available: false });
  appAtomRegistry.set(handsFreeArmedOwnerAtom, "keyless");
  using add = vi.spyOn(toastManager, "add");
  emptyThread("keyless");
  await using screen = await render(toggle("keyless"));
  const button = screen.getByRole("button", { name: LABEL });
  await button.click();
  await expect
    .poll(() => add.mock.calls.map(([toast]) => toast.title))
    .toContain("No ElevenLabs key found");
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  // Live voice failed to start, so no composer may go on to open its microphone.
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
  receive("keyless", "Nobody hears this. ", false);
  expect(fake.spoken).toEqual([]);
});

it("cuts the playing clip on a thread switch and when the user interrupts", async () => {
  reset({ seconds: 30 });
  using stop = vi.spyOn(AudioBufferSourceNode.prototype, "stop");
  using start = vi.spyOn(AudioBufferSourceNode.prototype, "start");
  emptyThread("left");
  emptyThread("right");
  await using screen = await render(toggle("left"));
  await screen.getByRole("button", { name: LABEL }).click();

  receive("left", "From the left. ");
  expect(fake.spoken).toEqual(["From the left."]);
  await expect.poll(() => start.mock.calls.length).toBe(1);
  expect(stop).not.toHaveBeenCalled();
  await screen.rerender(toggle("right"));
  await expect.poll(() => stop.mock.calls.length).toBe(1);
  receive("left", "From the left. Still talking. ");
  receive("right", "From the right. ");
  await expect.poll(() => start.mock.calls.length).toBe(2);
  expect(fake.spoken).toEqual(["From the left.", "From the right."]);

  silenceReadAloud();
  expect(stop).toHaveBeenCalledTimes(2);
  receive("right", "From the right. After the stop. ", false);
  expect(fake.spoken).toEqual(["From the left.", "From the right."]);
});

it("speaks a new thread's first reply while the draft turns into a saved thread", async () => {
  reset();
  emptyThread("draft");
  await using screen = await render(toggle("draft", false));
  await screen.getByRole("button", { name: LABEL }).click();
  receive("draft", "First words. ");
  await screen.rerender(toggle("draft"));
  await expect.poll(() => fake.spoken).toEqual(["First words."]);
});

it("pulses the bars only while a reply is audible, and not with reduced motion", async () => {
  reset({ seconds: 30 });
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

  receive("pulse", "Something long to say. ");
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

it("still plays a clip scheduled right after a stop", async () => {
  reset();
  const player = createAudioPlayer();
  player.unlock();
  const signal = new AbortController().signal;
  await (
    await player.play(silentWave(0.1), signal)
  ).ended;
  await player.play(silentWave(30), signal);
  player.stop();
  const next = await player.play(silentWave(0.1), signal);
  await next.ended;
});

it("keeps live and manual read-aloud mutually exclusive under one playback owner", async () => {
  reset();
  fake.seconds = 2;
  emptyThread("mutex");
  const speak = vi.spyOn(window.speechSynthesis, "speak").mockImplementation(() => {});
  const resume = vi.spyOn(window.speechSynthesis, "resume").mockImplementation(() => {});
  const cancel = vi.spyOn(window.speechSynthesis, "cancel").mockImplementation(() => {});
  const getVoices = vi.spyOn(window.speechSynthesis, "getVoices").mockReturnValue([]);
  using _speech = {
    [Symbol.dispose]() {
      readAloudController.stop();
      speak.mockRestore();
      resume.mockRestore();
      cancel.mockRestore();
      getVoices.mockRestore();
    },
  };
  await using screen = await render(toggle("mutex"));
  await screen.getByRole("button", { name: LABEL }).click();

  // Live playback starts on an incoming reply.
  receive("mutex", "Live reply speaking now. ");
  await expect.poll(() => appAtomRegistry.get(readAloudSpeakingAtom)).toBe(true);

  // Starting manual read-aloud silences live playback immediately so both never overlap.
  const manualSettings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const manualReading = readAloudController.toggle("msg-mutex", "Manual reply.", manualSettings);
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  await expect.poll(() => appAtomRegistry.get(readAloudSpeakingAtom)).toBe(false);
  expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(true);

  // A fresh live reply stops manual read-aloud before speaking.
  receive("mutex", "Fresh live reply takes over. ", true, "mutex-reply-2");
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("idle"));
  await manualReading;
  await expect.poll(() => appAtomRegistry.get(readAloudSpeakingAtom)).toBe(true);

  silenceReadAloud();
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(false);
});

it("follows focus across two windows and restores the main window watcher when a pop-out closes", async () => {
  reset();
  fake.seconds = 0.05;
  emptyThread("main-win");
  emptyThread("popout-win");

  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  using _iframe = { [Symbol.dispose]: () => iframe.remove() };
  const popoutWindow = iframe.contentWindow as Window & typeof globalThis;

  const envId = EnvironmentId.make("environment");
  const { OwnerWindowContext } = await import("../../lib/ownerWindow");
  const renderTwoWindows = (popoutOpen: boolean) => (
    <AppAtomRegistryProvider>
      <ReadAloudThreadWatch
        environmentId={envId}
        threadId={ThreadId.make("main-win")}
        isServerThread
      />
      <ReadAloudToggle environmentId={envId} />
      {popoutOpen ? (
        <OwnerWindowContext value={popoutWindow}>
          <ReadAloudThreadWatch
            environmentId={envId}
            threadId={ThreadId.make("popout-win")}
            isServerThread
          />
        </OwnerWindowContext>
      ) : null}
    </AppAtomRegistryProvider>
  );

  await using screen = await render(renderTwoWindows(true));
  await screen.getByRole("button", { name: LABEL }).click();

  // Focusing the pop-out binds playback to its thread and ignores the main window's thread.
  popoutWindow.dispatchEvent(new popoutWindow.Event("focus"));
  receive("main-win", "Main while backgrounded. ", true, "main-bg");
  receive("popout-win", "Popout speaking. ", true, "popout-1");
  await expect.poll(() => fake.spoken).toEqual(["Popout speaking."]);

  // Focusing the main window switches playback back to the main thread.
  window.dispatchEvent(new Event("focus"));
  receive("popout-win", "Popout while backgrounded. ", true, "popout-bg");
  receive("main-win", "Main speaking. ", true, "main-1");
  await expect.poll(() => fake.spoken).toEqual(["Popout speaking.", "Main speaking."]);

  // Focusing the pop-out again and then closing it restores the still-mounted main window watcher.
  popoutWindow.dispatchEvent(new popoutWindow.Event("focus"));
  await screen.rerender(renderTwoWindows(false));
  receive("main-win", "Main restored after popout close. ", true, "main-2");
  await expect
    .poll(() => fake.spoken)
    .toEqual(["Popout speaking.", "Main speaking.", "Main restored after popout close."]);
});
