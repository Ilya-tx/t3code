import type { VoiceInputPhase, VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { __setClientSettingsForTests, useClientSettings } from "../../hooks/useSettings";
import { readAloudActiveAtom } from "../../readAloud/readAloud";
import { useHandsFreeConversation } from "../../readAloud/useHandsFreeConversation";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { LiveVoiceBar } from "./LiveVoiceBar";

/** The composer's dictation, reduced to what hands-free drives: start, cancel, and the meter. */
function fakeSpeech(ready = true) {
  let snapshot = { phase: "idle" as VoiceInputPhase, level: 0, errorCode: undefined as never };
  const listeners = new Set<() => void>();
  const set = (next: Partial<typeof snapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) listener();
  };
  const fake = {
    ready,
    starts: 0,
    cancelled: [] as string[],
    submits: 0,
    /** The composer's send after a transcript lands, wired to the hook's `noteSent`. */
    onSent: () => {},
    bindSent: (noteSent: () => void) => {
      fake.onSent = noteSent;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get snapshot() {
      return snapshot;
    },
    start: async () => {
      fake.starts++;
      set({ phase: "recording", level: 0 });
    },
    cancelOwner: (ownerKey: string) => {
      fake.cancelled.push(ownerKey);
      set({ phase: "idle", level: 0 });
    },
    submitTurn: () => {
      fake.submits++;
      set({ phase: "transcribing", level: 0 });
    },
    /** Transcription finished: a non-empty transcript is sent, an empty one is not. */
    transcribed: (text: string) => {
      if (text.trim()) fake.onSent();
      set({ phase: "idle" });
    },
    level: (level: number) => set({ level }),
  };
  return fake;
}

type FakeSpeech = ReturnType<typeof fakeSpeech>;

function Conversation({
  speech,
  threadRunning = false,
  ownerKey = "thread-a",
}: {
  speech: FakeSpeech;
  threadRunning?: boolean;
  ownerKey?: string;
}) {
  const enabled = useClientSettings((settings) => settings.readAloudEnabled);
  const live = useSyncExternalStore(speech.subscribe, () => speech.snapshot);
  const state: VoiceInputState = { phase: live.phase, error: null, errorAction: null };
  const handsFree = useHandsFreeConversation({
    enabled,
    ownerKey,
    threadRunning,
    silenceMs: 1_400,
    speech: {
      ready: speech.ready,
      state,
      level: live.level,
      start: speech.start,
      cancelOwner: speech.cancelOwner,
    },
    submitTurn: speech.submitTurn,
  });
  speech.bindSent(handsFree.noteSent);
  return handsFree.phase === "off" ? null : (
    <LiveVoiceBar
      phase={handsFree.phase}
      level={live.level}
      microphoneReady={handsFree.microphoneReady}
      onInterrupt={handsFree.interrupt}
      onStop={handsFree.stop}
    />
  );
}

function Harness(props: Parameters<typeof Conversation>[0]) {
  return (
    <AppAtomRegistryProvider>
      <Conversation {...props} />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, readAloudEnabled: true });
  appAtomRegistry.set(readAloudActiveAtom, false);
}

/** Speaks at `level` for `ms`, one meter sample every 50 ms, as the capture worklet sends them. */
async function say(speech: FakeSpeech, level: number, ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 50) {
    await act(() => {
      speech.level(level);
      vi.advanceTimersByTime(50);
    });
  }
}

const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const activity = (active: boolean) => act(() => appAtomRegistry.set(readAloudActiveAtom, active));

it("listens, sends when the person stops, stays shut through the reply, then listens again", async () => {
  setup();
  const speech = fakeSpeech();
  // The hook's tick starts at mount, so the clock is faked first and restored after unmount.
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);

  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(1);

  await say(speech, 0.01, 500);
  await say(speech, 0.3, 400);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Hearing you");
  await say(speech, 0.01, 1_000);
  // A pause between sentences is not the end of the turn.
  expect(speech.submits).toBe(0);
  await say(speech, 0.01, 500);
  expect(speech.submits).toBe(1);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Sending");

  await act(() => speech.transcribed("Run the tests."));
  await expect.element(screen.getByRole("status")).toHaveTextContent("Thinking");
  await screen.rerender(<Harness speech={speech} threadRunning />);
  await activity(true);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Speaking");

  // Between sentences and after the run ends, the reply is still going: the microphone stays shut.
  await screen.rerender(<Harness speech={speech} />);
  await advance(2_000);
  expect(speech.starts).toBe(1);
  await activity(false);
  await advance(300);
  expect(speech.starts).toBe(1);
  await advance(200);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(2);
});

it("re-arms without sending when nothing was said", async () => {
  setup();
  const speech = fakeSpeech();
  // The hook's tick starts at mount, so the clock is faked first and restored after unmount.
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);

  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  expect(speech.submits).toBe(1);
  await act(() => speech.transcribed("  "));
  expect(speech.starts).toBe(1);
  await advance(300);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(2);
});

it("lets the person interrupt a reply and ends live voice on Escape, releasing the microphone", async () => {
  setup();
  const speech = fakeSpeech();
  // The hook's tick starts at mount, so the clock is faked first and restored after unmount.
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} threadRunning />);
  await activity(true);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Speaking");
  expect(speech.starts).toBe(0);

  await screen.getByRole("button", { name: "Interrupt" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(1);

  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
  expect(speech.cancelled).toContain("thread-a");
  expect(speech.snapshot.phase).toBe("idle");
  await activity(false);
});

it("releases the microphone when the thread changes", async () => {
  setup();
  const speech = fakeSpeech();
  // The hook's tick starts at mount, so the clock is faked first and restored after unmount.
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);
  expect(speech.starts).toBe(1);
  await screen.rerender(<Harness speech={speech} ownerKey="thread-b" />);
  expect(speech.cancelled).toContain("thread-a");
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(2);
});

it("still reads replies aloud without voice input, and points to its setup", async () => {
  setup();
  const speech = fakeSpeech(false);
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Reading replies aloud");
  await expect
    .element(screen.getByRole("button", { name: "Set up voice input to talk hands-free" }))
    .toBeVisible();
  expect(speech.starts).toBe(0);
});
