import type { VoiceInputPhase, VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import {
  __setClientSettingsForTests,
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import {
  handsFreeArmedOwnerAtom,
  readAloudActiveAtom,
  startReadAloud,
} from "../../readAloud/readAloud";
import { useHandsFreeConversation } from "../../readAloud/useHandsFreeConversation";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { useDictationShortcut } from "../../speech/useDictationShortcut";
import { LiveVoiceBar } from "./LiveVoiceBar";

/** The composer's dictation, reduced to what hands-free drives: start, cancel, and the meter. */
function fakeSpeech(ready = true, { opens = true } = {}) {
  let snapshot: {
    phase: VoiceInputPhase;
    level: number;
    errorCode?: VoiceInputState["errorCode"];
    /** The draft holds text, e.g. the transcript before its send empties it. */
    draft: boolean;
  } = { phase: "idle", level: 0, draft: false };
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
    onSent: (_started?: Promise<boolean | void>) => {},
    bindSent: (noteSent: (started?: Promise<boolean | void>) => void) => {
      fake.onSent = noteSent;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get snapshot() {
      return snapshot;
    },
    /** `opens: false` is a start refused without a trace, as when a setup step takes over. */
    start: async () => {
      fake.starts++;
      if (opens) set({ phase: "recording", level: 0 });
    },
    cancelOwner: (ownerKey: string) => {
      fake.cancelled.push(ownerKey);
      set({ phase: "idle", level: 0 });
    },
    submitTurn: () => {
      fake.submits++;
      set({ phase: "transcribing", level: 0 });
    },
    /**
     * Transcription finished, as the session does it: the transcript lands in the draft, the
     * recording goes idle, and a non-empty transcript is sent, all before React renders. A send
     * that is `refused` returns early with the transcript still in the draft; otherwise the send
     * empties it, and `started` settles true once its turn starts.
     */
    transcribed: (
      text: string,
      {
        refused = false,
        started = Promise.resolve<boolean | void>(!refused),
      }: { refused?: boolean; started?: Promise<boolean | void> } = {},
    ) => {
      const spoken = text.trim().length > 0;
      if (spoken) fake.onSent(started);
      set({ phase: "idle", draft: spoken && refused });
    },
    /** Text comes back into the draft, e.g. a refused send restored, or the person typing. */
    setDraft: (draft: boolean) => set({ draft }),
    level: (level: number) => set({ level }),
    /** Transcription failed, as when the destination is unreachable. */
    failed: () => set({ phase: "error", errorCode: "transcription-failed" }),
  };
  return fake;
}

type FakeSpeech = ReturnType<typeof fakeSpeech>;

function Conversation({
  speech,
  threadRunning = false,
  ownerKey = "thread-a",
  armKey = ownerKey,
  armIsDraft = false,
  allowed = true,
  draftHasText = false,
  sendBusy = false,
  questionPending = false,
  forceInterrupt = false,
  turnOn = false,
}: {
  speech: FakeSpeech;
  threadRunning?: boolean;
  ownerKey?: string;
  armKey?: string;
  armIsDraft?: boolean;
  allowed?: boolean;
  draftHasText?: boolean;
  sendBusy?: boolean;
  questionPending?: boolean;
  /** Renders a control that calls `interrupt` directly, as a stale button or shortcut might. */
  forceInterrupt?: boolean;
  /** Renders the press that turns live voice on and starts listening, as the composer's button does. */
  turnOn?: boolean;
}) {
  const liveVoiceOn = useClientSettings((settings) => settings.readAloudEnabled);
  const live = useSyncExternalStore(speech.subscribe, () => speech.snapshot);
  const state: VoiceInputState = {
    phase: live.phase,
    error: null,
    errorAction: null,
    ...(live.errorCode ? { errorCode: live.errorCode } : {}),
  };
  const handsFree = useHandsFreeConversation({
    liveVoiceOn,
    allowed,
    ownerKey,
    armKey,
    armIsDraft,
    threadRunning,
    draftHasText: draftHasText || live.draft,
    sendBusy,
    questionPending,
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
  // The composer's dictation shortcut, which takes Escape while a recording or transcript is live.
  useDictationShortcut({
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    speech: {
      available: speech.ready,
      state,
      start: speech.start,
      stop: async () => {},
      bindRecording: () => ({
        stop: async () => {},
        cancel: () => {
          handsFree.cancelledByPerson();
          speech.cancelOwner(ownerKey);
        },
      }),
      cancel: () => {
        handsFree.cancelledByPerson();
        speech.cancelOwner(ownerKey);
      },
    },
    disabled: false,
    terminalOpen: false,
    modelPickerOpen: false,
  });
  return handsFree.phase === "off" && !handsFree.awaitingStart && !turnOn ? null : (
    <>
      {turnOn ? (
        <button
          type="button"
          onClick={() => {
            if (startReadAloud() === true) handsFree.begin();
          }}
        >
          Turn on
        </button>
      ) : null}
      {forceInterrupt ? (
        <button type="button" onClick={handsFree.interrupt}>
          Force interrupt
        </button>
      ) : null}
      <LiveVoiceBar
        phase={handsFree.phase}
        hold={handsFree.hold}
        pauseReason={handsFree.pauseReason}
        sendPending={handsFree.sendPending}
        level={live.level}
        microphoneReady={handsFree.microphoneReady}
        onStart={handsFree.begin}
        onInterrupt={handsFree.interrupt}
        onResume={handsFree.resume}
        onStop={handsFree.stop}
      />
    </>
  );
}

function Harness(props: Parameters<typeof Conversation>[0]) {
  return (
    <AppAtomRegistryProvider>
      <Conversation {...props} />
    </AppAtomRegistryProvider>
  );
}

/** Live voice saved on, as after a reload; `armedFor` is the composer last told to listen. */
function setup(armedFor: string | null = "thread-a") {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, readAloudEnabled: true });
  appAtomRegistry.set(readAloudActiveAtom, false);
  appAtomRegistry.set(handsFreeArmedOwnerAtom, armedFor);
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
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
  await activity(false);
});

it("releases the microphone and stops listening when the composer switches threads", async () => {
  setup();
  const speech = fakeSpeech();
  // The hook's tick starts at mount, so the clock is faked first and restored after unmount.
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);
  expect(speech.starts).toBe(1);
  await screen.rerender(<Harness speech={speech} ownerKey="thread-b" />);
  expect(speech.cancelled).toContain("thread-a");
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
  await advance(5_000);
  expect(speech.starts).toBe(1);
  await expect.element(screen.getByRole("button", { name: "Start listening" })).toBeVisible();
  // Switching back does not bring it back either.
  await screen.rerender(<Harness speech={speech} />);
  await advance(5_000);
  expect(speech.starts).toBe(1);
});

it("keeps listening when the draft it spoke into becomes a thread", async () => {
  setup("draft-1");
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} ownerKey="draft-1" armIsDraft />);
  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  await act(() => speech.transcribed("Start a new project."));
  // The send created the thread; the same composer now writes to it.
  await screen.rerender(<Harness speech={speech} ownerKey="thread-1" threadRunning />);
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBe("thread-1");
  await screen.rerender(<Harness speech={speech} ownerKey="thread-1" />);
  await advance(1_000);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(2);
});

it("stops listening when a draft's spoken turn fails and a typed send creates the thread", async () => {
  setup("draft-1");
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} ownerKey="draft-1" armIsDraft />);
  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  expect(speech.submits).toBe(1);
  await act(() => speech.failed());
  // The person types and sends instead; the new thread was not started by voice.
  await screen.rerender(<Harness speech={speech} ownerKey="thread-1" />);
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
  await advance(5_000);
  expect(speech.starts).toBe(1);
});

it("does not carry listening to another draft after a sent turn on an existing thread", async () => {
  setup("queued-edit-1");
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  // A queued message's edit is a draft key, but saving it creates no thread.
  await using screen = await render(<Harness speech={speech} ownerKey="queued-edit-1" />);
  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  await act(() => speech.transcribed("Use the staging database."));
  await screen.rerender(<Harness speech={speech} ownerKey="thread-a" />);
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
});

it("does not carry listening into a thread when the spoken send failed and its text came back", async () => {
  setup("draft-1");
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} ownerKey="draft-1" armIsDraft />);
  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  // The server refused the turn: the send settles without starting it.
  await act(async () =>
    speech.transcribed("Start a new project.", { started: Promise.resolve(false) }),
  );
  await act(() => speech.setDraft(true));
  // A later typed send creates the thread.
  await act(() => speech.setDraft(false));
  await screen.rerender(<Harness speech={speech} ownerKey="thread-1" />);
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
});

it("does not carry listening into a thread another button sends after a refused spoken send", async () => {
  setup("draft-1");
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} ownerKey="draft-1" armIsDraft />);
  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  // The send returns early (say, no base branch for the worktree): it never marks itself busy.
  await act(async () => speech.transcribed("Start a new project.", { refused: true }));
  // A send that skips the composer's submit (an annotation's own Send) then creates the thread.
  await screen.rerender(<Harness speech={speech} ownerKey="thread-1" sendBusy />);
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
});

it("waits out a slow spoken send, then keeps listening in the thread it created", async () => {
  setup("draft-1");
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} ownerKey="draft-1" armIsDraft />);
  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  // A workspace checkout holds the send before anything marks it busy.
  let startTurn!: (started: boolean) => void;
  const started = new Promise<boolean>((resolve) => {
    startTurn = resolve;
  });
  await act(() => speech.transcribed("Start a new project.", { started }));
  await advance(15_000);
  expect(speech.starts).toBe(1);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Thinking");
  // The checkout finishes and the draft becomes its thread.
  await screen.rerender(<Harness speech={speech} ownerKey="thread-1" threadRunning />);
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBe("thread-1");
  await act(async () => startTurn(true));
  await screen.rerender(<Harness speech={speech} ownerKey="thread-1" />);
  await advance(1_000);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(2);
});

it("does not let anyone talk over a spoken send that is still on its way", async () => {
  setup("draft-1");
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  const harness = (props: Partial<Parameters<typeof Conversation>[0]> = {}) => (
    <Harness speech={speech} ownerKey="draft-1" armIsDraft forceInterrupt {...props} />
  );
  await using screen = await render(harness());
  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  let startTurn!: (started: boolean) => void;
  const started = new Promise<boolean>((resolve) => {
    startTurn = resolve;
  });
  // The transcript is still in the draft while the send prepares.
  await act(() => speech.transcribed("Start a new project.", { refused: true, started }));
  await expect.element(screen.getByRole("status")).toHaveTextContent("Thinking");
  await expect.element(screen.getByRole("button", { name: "Speak now" })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Force interrupt" }).click();
  // The send empties the draft but has not settled.
  await act(() => speech.setDraft(false));
  await expect.element(screen.getByRole("button", { name: "Speak now" })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Force interrupt" }).click();
  await advance(5_000);
  expect(speech.starts).toBe(1);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Thinking");
  // The send creates its thread, and listening follows it there.
  await screen.rerender(harness({ ownerKey: "thread-1", armIsDraft: false, threadRunning: true }));
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBe("thread-1");
  await act(async () => startTurn(true));
  await expect.element(screen.getByRole("button", { name: "Speak now" })).toBeVisible();
});

it("leaves a pending spoken send behind when the composer switches threads", async () => {
  setup();
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);
  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  let startTurn!: (started: boolean) => void;
  const started = new Promise<boolean>((resolve) => {
    startTurn = resolve;
  });
  await act(() => speech.transcribed("Run the tests.", { started }));
  await expect.element(screen.getByRole("status")).toHaveTextContent("Thinking");

  // The same composer shows another, idle thread while the first send still prepares.
  await screen.rerender(<Harness speech={speech} ownerKey="thread-b" />);
  await screen.getByRole("button", { name: "Start listening" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(2);

  // The first thread's send settles late; this thread keeps listening.
  await act(async () => startTurn(false));
  await advance(1_000);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  await activity(true);
  await expect.element(screen.getByRole("button", { name: "Interrupt" })).toBeVisible();
  await activity(false);
});

it("keeps the microphone shut while a spoken send is still in flight", async () => {
  setup();
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);
  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  await act(() => speech.transcribed("Run the tests."));
  // The draft is empty and attachments upload; the agent has not started.
  await screen.rerender(<Harness speech={speech} sendBusy />);
  await advance(15_000);
  expect(speech.starts).toBe(1);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Thinking");
  await screen.rerender(<Harness speech={speech} threadRunning />);
  await screen.rerender(<Harness speech={speech} />);
  await advance(1_000);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(2);
});

it("does not carry listening into a thread the person's own typed send created", async () => {
  setup("draft-1");
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} ownerKey="draft-1" armIsDraft />);
  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  await act(() => speech.transcribed("Start a new project."));
  // The spoken send was refused before it cleared the draft; the person sends by hand.
  await advance(1_000);
  await act(() => speech.onSent());
  await screen.rerender(<Harness speech={speech} ownerKey="thread-1" />);
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
});

it("ends live voice on Escape while a turn is transcribing, and stays shut", async () => {
  setup();
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);
  await say(speech, 0.3, 400);
  await say(speech, 0.01, 1_500);
  expect(speech.snapshot.phase).toBe("transcribing");
  await userEvent.keyboard("{Escape}");
  expect(speech.cancelled).toContain("thread-a");
  expect(speech.snapshot.phase).toBe("idle");
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
  await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
  await advance(10_000);
  expect(speech.starts).toBe(1);
});

it("needs a new press after the composer remounts", async () => {
  setup();
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  const first = await render(<Harness speech={speech} />);
  expect(speech.starts).toBe(1);
  await first[Symbol.asyncDispose]();
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
  await using screen = await render(<Harness speech={speech} />);
  await advance(5_000);
  expect(speech.starts).toBe(1);
  await expect.element(screen.getByRole("button", { name: "Start listening" })).toBeVisible();
});

it("waits while the agent's question is open, without merging speech into the answer", async () => {
  setup();
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);
  expect(speech.starts).toBe(1);
  // The question takes over the editor, whose answer owns any recording.
  await screen.rerender(
    <Harness speech={speech} ownerKey="question-1" armKey="thread-a" questionPending />,
  );
  expect(speech.cancelled).toContain("thread-a");
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Paused while a question waits for your answer");
  await say(speech, 0.4, 3_000);
  expect(speech.starts).toBe(1);
  expect(speech.submits).toBe(0);
  // Answered: the thread's draft is back and it listens again without another press.
  await screen.rerender(<Harness speech={speech} />);
  await advance(500);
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

it("never opens the microphone on load with live voice saved on, only after a press", async () => {
  setup(null);
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Reading replies aloud");
  await advance(10_000);
  expect(speech.starts).toBe(0);

  await screen.getByRole("button", { name: "Start listening" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(1);
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBe("thread-a");
});

it("starts listening in the press that turns live voice on", async () => {
  setup(null);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    readAloudEnabled: false,
    readAloud: { ...DEFAULT_CLIENT_SETTINGS.readAloud, provider: "system" },
  });
  const speech = fakeSpeech();
  await using screen = await render(<Harness speech={speech} turnOn />);
  expect(speech.starts).toBe(0);

  await screen.getByRole("button", { name: "Turn on" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(1);
});

it("keeps a press in one composer from opening another's microphone", async () => {
  setup(null);
  const main = fakeSpeech();
  const side = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <div data-testid="main">
        <Conversation speech={main} ownerKey="thread-a" />
      </div>
      <div data-testid="side">
        <Conversation speech={side} ownerKey="side-chat" />
      </div>
      {/* A side chat cannot send hands-free; it only reads replies aloud. */}
      <Conversation speech={side} ownerKey="background" allowed={false} />
    </AppAtomRegistryProvider>,
  );
  await screen.getByTestId("side").getByRole("button", { name: "Start listening" }).click();
  await advance(1_000);
  expect(side.starts).toBe(1);
  expect(main.starts).toBe(0);
  await expect
    .element(screen.getByTestId("main").getByRole("status"))
    .toHaveTextContent("Reading replies aloud");
});

it("stays shut while the draft has typed text, and listens once it is sent or cleared", async () => {
  setup();
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} draftHasText />);
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Paused while the draft has text");
  await say(speech, 0.4, 3_000);
  expect(speech.starts).toBe(0);
  expect(speech.submits).toBe(0);

  await screen.rerender(<Harness speech={speech} />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(1);

  // Typing while it listens closes the microphone and sends nothing.
  await say(speech, 0.3, 400);
  await screen.rerender(<Harness speech={speech} draftHasText />);
  expect(speech.cancelled).toEqual(["thread-a"]);
  await say(speech, 0.01, 3_000);
  expect(speech.submits).toBe(0);
});

it("waits for voice setup instead of retrying, and stops retrying a start that never opens", async () => {
  setup();
  const notReady = fakeSpeech(false);
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={notReady} />);
  await advance(30_000);
  expect(notReady.starts).toBe(0);

  const refused = fakeSpeech(true, { opens: false });
  await screen.rerender(<Harness speech={refused} />);
  // Step the clock so each start's promise settles between ticks, as it would in real time.
  for (let elapsed = 0; elapsed < 60_000; elapsed += 500) await advance(500);
  expect(refused.starts).toBe(4);
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Paused after repeated errors");
});

it("pauses after five turns with nothing heard, and resumes on a press", async () => {
  setup();
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);
  for (let turn = 0; turn < 5; turn++) {
    await say(speech, 0.3, 400);
    await say(speech, 0.01, 1_500);
    await act(() => speech.transcribed(""));
    await advance(8_000);
  }
  expect(speech.submits).toBe(5);
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Paused after hearing nothing");
  await advance(60_000);
  expect(speech.starts).toBe(5);

  await screen.getByRole("button", { name: "Resume listening" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(speech.starts).toBe(6);
});

it("does not listen when live voice is turned on from a side chat or from settings", async () => {
  setup(null);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, readAloudEnabled: false });
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);
  expect(screen.container.textContent).toBe("");
  // A side chat's toggle saves the setting but has no microphone of its own to start.
  await act(() => updateClientSettings({ readAloudEnabled: true }));
  await advance(5_000);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Reading replies aloud");
  expect(speech.starts).toBe(0);
});

it("forgets which composer may listen once live voice is turned off", async () => {
  setup();
  const speech = fakeSpeech();
  using _timers = fakeTimers();
  await using screen = await render(<Harness speech={speech} />);
  expect(speech.starts).toBe(1);
  await act(() => updateClientSettings({ readAloudEnabled: false }));
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
  expect(speech.cancelled).toEqual(["thread-a"]);
  await act(() => updateClientSettings({ readAloudEnabled: true }));
  await advance(5_000);
  expect(speech.starts).toBe(1);
  await expect.element(screen.getByRole("button", { name: "Start listening" })).toBeVisible();
});

it("scopes hands-free listening and Escape to the foreground window across two windows", async () => {
  setup();
  const mainSpeech = fakeSpeech();
  const popoutSpeech = fakeSpeech();
  using _timers = fakeTimers();

  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  using _iframe = { [Symbol.dispose]: () => iframe.remove() };
  const popoutWindow = iframe.contentWindow as Window & typeof globalThis;

  function TwoWindows() {
    const liveVoiceOn = useClientSettings((settings) => settings.readAloudEnabled);
    const mainLive = useSyncExternalStore(mainSpeech.subscribe, () => mainSpeech.snapshot);
    const popoutLive = useSyncExternalStore(popoutSpeech.subscribe, () => popoutSpeech.snapshot);
    const toState = (live: typeof mainLive): VoiceInputState => ({
      phase: live.phase,
      error: null,
      errorAction: null,
      ...(live.errorCode ? { errorCode: live.errorCode } : {}),
    });
    const main = useHandsFreeConversation({
      liveVoiceOn,
      allowed: true,
      ownerKey: "thread-a",
      armKey: "thread-a",
      armIsDraft: false,
      threadRunning: false,
      sendBusy: false,
      draftHasText: false,
      questionPending: false,
      silenceMs: 1_400,
      ownerWindow: window,
      speech: {
        ready: true,
        state: toState(mainLive),
        level: mainLive.level,
        start: mainSpeech.start,
        cancelOwner: mainSpeech.cancelOwner,
      },
      submitTurn: mainSpeech.submitTurn,
    });
    const popout = useHandsFreeConversation({
      liveVoiceOn,
      allowed: true,
      ownerKey: "thread-b",
      armKey: "thread-b",
      armIsDraft: false,
      threadRunning: false,
      sendBusy: false,
      draftHasText: false,
      questionPending: false,
      silenceMs: 1_400,
      ownerWindow: popoutWindow,
      speech: {
        ready: true,
        state: toState(popoutLive),
        level: popoutLive.level,
        start: popoutSpeech.start,
        cancelOwner: popoutSpeech.cancelOwner,
      },
      submitTurn: popoutSpeech.submitTurn,
    });
    return (
      <>
        <button type="button" onClick={main.begin}>
          Start main
        </button>
        <button type="button" onClick={popout.begin}>
          Start popout
        </button>
        <span data-testid="main-phase">{main.phase}</span>
        <span data-testid="popout-phase">{popout.phase}</span>
      </>
    );
  }

  await using screen = await render(
    <AppAtomRegistryProvider>
      <TwoWindows />
    </AppAtomRegistryProvider>,
  );
  // Armed in main window (setup() armed thread-a), so main starts listening.
  await expect.element(screen.getByTestId("main-phase")).toHaveTextContent("listening");
  expect(mainSpeech.starts).toBe(1);

  // Focusing the pop-out releases the main window's microphone.
  await act(() => {
    popoutWindow.dispatchEvent(new popoutWindow.Event("focus"));
  });
  await expect.element(screen.getByTestId("main-phase")).toHaveTextContent("off");
  expect(mainSpeech.cancelled).toEqual(["thread-a"]);

  // Starting in the pop-out listens there, and Escape inside the pop-out window ends live voice.
  await screen.getByRole("button", { name: "Start popout" }).click();
  await expect.element(screen.getByTestId("popout-phase")).toHaveTextContent("listening");
  expect(popoutSpeech.starts).toBe(1);

  // Escape on the main window does not affect the pop-out's live voice.
  await act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await expect.element(screen.getByTestId("popout-phase")).toHaveTextContent("listening");

  // Escape inside the pop-out window ends live voice and releases the pop-out microphone.
  await act(() => {
    popoutWindow.dispatchEvent(
      new popoutWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  await expect.element(screen.getByTestId("popout-phase")).toHaveTextContent("off");
  expect(popoutSpeech.snapshot.phase).toBe("idle");
  expect(popoutSpeech.cancelled).toContain("thread-b");
  expect(getClientSettings().readAloudEnabled).toBe(false);
});

it("does not let main-window Escape cancel pop-out dictation when composer shortcuts are mounted", async () => {
  setup();
  const mainSpeech = fakeSpeech();
  const popoutSpeech = fakeSpeech();
  using _timers = fakeTimers();

  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  using _iframe = { [Symbol.dispose]: () => iframe.remove() };
  const popoutWindow = iframe.contentWindow as Window & typeof globalThis;

  function TwoComposers() {
    const liveVoiceOn = useClientSettings((settings) => settings.readAloudEnabled);
    const mainLive = useSyncExternalStore(mainSpeech.subscribe, () => mainSpeech.snapshot);
    const popoutLive = useSyncExternalStore(popoutSpeech.subscribe, () => popoutSpeech.snapshot);
    const toState = (live: typeof mainLive): VoiceInputState => ({
      phase: live.phase,
      error: null,
      errorAction: null,
      ...(live.errorCode ? { errorCode: live.errorCode } : {}),
    });
    const mainState = toState(mainLive);
    const popoutState = toState(popoutLive);
    const main = useHandsFreeConversation({
      liveVoiceOn,
      allowed: true,
      ownerKey: "thread-a",
      armKey: "thread-a",
      armIsDraft: false,
      threadRunning: false,
      sendBusy: false,
      draftHasText: false,
      questionPending: false,
      silenceMs: 1_400,
      ownerWindow: window,
      speech: {
        ready: true,
        state: mainState,
        level: mainLive.level,
        start: mainSpeech.start,
        cancelOwner: mainSpeech.cancelOwner,
      },
      submitTurn: mainSpeech.submitTurn,
    });
    const popout = useHandsFreeConversation({
      liveVoiceOn,
      allowed: true,
      ownerKey: "thread-b",
      armKey: "thread-b",
      armIsDraft: false,
      threadRunning: false,
      sendBusy: false,
      draftHasText: false,
      questionPending: false,
      silenceMs: 1_400,
      ownerWindow: popoutWindow,
      speech: {
        ready: true,
        state: popoutState,
        level: popoutLive.level,
        start: popoutSpeech.start,
        cancelOwner: popoutSpeech.cancelOwner,
      },
      submitTurn: popoutSpeech.submitTurn,
    });
    useDictationShortcut({
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      ownerWindow: window,
      speech: {
        available: true,
        state: mainState,
        start: mainSpeech.start,
        stop: async () => {},
        bindRecording: () => ({
          stop: async () => {},
          cancel: () => {
            main.cancelledByPerson();
            mainSpeech.cancelOwner("thread-a");
          },
        }),
        cancel: () => {
          main.cancelledByPerson();
          mainSpeech.cancelOwner("thread-a");
        },
      },
      disabled: false,
      terminalOpen: false,
      modelPickerOpen: false,
    });
    useDictationShortcut({
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      ownerWindow: popoutWindow,
      speech: {
        available: true,
        state: popoutState,
        start: popoutSpeech.start,
        stop: async () => {},
        bindRecording: () => ({
          stop: async () => {},
          cancel: () => {
            popout.cancelledByPerson();
            popoutSpeech.cancelOwner("thread-b");
          },
        }),
        cancel: () => {
          popout.cancelledByPerson();
          popoutSpeech.cancelOwner("thread-b");
        },
      },
      disabled: false,
      terminalOpen: false,
      modelPickerOpen: false,
    });
    return (
      <>
        <button type="button" onClick={popout.begin}>
          Start popout
        </button>
        <span data-testid="popout-phase">{popout.phase}</span>
      </>
    );
  }

  await using screen = await render(
    <AppAtomRegistryProvider>
      <TwoComposers />
    </AppAtomRegistryProvider>,
  );
  await act(() => {
    popoutWindow.dispatchEvent(new popoutWindow.Event("focus"));
  });
  await screen.getByRole("button", { name: "Start popout" }).click();
  await expect.element(screen.getByTestId("popout-phase")).toHaveTextContent("listening");
  expect(popoutSpeech.snapshot.phase).toBe("recording");

  // Main-window Escape must NOT cancel the pop-out's dictation or turn live voice off.
  await act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  await expect.element(screen.getByTestId("popout-phase")).toHaveTextContent("listening");
  expect(popoutSpeech.snapshot.phase).toBe("recording");
  expect(popoutSpeech.cancelled).toEqual([]);
  expect(getClientSettings().readAloudEnabled).toBe(true);

  // Escape inside the pop-out DOES cancel its dictation and ends live voice.
  await act(() => {
    popoutWindow.dispatchEvent(
      new popoutWindow.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect.element(screen.getByTestId("popout-phase")).toHaveTextContent("off");
  expect(popoutSpeech.snapshot.phase).toBe("idle");
  expect(popoutSpeech.cancelled).toContain("thread-b");
  expect(getClientSettings().readAloudEnabled).toBe(false);
});
