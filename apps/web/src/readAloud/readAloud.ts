import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { getCloudSpeechKeys, prepareReadAloud } from "@t3tools/client-runtime/voice-input";
import {
  CLOUD_SPEECH_PROVIDER_NAMES,
  type EnvironmentId,
  type ReadAloudSettings,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings, updateClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readAloudController } from "../speech/readAloud";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import { readPrimaryEnvironmentId } from "../state/environments";
import { readPreparedConnection } from "../state/session";
import { environmentThreadDetails } from "../state/threads";
import { cleanUpReply } from "./cleanUpReply";
import { createReplyTracker } from "./replyTracker";
import { createSpeakableFeed, type Utterance } from "./speakableFeed";

/*
 * Live voice reads each new reply in the open thread through the one read-aloud player, the same
 * one a reply's own play button uses: its provider, environment, voice, speed and word highlight.
 * Live voice only decides what to say and when, and cleans a reply up first when asked to. Every
 * reading is the message's own, so its button and highlight follow along in the thread.
 */

/** Why live voice could not start, worded for the person; the toggle shows it. */
export const readAloudProblemAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("read-aloud-problem"),
);

/** True while the player is audible; the toggle animates its icon. */
export const readAloudSpeakingAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("read-aloud-speaking"),
);

/**
 * True from the moment a reply has something to say until the player has finished reading it,
 * including while a message is cleaned up or speech is made, and while the player reads anything
 * else. Hands-free keeps the microphone closed while it holds.
 */
export const readAloudActiveAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("read-aloud-active"),
);

/**
 * The composer the person last told to listen hands-free. Kept in memory only, so a reload or an
 * upgrade with live voice saved on reads replies aloud but never opens the microphone unasked.
 */
export const handsFreeArmedOwnerAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("hands-free-armed-owner"),
);

interface Watch {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly tracker: ReturnType<typeof createReplyTracker>;
  holders: number;
  unsubscribe: (() => void) | null;
}

/** One utterance as the player knows it: under the message's own id. */
interface Reading extends Utterance {
  readonly id: string;
}

let watch: Watch | null = null;
// Utterances wait here for the player; each is read to its end before the next starts.
let waiting: Reading[] = [];
let reading: Reading | null = null;
// True while the player is asked to read `reading`, from the call until it returns.
let readingStarted = false;
// Messages the person played themselves since live voice queued them; they are not read again.
let heard = new Set<string>();
// Moves on whenever live voice is silenced, so a reading that ends afterwards hands nothing on.
let turn = 0;
// Set while live voice stops the player itself, which is no Stop from the person.
let stopping = false;

const playerBusy = () => {
  const { status } = readAloudController.getSnapshot();
  return status === "loading" || status === "playing" || status === "paused";
};

function refresh() {
  appAtomRegistry.set(
    readAloudSpeakingAtom,
    readAloudController.getSnapshot().status === "playing",
  );
  appAtomRegistry.set(
    readAloudActiveAtom,
    feed.busy() || waiting.length > 0 || reading !== null || playerBusy(),
  );
}

/**
 * The key belongs to the machine running this app, so its own server cleans replies up, also for
 * threads on other environments. A client without a local server asks the thread's environment.
 */
function cleanupConnection(threadEnvironmentId: EnvironmentId) {
  const primary = readPrimaryEnvironmentId();
  const prepared =
    (primary === null ? null : readPreparedConnection(primary)) ??
    readPreparedConnection(threadEnvironmentId);
  if (prepared === null) throw new Error("No environment to clean the reply up.");
  return prepared;
}

// One cleanup request per finished message; it falls back to the reply as written.
const feed = createSpeakableFeed({
  prepare: async (reply, signal) => {
    const settings = getClientSettings();
    if (!settings.readAloudCleanupEnabled || watch === null) return null;
    const { environmentId } = watch;
    return cleanUpReply(reply, (text) =>
      runEnvironmentSpeech(
        prepareReadAloud(cleanupConnection(environmentId), text, settings.readAloudCleanupPrompt),
        { signal },
      ),
    );
  },
  speak: (utterance) => {
    if (watch === null) return;
    const id = `${watch.key}:${utterance.messageId}`;
    if (heard.has(id)) return;
    waiting.push({ ...utterance, id });
    void play();
  },
  skipCodeBlocks: () => getClientSettings().readAloud.skipCodeBlocks,
  onBusyChange: refresh,
});

/** Waits until the player has nothing to read, such as a reply the person chose to hear. */
const playerIdle = () =>
  new Promise<void>((resolve) => {
    if (!playerBusy()) return resolve();
    const unsubscribe = readAloudController.subscribe(() => {
      if (playerBusy()) return;
      unsubscribe();
      resolve();
    });
  });

/** Stops the player for live voice, which the person's Stop listeners must not take as theirs. */
function stopPlayer() {
  stopping = true;
  try {
    readAloudController.stop();
  } finally {
    stopping = false;
  }
}

/**
 * Live voice from before read aloud had a provider of its own used ElevenLabs on this machine's
 * environment. With no provider picked and such a key there, that choice is saved and used, so
 * nobody has to pick one after the upgrade. The voice and model stay the environment's defaults.
 */
let adopting: Promise<boolean> | null = null;
function adoptMachineVoice() {
  adopting ??= (async () => {
    const environmentId = readPrimaryEnvironmentId() ?? watch?.environmentId ?? null;
    const prepared = environmentId === null ? null : readPreparedConnection(environmentId);
    if (prepared === null) return false;
    const keys = await runEnvironmentSpeech(getCloudSpeechKeys(prepared)).catch(() => null);
    if (!keys?.elevenlabs) return false;
    const current = getClientSettings().readAloud;
    // Someone picked a provider meanwhile.
    if (current.provider !== "off") return true;
    await updateClientSettings({
      readAloud: { ...current, provider: "elevenlabs", environmentId },
    });
    return true;
  })().finally(() => {
    adopting = null;
  });
  return adopting;
}

const chooseProvider = () => m(msg("Choose a speech provider in Settings → Voice."));
const noKey = (provider: keyof typeof CLOUD_SPEECH_PROVIDER_NAMES) => {
  const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
  return m(msg`No ${{ company }} API key found`);
};

/** What to tell the person when the environment has no key for the cloud provider picked. */
async function missingKey(settings: ReadAloudSettings) {
  const { provider } = settings;
  if (provider === "off" || provider === "system" || provider === "local") return null;
  const prepared =
    settings.environmentId === null ? null : readPreparedConnection(settings.environmentId);
  if (prepared === null) return null;
  const keys = await runEnvironmentSpeech(getCloudSpeechKeys(prepared)).catch(() => null);
  return keys === null || keys[provider] ? null : noKey(provider);
}

/** The settings to read with: the ones picked, or this machine's ElevenLabs when none are. */
async function readingSettings() {
  const settings = getClientSettings().readAloud;
  if (settings.provider !== "off") return settings;
  return (await adoptMachineVoice()) ? getClientSettings().readAloud : null;
}

async function play() {
  if (reading !== null) return;
  const next = waiting.shift();
  if (next === undefined) return refresh();
  reading = next;
  const current = turn;
  refresh();
  try {
    // A reading the person started is theirs; live voice speaks once it ends.
    await playerIdle();
    if (current !== turn || heard.has(next.id)) return;
    const settings = await readingSettings();
    if (current !== turn) return;
    if (settings === null) return reportProblem(chooseProvider());
    readingStarted = true;
    try {
      await readAloudController.start(
        next.id,
        next.markdown,
        settings,
        next.from > 0 ? next.from : undefined,
        next.from > 0,
        false,
        { until: next.until, ...(next.shown === undefined ? {} : { shown: next.shown }) },
      );
    } finally {
      readingStarted = false;
    }
    if (current !== turn) return;
    const after = readAloudController.getSnapshot();
    if (after.id === next.id && after.status === "error") {
      // A key removed while live voice is on turns it off, as a missing key does when it starts.
      const problem = await missingKey(settings);
      if (current !== turn) return;
      if (problem !== null) return reportProblem(problem);
      silence();
      toastManager.add({
        id: "read-aloud",
        type: "error",
        title: m(msg("Could not read the reply aloud")),
        ...(after.error ? { description: after.error } : {}),
      });
      return;
    }
    // The person moved within this reading or changed its speed; it is still this reading.
    if (after.id === next.id) await playerIdle();
  } finally {
    reading = null;
    void play();
  }
}

/** Forgets what live voice still had to say, and stops the player if it is saying it. */
function quiet() {
  turn++;
  feed.stop();
  waiting = [];
  // Also while the player still waits for a formula's words and shows nothing yet.
  const { id, status } = readAloudController.getSnapshot();
  if (reading !== null && readingStarted && (id === reading.id || status === "idle")) stopPlayer();
  refresh();
}

/** Quiet, and says nothing more of the messages under way. */
function silence() {
  watch?.tracker.silence();
  quiet();
}

readAloudController.subscribe(() => {
  const { id, status } = readAloudController.getSnapshot();
  // A message the person plays is theirs; live voice does not read it again.
  if (
    id !== null &&
    (status === "loading" || status === "playing") &&
    !(readingStarted && reading?.id === id)
  )
    heard.add(id);
  refresh();
});

// The person's Stop ends this reply: nothing more of it plays by itself. The next one is read.
readAloudController.subscribeStop(() => {
  if (stopping) return;
  watch?.tracker.mute();
  quiet();
});

function release() {
  watch?.unsubscribe?.();
  watch = null;
  heard = new Set();
  silence();
}

/**
 * Speaks new replies in this thread until the returned function runs. Watching another thread
 * stops the one before. Releasing and watching the same thread again at once changes nothing.
 */
export function watchReadAloudThread(threadRef: ScopedThreadRef, isServerThread: boolean) {
  const key = scopedThreadKey(threadRef);
  if (watch?.key !== key) {
    release();
    watch = {
      key,
      environmentId: threadRef.environmentId,
      // With cleanup on, a message is read once whole, so the cleanup can see it entire.
      tracker: createReplyTracker({
        threadId: threadRef.threadId,
        startsEmpty: !isServerThread,
        wholeMessages: () => getClientSettings().readAloudCleanupEnabled,
      }),
      holders: 0,
      unsubscribe: null,
    };
  }
  const current = watch;
  current.holders++;
  if (isServerThread && current.unsubscribe === null) {
    current.unsubscribe = appAtomRegistry.subscribe(
      environmentThreadDetails.stateAtom(threadRef),
      (state) => {
        const step = current.tracker.observe(state);
        // The tracker has already dropped what the stop ends, and may have begun what answers it.
        if (step.stop) quiet();
        feed.push(step.speak);
      },
      { immediate: true },
    );
  }
  return () => {
    current.holders--;
    queueMicrotask(() => {
      if (current.holders === 0 && watch === current) release();
    });
  };
}

/** The user sent a message or interrupted the reply: stop talking about it. */
export function silenceReadAloud() {
  if (watch === null) return;
  silence();
}

// Each press counts, so the verdict of an older one changes nothing.
let attempt = 0;

function reportProblem(problem: string) {
  appAtomRegistry.set(readAloudProblemAtom, problem);
  appAtomRegistry.set(handsFreeArmedOwnerAtom, null);
  silence();
  void updateClientSettings({ readAloudEnabled: false });
  toastManager.add({ id: "read-aloud", type: "error", title: problem });
}

/** The person turned live voice off. */
export function stopReadAloud() {
  attempt++;
  void updateClientSettings({ readAloudEnabled: false });
}

/**
 * The person turned live voice on. True, at once when nothing needs checking, once read aloud has
 * a provider and, for a cloud one, its key; with no provider picked, this machine's ElevenLabs key
 * is used. Otherwise live voice goes off again and says why, and the answer is false: nothing that
 * would only follow live voice, such as hands-free listening, may start.
 */
export function startReadAloud(): boolean | Promise<boolean> {
  const mine = ++attempt;
  appAtomRegistry.set(readAloudProblemAtom, null);
  const settings = getClientSettings().readAloud;
  void updateClientSettings({ readAloudEnabled: true });
  if (settings.provider === "system" || settings.provider === "local") return true;
  return confirm(mine, settings);
}

async function confirm(mine: number, settings: ReadAloudSettings) {
  // Still the press the person made last, with the choice it was made with.
  const current = () => {
    const now = getClientSettings();
    return (
      mine === attempt &&
      now.readAloudEnabled &&
      (settings.provider === "off" ||
        (now.readAloud.provider === settings.provider &&
          now.readAloud.environmentId === settings.environmentId))
    );
  };
  const { provider } = settings;
  if (provider === "off") {
    const adopted = await adoptMachineVoice();
    if (!current()) return false;
    if (!adopted) reportProblem(chooseProvider());
    return adopted;
  }
  if (provider === "system" || provider === "local") return current();
  const prepared =
    settings.environmentId === null ? null : readPreparedConnection(settings.environmentId);
  // Without a connection there is nothing to ask; the player says what is wrong when it reads.
  if (prepared === null) return current();
  try {
    const keys = await runEnvironmentSpeech(getCloudSpeechKeys(prepared));
    if (!current()) return false;
    if (keys[provider]) return true;
    reportProblem(noKey(provider));
    return false;
  } catch {
    // The player reports a failure to reach the environment when it reads.
    return current();
  }
}
