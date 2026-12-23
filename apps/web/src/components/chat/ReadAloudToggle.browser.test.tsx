import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SpokenWord } from "@t3tools/client-runtime/read-aloud";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

/** Something a test settles by hand, such as a request or a formula's words still loading. */
interface Gate<T> {
  readonly promise: Promise<T>;
  readonly open: (value: T) => void;
}

/** Audio the shared player asked for: its text, settings and signal, and how it ended. */
interface Play {
  readonly text: string;
  readonly settings: ReadAloudSettings;
  readonly signal: AbortSignal;
  ended: boolean;
  /** All the earlier audio had ended when this one was made. */
  readonly afterEarlier: boolean;
  readonly finish: () => void;
  readonly speakWord: (start: number, end: number) => void;
}

/**
 * The real shared player, with fake audio: each `prepare` is recorded in `plays` and plays until
 * the test finishes it or the player stops it. Readings the player was asked for are in `starts`.
 */
const fake = vi.hoisted(() => ({
  disconnected: false,
  keyError: false,
  expandMath: false,
  preparing: vi.fn(),
  keys: { elevenlabs: true } as Record<string, boolean>,
  /** While set, the next key check waits for it. */
  keyGate: null as Gate<Record<string, boolean>> | null,
  cleaned: null as string | null,
  /** While set, cleanups wait for it. */
  cleanupGate: null as Gate<void> | null,
  /** While set, a reply with a formula waits for its words. */
  mathGate: null as Gate<undefined> | null,
  /** While set, audio is made only once it opens. */
  audioGate: null as Gate<void> | null,
  primary: "environment" as string | null,
  threads: new Map<string, unknown>(),
  starts: [] as Array<{ id: string; text: string; settings: ReadAloudSettings }>,
  plays: [] as Play[],
  /** The next audio fails with this message. */
  failure: null as string | null,
}));

vi.mock(import("../../speech/readAloud"), async () => {
  const { createReadAloudController } = await import("@t3tools/client-runtime/read-aloud");
  const controller = createReadAloudController(
    async (text, settings, signal) => {
      await fake.audioGate?.promise;
      signal.throwIfAborted();
      const failure = fake.failure;
      fake.failure = null;
      if (failure !== null) throw new Error(failure);
      let resolve: () => void = () => {};
      const finished = new Promise<void>((done) => {
        resolve = done;
      });
      const listeners = new Set<(word: SpokenWord | null) => void>();
      const play: Play = {
        text,
        settings,
        signal,
        ended: false,
        afterEarlier: fake.plays.every((earlier) => earlier.ended),
        finish: () => {
          play.ended = true;
          resolve();
        },
        speakWord: (start, end) => {
          for (const listener of listeners) listener({ start, end });
        },
      };
      fake.plays.push(play);
      return {
        play: async () => {},
        pause: () => {},
        stop: play.finish,
        finished,
        words: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };
    },
    undefined,
    (markdown) => {
      if (fake.mathGate && markdown.includes("$")) {
        fake.preparing(markdown);
        return fake.mathGate.promise;
      }
      return fake.expandMath ? () => "x squared" : undefined;
    },
  );
  // Records what anyone asks the player to read, as the reply's own button or live voice does.
  const start = controller.start;
  const recorded = Object.assign(controller, {
    start: (...args: Parameters<typeof start>) => {
      fake.starts.push({ id: args[0], text: args[1], settings: args[2] });
      return start(...args);
    },
  });
  return { readAloudController: recorded, warmReadAloud: (() => () => {}) as never };
});

const threadAtom = (threadId: string) => {
  let atom = fake.threads.get(threadId);
  if (atom === undefined) {
    atom = Atom.make({ status: "live", data: Option.none() } as unknown).pipe(Atom.keepAlive);
    fake.threads.set(threadId, atom);
  }
  return atom as Atom.Writable<unknown>;
};

vi.mock(import("../../state/threads"), async (importOriginal) => ({
  ...(await importOriginal()),
  environmentThreadDetails: {
    stateAtom: (ref: { threadId: string }) => threadAtom(ref.threadId),
  } as never,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  readPreparedConnection: () => (fake.disconnected ? null : {}) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  readPrimaryEnvironmentId: (() => fake.primary) as never,
}));
// The requests are faked as plain promises, so running one is just awaiting it.
vi.mock(import("../../speech/runEnvironmentSpeech"), () => ({
  runEnvironmentSpeech: ((request: Promise<unknown>) => request) as never,
}));
vi.mock(import("@t3tools/client-runtime/voice-input"), async (importOriginal) => ({
  ...(await importOriginal()),
  getCloudSpeechKeys: (() => {
    if (fake.keyError) return Promise.reject(new Error("Connection lost"));
    const gate = fake.keyGate;
    fake.keyGate = null;
    return gate ? gate.promise : Promise.resolve(fake.keys);
  }) as never,
  prepareReadAloud: (async (_prepared: unknown, text: string) => {
    await fake.cleanupGate?.promise;
    return fake.cleaned === null ? { text, cleaned: false } : { text: fake.cleaned, cleaned: true };
  }) as never,
}));

import { act, render } from "../../../test/render";
import {
  __setClientSettingsForTests,
  getClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import stylesheet from "../../index.css?inline";
import {
  handsFreeArmedOwnerAtom,
  foregroundReadAloudWindowAtom,
  trackReadAloudWindow,
  readAloudActiveAtom,
  silenceReadAloud,
} from "../../readAloud/readAloud";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { readAloudController } from "../../speech/readAloud";
import { toastManager } from "../ui/toast";
import { ReadAloudBar } from "./ReadAloudBar";
import { ReadAloudButton } from "./ReadAloudButton";
import { LiveVoiceBar } from "./LiveVoiceBar";
import { useHandsFreeConversation } from "../../readAloud/useHandsFreeConversation";
import { ReadAloudThreadWatch, ReadAloudToggle } from "./ReadAloudToggle";

const LABEL = "Live voice: read replies aloud";
const HANDS_FREE_LABEL = "Live voice: talk hands-free and hear replies";
const ENVIRONMENT = EnvironmentId.make("environment");
const READ_ALOUD: ReadAloudSettings = {
  ...DEFAULT_CLIENT_SETTINGS.readAloud,
  provider: "elevenlabs",
  environmentId: ENVIRONMENT,
  speed: 1.25,
};

function gate<T>(): Gate<T> {
  let open: (value: T) => void = () => {};
  const promise = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** The composer's button beside the watch the chat view keeps on its thread. */
const toggle = (threadId: string, isServerThread = true, onTurnOn?: () => void) => (
  <AppAtomRegistryProvider>
    <ReadAloudThreadWatch
      environmentId={ENVIRONMENT}
      threadId={ThreadId.make(threadId)}
      isServerThread={isServerThread}
    />
    <ReadAloudToggle onTurnOn={onTurnOn} />
  </AppAtomRegistryProvider>
);

/** The id a reply's own read-aloud button uses for a message. */
const messageReading = (threadId: string, message = `${threadId}-message`) =>
  `${scopedThreadKey(scopeThreadRef(ENVIRONMENT, ThreadId.make(threadId)))}:${message}`;

type Row = {
  readonly id: string;
  readonly text?: string;
  readonly streaming?: boolean;
  readonly runId?: string;
  readonly user?: boolean;
};

/** The thread now holds these rows, its runs still going. */
function project(threadId: string, rows: ReadonlyArray<Row>) {
  const runs = [...new Set(rows.map((row) => row.runId ?? "run"))];
  appAtomRegistry.set(threadAtom(threadId), {
    status: "live",
    data: Option.some({
      runs: runs.map((id) => ({ id, status: "running" })),
      visibleTurnItems: rows.map((row) => ({
        visibility: "local",
        item: row.user
          ? {
              id: row.id,
              type: "user_message",
              createdBy: "user",
              threadId,
              runId: row.runId ?? "run",
              status: "completed",
              text: row.text ?? "",
            }
          : {
              id: `${row.id}-reply`,
              messageId: row.id,
              type: "assistant_message",
              threadId,
              runId: row.runId ?? "run",
              status: row.streaming ? "running" : "completed",
              streaming: row.streaming ?? false,
              text: row.text ?? "",
            },
      })),
    }),
  });
}

/** One reply in the thread, finished or still being written. */
const receive = (threadId: string, text: string, streaming = false) =>
  project(threadId, [{ id: `${threadId}-message`, text, streaming }]);

const emptyThread = (threadId: string) => project(threadId, []);

const spoken = () => fake.plays.map((play) => play.text);
const playing = () => fake.plays.find((play) => !play.ended);
/** Lets every pending promise run on; the fakes and live voice settle through nothing else. */
const settle = async () => {
  for (let turn = 0; turn < 200; turn++) await Promise.resolve();
};

function reset(
  options: {
    readAloud?: Partial<ReadAloudSettings>;
    cleanup?: boolean;
    enabled?: boolean;
  } = {},
) {
  readAloudController.stop();
  fake.keys = { elevenlabs: true };
  fake.disconnected = false;
  fake.keyError = false;
  fake.expandMath = false;
  fake.preparing.mockClear();
  fake.keyGate = null;
  fake.cleaned = null;
  fake.cleanupGate = null;
  fake.mathGate = null;
  fake.audioGate = null;
  fake.primary = ENVIRONMENT;
  fake.failure = null;
  fake.starts.length = 0;
  fake.plays.length = 0;
  appAtomRegistry.set(handsFreeArmedOwnerAtom, null);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    readAloud: { ...READ_ALOUD, ...options.readAloud },
    readAloudCleanupEnabled: options.cleanup ?? false,
    readAloudEnabled: options.enabled ?? false,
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

  receive("first", "Hello there. Second one. Run `x` now.");
  await expect.poll(() => fake.starts.length).toBe(1);
  // The message's own id and text, so its button and word highlight follow along, with the
  // provider, environment and speed chosen in Settings.
  expect(fake.starts[0]).toEqual({
    id: messageReading("first"),
    text: "Hello there. Second one. Run `x` now.",
    settings: READ_ALOUD,
  });
  await expect.poll(spoken).toEqual(["Hello there. Second one. Run x now."]);
  // Busy until the player has finished, so hands-free keeps the microphone shut.
  expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(true);
  playing()?.finish();
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(false);

  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
});

it("speaks a reply as it is written, sentence by sentence, when cleanup is off", async () => {
  reset();
  emptyThread("streaming");
  await using screen = await render(toggle("streaming"));
  await screen.getByRole("button", { name: LABEL }).click();

  receive("streaming", "Hello there. Seco", true);
  // The first sentence is read while the rest is still being written.
  await expect.poll(spoken).toEqual(["Hello there."]);
  expect(readAloudController.getSnapshot().id).toBe(messageReading("streaming"));
  receive("streaming", "Hello there. Second one. Thi", true);
  await settle();
  // One reading at a time: the next waits for the first to end.
  expect(spoken()).toEqual(["Hello there."]);
  playing()?.finish();
  await expect.poll(spoken).toEqual(["Hello there.", "Second one."]);
  receive("streaming", "Hello there. Second one. Third and last.");
  playing()?.finish();
  await expect.poll(spoken).toEqual(["Hello there.", "Second one.", "Third and last."]);
  // Each reading is the message's own, so its highlight follows along in the thread.
  expect(new Set(fake.starts.map((start) => start.id))).toEqual(
    new Set([messageReading("streaming")]),
  );
  expect(fake.plays.every((play) => play.afterEarlier)).toBe(true);
});

it("cleans a reply up first and follows its words in the message as shown", async () => {
  reset({ cleanup: true });
  const shown = "## Done\n\nI fixed `speech.ts` today.";
  fake.cleaned = "I fixed the speech file today.";
  emptyThread("cleaned");
  await using screen = await render(toggle("cleaned"));
  await screen.getByRole("button", { name: LABEL }).click();
  receive("cleaned", shown);
  await expect.poll(spoken).toEqual(["I fixed the speech file today."]);
  const id = messageReading("cleaned");
  expect(readAloudController.getSnapshot().id).toBe(id);
  // The words heard are the rewrite; the words lit are the message's.
  expect(readAloudController.getReadingMarkdown(id)).toBe(shown);
  playing()?.speakWord(2, 7);
  expect(readAloudController.getHighlight()).toMatchObject({
    id,
    word: {
      start: shown.indexOf("fixed"),
      end: shown.indexOf("fixed") + "fixed".length,
      cue: { text: "fixed" },
    },
  });
  playing()?.speakWord(24, 30);
  expect(readAloudController.getHighlight()?.word.cue?.text).toBe("today.");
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
  const button = screen.getByRole("button", { name: HANDS_FREE_LABEL });
  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => onTurnOn.mock.calls.length).toBe(1);
  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  expect(onTurnOn).toHaveBeenCalledOnce();
});

it.each([
  {
    why: "no key",
    readAloud: {},
    title: "No ElevenLabs API key found",
  },
  {
    why: "no speech provider and no key to fall back on",
    readAloud: { provider: "off", environmentId: null },
    title: "Choose a speech provider in Settings → Voice.",
  },
] as const)("stays off, says why and keeps the microphone shut with $why", async (input) => {
  reset({ readAloud: input.readAloud });
  fake.keys = { elevenlabs: false };
  const threadId = `stays-off-${input.why.replaceAll(" ", "-")}`;
  appAtomRegistry.set(handsFreeArmedOwnerAtom, threadId);
  const onTurnOn = vi.fn();
  using add = vi.spyOn(toastManager, "add");
  emptyThread(threadId);
  await using screen = await render(toggle(threadId, true, onTurnOn));
  const button = screen.getByRole("button", { name: HANDS_FREE_LABEL });
  await button.click();
  await expect.poll(() => add.mock.calls.map(([toast]) => toast.title)).toContain(input.title);
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  // Live voice failed to start, so no composer may go on to open its microphone.
  expect(onTurnOn).not.toHaveBeenCalled();
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
  receive(threadId, "Nobody hears this.");
  await settle();
  expect(fake.starts).toEqual([]);
});

it("keeps live voice from before the upgrade working with no provider picked", async () => {
  reset({ readAloud: { provider: "off", environmentId: null }, enabled: true });
  emptyThread("upgraded");
  await using screen = await render(toggle("upgraded"));
  await expect
    .element(screen.getByRole("button", { name: LABEL }))
    .toHaveAttribute("aria-pressed", "true");
  receive("upgraded", "Still talking.");
  // As before the upgrade: ElevenLabs on this machine's own environment, with its default voice.
  await expect.poll(spoken).toEqual(["Still talking."]);
  expect(fake.plays[0]?.settings).toMatchObject({
    provider: "elevenlabs",
    environmentId: ENVIRONMENT,
    voice: "",
  });
  // Saved, so Settings and each reply's own button show the same choice.
  expect(getClientSettings().readAloud).toMatchObject({
    provider: "elevenlabs",
    environmentId: ENVIRONMENT,
  });
});

it("turns live voice on with no provider picked when this machine has an ElevenLabs key", async () => {
  reset({ readAloud: { provider: "off", environmentId: null } });
  const onTurnOn = vi.fn();
  emptyThread("first-press");
  await using screen = await render(toggle("first-press", true, onTurnOn));
  const button = screen.getByRole("button", { name: HANDS_FREE_LABEL });
  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => onTurnOn.mock.calls.length).toBe(1);
  expect(getClientSettings().readAloud).toMatchObject({
    provider: "elevenlabs",
    environmentId: ENVIRONMENT,
  });
});

it("stops for good when the person presses Stop", async () => {
  reset();
  emptyThread("stop");
  await using screen = await render(toggle("stop"));
  await screen.getByRole("button", { name: LABEL }).click();
  project("stop", [
    { id: "a", text: "First reply." },
    { id: "b", text: "Second reply." },
  ]);
  await expect.poll(spoken).toEqual(["First reply."]);
  // The player bar's Stop.
  readAloudController.stop();
  await settle();
  expect(spoken()).toEqual(["First reply."]);
  expect(readAloudController.getSnapshot().status).toBe("idle");
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(false);
  // The rest of that reply stays quiet too.
  project("stop", [
    { id: "a", text: "First reply." },
    { id: "b", text: "Second reply." },
    { id: "c", text: "More of the same reply." },
  ]);
  await settle();
  expect(spoken()).toEqual(["First reply."]);
  // The answer to the next message is read.
  project("stop", [
    { id: "a", text: "First reply." },
    { id: "b", text: "Second reply." },
    { id: "c", text: "More of the same reply." },
    { id: "d", text: "A new answer.", runId: "run-2" },
  ]);
  await expect.poll(spoken).toEqual(["First reply.", "A new answer."]);
});

it("drops speech still being made when the person presses Stop", async () => {
  reset();
  fake.audioGate = gate();
  emptyThread("stop-early");
  await using screen = await render(toggle("stop-early"));
  await screen.getByRole("button", { name: LABEL }).click();
  project("stop-early", [
    { id: "a", text: "First reply." },
    { id: "b", text: "Second reply." },
  ]);
  await expect.poll(() => readAloudController.getSnapshot().status).toBe("loading");
  readAloudController.stop();
  fake.audioGate.open();
  await settle();
  expect(spoken()).toEqual([]);
  expect(fake.starts.map((start) => start.id)).toEqual([messageReading("stop-early", "a")]);
  expect(readAloudController.getSnapshot().status).toBe("idle");
});

it("cuts the reading on a thread switch and when the user interrupts", async () => {
  reset();
  emptyThread("left");
  emptyThread("right");
  await using screen = await render(toggle("left"));
  await screen.getByRole("button", { name: LABEL }).click();

  receive("left", "From the left.");
  await expect.poll(() => readAloudController.getSnapshot().id).toBe(messageReading("left"));
  await screen.rerender(toggle("right"));
  await expect.poll(() => readAloudController.getSnapshot().status).toBe("idle");
  receive("right", "From the right.");
  await expect.poll(() => readAloudController.getSnapshot().id).toBe(messageReading("right"));
  expect(spoken()).toEqual(["From the left.", "From the right."]);

  silenceReadAloud();
  expect(readAloudController.getSnapshot().status).toBe("idle");
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(false);
});

it("lets a reply the person chose to hear finish before speaking the next", async () => {
  reset();
  emptyThread("manual");
  await using screen = await render(toggle("manual"));
  await screen.getByRole("button", { name: LABEL }).click();
  void readAloudController.start("chosen", "An older reply.", READ_ALOUD);
  receive("manual", "A new reply.");
  // Waiting for the player counts as busy, so hands-free stays shut.
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(true);
  await expect.poll(spoken).toEqual(["An older reply."]);
  playing()?.finish();
  await expect.poll(spoken).toEqual(["An older reply.", "A new reply."]);
  expect(fake.starts.map((start) => start.id)).toEqual(["chosen", messageReading("manual")]);
});

it("does not read a reply again that the person already played", async () => {
  reset({ cleanup: true });
  fake.cleaned = "The same reply, cleaned up.";
  fake.cleanupGate = gate();
  emptyThread("heard");
  await using screen = await render(toggle("heard"));
  await screen.getByRole("button", { name: LABEL }).click();
  receive("heard", "The same reply.");
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(true);
  // The person plays it from its own button while live voice is still cleaning it up.
  void readAloudController.start(messageReading("heard"), "The same reply.", READ_ALOUD);
  await expect.poll(spoken).toEqual(["The same reply."]);
  playing()?.finish();
  fake.cleanupGate.open();
  await settle();
  expect(spoken()).toEqual(["The same reply."]);
  await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(false);
});

it("keeps a reply's budget when cleanup changes nothing and code blocks are read", async () => {
  reset({ cleanup: true, readAloud: { skipCodeBlocks: false } });
  emptyThread("budget");
  await using screen = await render(toggle("budget"));
  await screen.getByRole("button", { name: LABEL }).click();
  receive("budget", `Lead.\n\n~~~text\n${"code ".repeat(800)}\n~~~`);
  await expect.poll(() => fake.plays.length).toBeGreaterThan(0);
  await settle();
  expect(spoken().join("").length).toBeLessThanOrEqual(3_000);
});

it("speaks a reply that arrives in the same update as the message it answers", async () => {
  reset();
  emptyThread("batched");
  await using screen = await render(toggle("batched"));
  await screen.getByRole("button", { name: LABEL }).click();
  project("batched", [
    { id: "asked", user: true, text: "Question?" },
    { id: "answer", text: "The answer is", streaming: true },
  ]);
  project("batched", [
    { id: "asked", user: true, text: "Question?" },
    { id: "answer", text: "The answer is yes." },
  ]);
  await expect.poll(spoken).toEqual(["The answer is yes."]);
});

it("says nothing when turned off while a formula's words are still loading", async () => {
  reset();
  fake.mathGate = gate();
  emptyThread("math");
  await using screen = await render(toggle("math"));
  const button = screen.getByRole("button", { name: LABEL });
  await button.click();
  receive("math", "The area is $x^2$.");
  await expect.poll(() => fake.starts.length).toBe(1);
  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  fake.mathGate.open(undefined);
  await settle();
  expect(spoken()).toEqual([]);
  expect(readAloudController.getSnapshot().status).toBe("idle");
});

it("turns live voice off when its key is gone", async () => {
  reset();
  using add = vi.spyOn(toastManager, "add");
  emptyThread("key-gone");
  await using screen = await render(toggle("key-gone"));
  const button = screen.getByRole("button", { name: LABEL });
  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "true");
  appAtomRegistry.set(handsFreeArmedOwnerAtom, "key-gone");
  // The key was removed in Settings while live voice was on.
  fake.keys = { elevenlabs: false };
  fake.failure = "Add your ElevenLabs API key in Settings → Voice.";
  receive("key-gone", "Nobody hears this.");
  await expect
    .poll(() => add.mock.calls.map(([toast]) => toast.title))
    .toContain("No ElevenLabs API key found");
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
});

it("ignores a late key check for a provider the person has since changed", async () => {
  reset();
  using add = vi.spyOn(toastManager, "add");
  const late = gate<Record<string, boolean>>();
  fake.keyGate = late;
  emptyThread("late-check");
  await using screen = await render(toggle("late-check"));
  const button = screen.getByRole("button", { name: LABEL });
  await button.click();
  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  // The person switches to the system voice and turns live voice on again.
  const { updateClientSettings } = await import("../../hooks/useSettings");
  await updateClientSettings({ readAloud: { ...READ_ALOUD, provider: "system" } });
  await button.click();
  await expect.element(button).toHaveAttribute("aria-pressed", "true");
  appAtomRegistry.set(handsFreeArmedOwnerAtom, "late-check");
  late.open({ elevenlabs: false });
  await settle();
  await expect.element(button).toHaveAttribute("aria-pressed", "true");
  expect(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBe("late-check");
  expect(add.mock.calls.map(([toast]) => toast.title)).not.toContain("No ElevenLabs API key found");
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
  await expect.poll(spoken).toEqual(["First words."]);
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

it("follows focus across two windows and restores the main window watcher when a pop-out closes", async () => {
  reset();
  emptyThread("main-win");
  emptyThread("popout-win");

  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  using _iframe = { [Symbol.dispose]: () => iframe.remove() };
  const popoutWindow = iframe.contentWindow as Window & typeof globalThis;

  const { OwnerWindowContext } = await import("../../lib/ownerWindow");
  const renderTwoWindows = (popoutOpen: boolean) => (
    <AppAtomRegistryProvider>
      <ReadAloudThreadWatch
        environmentId={ENVIRONMENT}
        threadId={ThreadId.make("main-win")}
        isServerThread
      />
      <ReadAloudToggle />
      {popoutOpen ? (
        <OwnerWindowContext value={popoutWindow}>
          <ReadAloudThreadWatch
            environmentId={ENVIRONMENT}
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
  project("main-win", [{ id: "main-bg", text: "Main while backgrounded.", streaming: false }]);
  project("popout-win", [{ id: "popout-1", text: "Popout speaking.", streaming: false }]);
  await expect.poll(spoken).toEqual(["Popout speaking."]);
  playing()?.finish();

  // Focusing the main window switches playback back to the main thread.
  window.dispatchEvent(new Event("focus"));
  project("popout-win", [
    { id: "popout-1", text: "Popout speaking.", streaming: false },
    { id: "popout-bg", text: "Popout while backgrounded.", streaming: false },
  ]);
  project("main-win", [
    { id: "main-bg", text: "Main while backgrounded.", streaming: false },
    { id: "main-1", text: "Main speaking.", streaming: false },
  ]);
  await expect.poll(spoken).toEqual(["Popout speaking.", "Main speaking."]);
  playing()?.finish();

  // Focusing the pop-out again and then closing it restores the still-mounted main window watcher.
  popoutWindow.dispatchEvent(new popoutWindow.Event("focus"));
  await screen.rerender(renderTwoWindows(false));
  project("main-win", [
    { id: "main-bg", text: "Main while backgrounded.", streaming: false },
    { id: "main-1", text: "Main speaking.", streaming: false },
    { id: "main-2", text: "Main restored after popout close.", streaming: false },
  ]);
  await expect
    .poll(spoken)
    .toEqual(["Popout speaking.", "Main speaking.", "Main restored after popout close."]);
});

it.each(["toolbar", "message"])(
  "P1-2 %s Stop mutes the running turn even after revisiting it",
  async (surface) => {
    reset({ enabled: true });
    const id = "stop-" + surface;
    emptyThread(id);
    emptyThread("away");
    const view = (thread: string) => (
      <>
        {toggle(thread)}
        {surface === "toolbar" ? (
          <ReadAloudBar />
        ) : (
          <ReadAloudButton
            id={messageReading(thread, "first")}
            text="First."
            environmentId={ENVIRONMENT}
            windowsDrivePaths={false}
          />
        )}
      </>
    );
    await using screen = await render(view(id));
    const rows = [{ id: "first", text: "First." }];
    project(id, rows);
    await expect.poll(spoken).toEqual(["First."]);
    await screen.getByRole("button", { name: "Stop reading" }).click();
    expect(readAloudController.getSnapshot().status).toBe("idle");
    rows.push({ id: "second", text: "After stop." });
    project(id, rows);
    await settle();
    expect.soft(spoken()).toEqual(["First."]);
    await screen.rerender(view("away"));
    await screen.rerender(view(id));
    rows.push({ id: "third", text: "After return." });
    project(id, rows);
    await settle();
    expect.soft(spoken()).toEqual(["First."]);
    playing()?.finish();
    await settle();
    project(id, [...rows, { id: "later", text: "Fresh turn.", runId: "new-run" }]);
    await settle();
    expect(spoken().at(-1)).toBe("Fresh turn.");
  },
);

it("P1-3 send or interrupt cancels pending manual formula preparation", async () => {
  reset();
  const words = gate<undefined>();
  fake.mathGate = words;
  await using screen = await render(
    <ReadAloudButton
      id="manual-formula"
      text="Area is $x^2$."
      environmentId={ENVIRONMENT}
      windowsDrivePaths={false}
    />,
  );
  await screen.getByRole("button", { name: "Read aloud" }).click();
  expect(fake.preparing).toHaveBeenCalledWith("Area is $x^2$.");
  expect(spoken()).toEqual([]);
  silenceReadAloud();
  words.open(undefined);
  await settle();
  expect.soft(spoken()).toEqual([]);
  expect.soft(readAloudController.getSnapshot().status).toBe("idle");
  readAloudController.stop();
  await screen.getByRole("button", { name: "Read aloud" }).click();
  await settle();
  expect(playing()?.text).toContain("Area");
});

function ListeningDraft({
  draft,
  start,
}: {
  draft: string;
  start: (draft: string) => Promise<void>;
}) {
  const voice = useHandsFreeConversation({
    liveVoiceOn: useClientSettings((settings) => settings.readAloudEnabled),
    allowed: true,
    ownerKey: draft,
    armKey: draft,
    armIsDraft: true,
    threadRunning: false,
    draftHasText: false,
    sendBusy: false,
    questionPending: false,
    silenceMs: 1400,
    speech: {
      ready: true,
      state: { phase: "idle", error: null, errorAction: null },
      level: 0,
      start: () => start(draft),
      cancelOwner: () => {},
    },
    submitTurn: () => {},
  });
  return (
    <>
      <ReadAloudToggle onTurnOn={voice.begin} />
      {voice.phase !== "off" || voice.awaitingStart ? (
        <LiveVoiceBar
          phase={voice.phase}
          hold={voice.hold}
          pauseReason={voice.pauseReason}
          sendPending={voice.sendPending}
          level={0}
          microphoneReady={voice.microphoneReady}
          onStart={voice.begin}
          onInterrupt={voice.interrupt}
          onResume={voice.resume}
          onStop={voice.stop}
        />
      ) : null}
    </>
  );
}

it.each(["draft", "window", "disconnected", "failed", "pending"])(
  "P1-4 %s key check cannot start the microphone without current consent",
  async (change) => {
    reset();
    const starts: string[] = [];
    const view = (draft: string) => (
      <AppAtomRegistryProvider>
        <ListeningDraft
          draft={draft}
          start={async (key) => {
            starts.push(key);
          }}
        />
      </AppAtomRegistryProvider>
    );
    await using screen = await render(view("control"));
    const press = () => screen.getByRole("button", { name: HANDS_FREE_LABEL }).click();
    await press();
    await settle();
    expect(starts).toEqual(["control"]);
    await press();
    await screen.rerender(<div />);
    starts.length = 0;
    const late = gate<Record<string, boolean>>();
    fake.disconnected = change === "disconnected";
    fake.keyError = change === "failed";
    if (!fake.disconnected && !fake.keyError) fake.keyGate = late;
    const frame = document.createElement("iframe");
    document.body.append(frame);
    using _frame = { [Symbol.dispose]: () => frame.remove() };
    const other = frame.contentWindow as Window & typeof globalThis;
    using _track = { [Symbol.dispose]: trackReadAloudWindow(other) };
    await screen.rerender(view("original"));
    await press();
    expect(fake.keyGate).toBeNull();
    if (change === "draft") await screen.rerender(view("different"));
    if (change === "window") {
      await act(() => {
        other.dispatchEvent(new other.Event("focus"));
      });
      expect(appAtomRegistry.get(foregroundReadAloudWindowAtom) === other).toBe(true);
    }
    if (change === "pending") {
      const start = screen.getByRole("button", { name: "Start listening" }).query();
      if (start instanceof HTMLButtonElement && !start.disabled) await act(() => start.click());
      expect.soft(starts).toEqual([]);
    }
    await act(async () => {
      late.open({ elevenlabs: change !== "pending" });
      await settle();
    });
    expect.soft(starts).toEqual([]);
    expect.soft(appAtomRegistry.get(handsFreeArmedOwnerAtom)).toBeNull();
    if (change === "window")
      expect(appAtomRegistry.get(foregroundReadAloudWindowAtom) === other).toBe(true);
    if (change === "disconnected" || change === "failed")
      expect(getClientSettings().readAloudEnabled).toBe(false);
  },
);

it("P2 pause releases the microphone gate for manual and live voice", async () => {
  reset({ enabled: true });
  emptyThread("pause");
  await using screen = await render(
    <>
      {toggle("pause")}
      <ReadAloudBar />
    </>,
  );
  for (const source of ["manual", "live"]) {
    if (source === "manual") void readAloudController.start("by-hand", "Manual.", READ_ALOUD);
    else receive("pause", "Live.");
    await expect.poll(() => readAloudController.getSnapshot().status).toBe("playing");
    expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(true);
    await screen.getByRole("button", { name: "Pause reading" }).click();
    expect(readAloudController.getSnapshot().status).toBe("paused");
    expect.soft(appAtomRegistry.get(readAloudActiveAtom), source).toBe(false);
    await screen.getByRole("button", { name: "Resume reading" }).click();
    await expect.poll(() => appAtomRegistry.get(readAloudActiveAtom)).toBe(true);
    playing()?.finish();
    await settle();
  }
});

it("P2 inherited skipped cleanup excludes fenced code with Skip off", async () => {
  reset({ enabled: true, cleanup: true, readAloud: { skipCodeBlocks: false } });
  emptyThread("skip");
  await using _screen = await render(toggle("skip"));
  receive("skip", "Before.\n\n```js\nCANARY.\n```\n\nAfter.");
  await settle();
  expect(spoken().join(" ")).toContain("Before.");
  expect(spoken().join(" ")).toContain("After.");
  expect(spoken().join(" ")).not.toContain("CANARY");
});

it("P2 inherited expanded formulas stay within 3000 spoken characters", async () => {
  reset({ enabled: true });
  fake.expandMath = true;
  emptyThread("expanded");
  await using _screen = await render(toggle("expanded"));
  receive("expanded", "$x^2$. ".repeat(375));
  await settle();
  for (let remaining = 375; playing() && remaining > 0; remaining--) {
    playing()?.finish();
    await settle();
  }
  expect(playing()).toBeUndefined();
  const text = spoken().join("");
  expect(text).toContain("x squared");
  expect(text.length).toBeLessThanOrEqual(3000);
});

it("P2 inherited streaming cannot repeat a no-space sentence", async () => {
  reset({ enabled: true });
  emptyThread("stream");
  await using _screen = await render(toggle("stream"));
  receive("stream", "你好。下", true);
  await settle();
  expect(spoken()).toEqual(["你好。"]);
  receive("stream", "你好。下一句。");
  playing()?.finish();
  await settle();
  expect(spoken()).toEqual(["你好。", "下一句。"]);
});

it("P2 inherited Off during lookup leaves the provider off", async () => {
  reset({ readAloud: { provider: "off", environmentId: null } });
  const late = gate<Record<string, boolean>>();
  fake.keyGate = late;
  await using screen = await render(toggle("adopt"));
  const button = screen.getByRole("button", { name: LABEL });
  await button.click();
  expect(fake.keyGate).toBeNull();
  await button.click();
  late.open({ elevenlabs: true });
  await settle();
  expect(getClientSettings().readAloudEnabled).toBe(false);
  expect(getClientSettings().readAloud.provider).toBe("off");
});
