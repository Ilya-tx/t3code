import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { getCloudSpeechKeys, prepareReadAloud } from "@t3tools/client-runtime/voice-input";
import { CLOUD_SPEECH_PROVIDER_NAMES } from "@t3tools/contracts/speech";
import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { READ_ALOUD_MAX_REPLY_CHARS } from "@t3tools/shared/readAloud";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings, updateClientSettings } from "../hooks/useSettings";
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
 * including while a message is cleaned up or speech is made, and while the player is loading or
 * playing anything else. Hands-free keeps the microphone closed while it holds.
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

/** The window that currently owns live voice listening and playback; null when none is mounted. */
export const foregroundReadAloudWindowAtom = Atom.make<Window | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("foreground-read-aloud-window"),
);

/** True while a live-voice toggle press is still verifying provider keys on the environment. */
export const readAloudConfirmingAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("read-aloud-confirming"),
);

interface Watch {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly ownerWindow: Window;
  readonly tracker: ReturnType<typeof createReplyTracker>;
  unsubscribe: (() => void) | null;
}

interface WatchRegistration {
  readonly id: number;
  readonly threadRef: ScopedThreadRef;
  readonly key: string;
  readonly isServerThread: boolean;
  readonly ownerWindow: Window;
}

/** One utterance as the player knows it: under the message's own id. */
interface Reading extends Utterance {
  readonly id: string;
}

let watch: Watch | null = null;
let nextRegistrationId = 0;
const registrations: WatchRegistration[] = [];
const windowHolders = new Map<Window, { count: number; readonly dispose: () => void }>();
// Runs the person explicitly stopped, keyed by thread so leaving and returning keeps them muted.
const mutedRunsByThread = new Map<string, Set<RunId>>();

function mutedRunsFor(threadKey: string): Set<RunId> {
  const existing = mutedRunsByThread.get(threadKey);
  if (existing) return existing;
  if (mutedRunsByThread.size >= 200) {
    const oldest = mutedRunsByThread.keys().next().value;
    if (oldest !== undefined) mutedRunsByThread.delete(oldest);
  }
  const created = new Set<RunId>();
  mutedRunsByThread.set(threadKey, created);
  return created;
}

// Utterances wait here for the player; each is read to its end before the next starts.
let waiting: Reading[] = [];
let reading: Reading | null = null;
// True while the player is asked to read `reading`, from the call until it returns.
let readingStarted = false;
// Messages the person played themselves since live voice queued them; they are not read again.
let heard = new Set<string>();
// Expanded spoken characters already sent to the backend for each message id, enforcing the cap.
let spokenCharsByMessage = new Map<string, number>();
// Moves on whenever live voice is silenced, so a reading that ends afterwards hands nothing on.
let turn = 0;
// Set while live voice stops the player itself, which is no Stop from the person.
let stopping = false;

const playerBusy = () => {
  const { status } = readAloudController.getSnapshot();
  return status === "loading" || status === "playing" || status === "paused";
};

const playerAudibleOrLoading = () => {
  const { status } = readAloudController.getSnapshot();
  return status === "loading" || status === "playing";
};

function refresh() {
  const { status } = readAloudController.getSnapshot();
  appAtomRegistry.set(readAloudSpeakingAtom, status === "playing");
  appAtomRegistry.set(
    readAloudActiveAtom,
    status === "paused"
      ? false
      : feed.busy() || waiting.length > 0 || reading !== null || playerAudibleOrLoading(),
  );
}

function setForegroundWindow(next: Window | null) {
  if (appAtomRegistry.get(foregroundReadAloudWindowAtom) !== next) {
    appAtomRegistry.set(foregroundReadAloudWindowAtom, next);
  }
}

/** Claims live voice playback and hands-free listening for `ownerWindow`. */
export function claimReadAloudWindow(ownerWindow: Window = window) {
  setForegroundWindow(ownerWindow);
  reconcileActiveWatch();
}

/** Tracks focus on `ownerWindow` while at least one live-voice consumer is mounted in it. */
export function trackReadAloudWindow(ownerWindow: Window = window): () => void {
  const existing = windowHolders.get(ownerWindow);
  if (existing) {
    existing.count++;
  } else {
    const claim = () => claimReadAloudWindow(ownerWindow);
    ownerWindow.addEventListener("focus", claim);
    ownerWindow.addEventListener("pointerdown", claim, true);
    windowHolders.set(ownerWindow, {
      count: 1,
      dispose: () => {
        ownerWindow.removeEventListener("focus", claim);
        ownerWindow.removeEventListener("pointerdown", claim, true);
      },
    });
    const current = appAtomRegistry.get(foregroundReadAloudWindowAtom);
    if (current === null || (!current.document.hasFocus() && ownerWindow.document.hasFocus())) {
      setForegroundWindow(ownerWindow);
    }
  }
  return () => {
    const entry = windowHolders.get(ownerWindow);
    if (!entry) return;
    entry.count--;
    if (entry.count > 0) return;
    entry.dispose();
    windowHolders.delete(ownerWindow);
    if (appAtomRegistry.get(foregroundReadAloudWindowAtom) === ownerWindow) {
      const remaining = [...windowHolders.keys()];
      const next =
        remaining.find((candidate) => candidate.document.hasFocus()) ?? remaining.at(-1) ?? null;
      setForegroundWindow(next);
      reconcileActiveWatch();
    }
  };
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
  skipCodeBlocks: () =>
    getClientSettings().readAloudCleanupEnabled || getClientSettings().readAloud.skipCodeBlocks,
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
    if (!getClientSettings().readAloudEnabled) return false;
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

const chooseProvider = async () =>
  (await getMessages())(msg("Choose a speech provider in Settings → Voice."));
const noKey = async (provider: keyof typeof CLOUD_SPEECH_PROVIDER_NAMES) => {
  const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
  return (await getMessages())(msg`No ${{ company }} API key found`);
};

/** What to tell the person when the environment has no key for the cloud provider picked. */
async function missingKey(settings: ReadAloudSettings) {
  const { provider } = settings;
  if (provider === "off" || provider === "system" || provider === "local") return null;
  const prepared =
    settings.environmentId === null ? null : readPreparedConnection(settings.environmentId);
  if (prepared === null) return null;
  const keys = await runEnvironmentSpeech(getCloudSpeechKeys(prepared)).catch(() => null);
  return keys === null || keys[provider] ? null : await noKey(provider);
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
    if (settings === null) return reportProblem(await chooseProvider());
    readingStarted = true;
    try {
      const effectiveSettings =
        getClientSettings().readAloudCleanupEnabled && !settings.skipCodeBlocks
          ? { ...settings, skipCodeBlocks: true }
          : settings;
      const usedChars = spokenCharsByMessage.get(next.id) ?? 0;
      const maxChars = Math.max(0, READ_ALOUD_MAX_REPLY_CHARS - usedChars);
      if (maxChars === 0) return;
      await readAloudController.start(
        next.id,
        next.markdown,
        effectiveSettings,
        next.from > 0 ? next.from : undefined,
        next.from > 0,
        undefined,
        undefined,
        {
          until: next.until,
          ...(next.from > 0 ? { exactFrom: true } : {}),
          maxChars,
          onSpokenChars: (count) => {
            spokenCharsByMessage.set(next.id, (spokenCharsByMessage.get(next.id) ?? 0) + count);
          },
          ...(next.shown === undefined ? {} : { shown: next.shown }),
        },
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
      const m = await getMessages();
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
  spokenCharsByMessage = new Map();
  silence();
}

function selectActiveRegistration(): WatchRegistration | null {
  if (registrations.length === 0) return null;
  const foreground = appAtomRegistry.get(foregroundReadAloudWindowAtom);
  if (foreground !== null) {
    for (let index = registrations.length - 1; index >= 0; index--) {
      const candidate = registrations[index];
      if (candidate && candidate.ownerWindow === foreground) return candidate;
    }
  }
  for (let index = registrations.length - 1; index >= 0; index--) {
    const candidate = registrations[index];
    if (candidate && candidate.ownerWindow.document.hasFocus()) return candidate;
  }
  return registrations.at(-1) ?? null;
}

function attachWatchSubscription(current: Watch, threadRef: ScopedThreadRef) {
  current.unsubscribe = appAtomRegistry.subscribe(
    environmentThreadDetails.stateAtom(threadRef),
    (state) => {
      if (watch !== current) return;
      const step = current.tracker.observe(state);
      // The tracker has already dropped what the stop ends, and may have begun what answers it.
      if (step.stop) quiet();
      feed.push(step.speak);
    },
    { immediate: true },
  );
}

function reconcileActiveWatch() {
  const chosen = selectActiveRegistration();
  if (chosen === null) {
    if (watch !== null) release();
    return;
  }
  if (watch?.key === chosen.key && watch.ownerWindow === chosen.ownerWindow) {
    if (chosen.isServerThread && watch.unsubscribe === null) {
      attachWatchSubscription(watch, chosen.threadRef);
    }
    return;
  }
  release();
  const next: Watch = {
    key: chosen.key,
    environmentId: chosen.threadRef.environmentId,
    ownerWindow: chosen.ownerWindow,
    // With cleanup on, a message is read once whole, so the cleanup can see it entire.
    tracker: createReplyTracker({
      threadId: chosen.threadRef.threadId,
      startsEmpty: !chosen.isServerThread,
      wholeMessages: () => getClientSettings().readAloudCleanupEnabled,
      mutedRuns: mutedRunsFor(chosen.key),
    }),
    unsubscribe: null,
  };
  watch = next;
  if (chosen.isServerThread) attachWatchSubscription(next, chosen.threadRef);
}

/**
 * Speaks new replies in this thread while its window is in front, until the returned function
 * runs. Focusing another window switches playback to that window's thread, and closing a pop-out
 * restores the still-mounted window's watcher.
 */
export function watchReadAloudThread(
  threadRef: ScopedThreadRef,
  isServerThread: boolean,
  ownerWindow: Window = window,
) {
  const untrackWindow = trackReadAloudWindow(ownerWindow);
  const registration: WatchRegistration = {
    id: ++nextRegistrationId,
    threadRef,
    key: scopedThreadKey(threadRef),
    isServerThread,
    ownerWindow,
  };
  registrations.push(registration);
  reconcileActiveWatch();
  return () => {
    const index = registrations.findIndex((entry) => entry.id === registration.id);
    if (index !== -1) registrations.splice(index, 1);
    queueMicrotask(() => {
      untrackWindow();
      reconcileActiveWatch();
    });
  };
}

/** The user sent a message or interrupted the reply: stop talking about it, live or manual. */
export function silenceReadAloud() {
  silence();
  stopPlayer();
  refresh();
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
  appAtomRegistry.set(readAloudConfirmingAtom, false);
  void updateClientSettings({ readAloudEnabled: false });
}

/**
 * The person turned live voice on. True, at once when nothing needs checking, once read aloud has
 * a provider and, for a cloud one, its key; with no provider picked, this machine's ElevenLabs key
 * is used. Otherwise live voice goes off again and says why, and the answer is false: nothing that
 * would only follow live voice, such as hands-free listening, may start.
 */
export function startReadAloud(ownerWindow: Window = window): boolean | Promise<boolean> {
  const mine = ++attempt;
  claimReadAloudWindow(ownerWindow);
  appAtomRegistry.set(readAloudProblemAtom, null);
  const settings = getClientSettings().readAloud;
  void updateClientSettings({ readAloudEnabled: true });
  if (settings.provider === "system" || settings.provider === "local") {
    appAtomRegistry.set(readAloudConfirmingAtom, false);
    return true;
  }
  appAtomRegistry.set(readAloudConfirmingAtom, true);
  return confirm(mine, settings, ownerWindow);
}

const couldNotReadAloud = async () => (await getMessages())(msg("Could not read the reply aloud"));

async function confirm(mine: number, settings: ReadAloudSettings, ownerWindow: Window) {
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
  const stillForeground = () => {
    const foreground = appAtomRegistry.get(foregroundReadAloudWindowAtom);
    return foreground === null || foreground === ownerWindow;
  };
  try {
    const { provider } = settings;
    if (provider === "off") {
      const adopted = await adoptMachineVoice();
      if (!current()) return false;
      if (!adopted) {
        reportProblem(await chooseProvider());
        return false;
      }
      return stillForeground();
    }
    if (provider === "system" || provider === "local") return current() && stillForeground();
    const prepared =
      settings.environmentId === null ? null : readPreparedConnection(settings.environmentId);
    if (prepared === null) {
      if (!current()) return false;
      reportProblem(await couldNotReadAloud());
      return false;
    }
    try {
      const keys = await runEnvironmentSpeech(getCloudSpeechKeys(prepared));
      if (!current()) return false;
      if (keys[provider]) return stillForeground();
      reportProblem(await noKey(provider));
      return false;
    } catch {
      if (!current()) return false;
      reportProblem(await couldNotReadAloud());
      return false;
    }
  } finally {
    if (mine === attempt) appAtomRegistry.set(readAloudConfirmingAtom, false);
  }
}
