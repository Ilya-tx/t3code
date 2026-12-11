import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { getCloudSpeechKeys, prepareReadAloud } from "@t3tools/client-runtime/voice-input";
import {
  CLOUD_SPEECH_PROVIDER_NAMES,
  type EnvironmentId,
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
 * Live voice only decides what to say and when, and cleans a reply up first when asked to.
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

/** One utterance as the player knows it. */
interface Reading {
  /** The message's own id when read as written, so its button and highlight follow along. */
  readonly id: string;
  readonly text: string;
}

let watch: Watch | null = null;
// Utterances wait here for the player; each is read to its end before the next starts.
let waiting: Reading[] = [];
let reading: Reading | null = null;
// Moves on whenever live voice is silenced, so a reading that ends afterwards hands nothing on.
let turn = 0;
let loose = 0;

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
    waiting.push({ id: readingId(watch.key, utterance), text: utterance.text });
    void play();
  },
  onBusyChange: refresh,
});

function readingId(threadKey: string, utterance: Utterance) {
  if (utterance.messageId === null) return `${threadKey}:live-voice:${++loose}`;
  // As written, it is the message the timeline shows, so it reads like the message's own button.
  return utterance.asWritten
    ? `${threadKey}:${utterance.messageId}`
    : `${threadKey}:${utterance.messageId}:live-voice`;
}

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
    if (current !== turn) return;
    await readAloudController.start(next.id, next.text, getClientSettings().readAloud);
    if (current !== turn) return;
    const after = readAloudController.getSnapshot();
    if (after.id === next.id && after.status === "error") {
      silence();
      toastManager.add({
        id: "read-aloud",
        type: "error",
        title: m(msg("Could not read the reply aloud")),
        ...(after.error ? { description: after.error } : {}),
      });
    }
  } finally {
    reading = null;
    void play();
  }
}

/** Forgets what live voice still had to say, and stops the player if it is saying it. */
function silence() {
  turn++;
  watch?.tracker.silence();
  feed.stop();
  waiting = [];
  if (reading !== null && readAloudController.getSnapshot().id === reading.id)
    readAloudController.stop();
  refresh();
}

readAloudController.subscribe(refresh);

function release() {
  watch?.unsubscribe?.();
  watch = null;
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
      // The player reads whole messages, so a cleanup can see each one entire.
      tracker: createReplyTracker({
        threadId: threadRef.threadId,
        startsEmpty: !isServerThread,
        wholeMessages: () => true,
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
        if (step.stop) silence();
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

function reportProblem(problem: string) {
  appAtomRegistry.set(readAloudProblemAtom, problem);
  appAtomRegistry.set(handsFreeArmedOwnerAtom, null);
  silence();
  void updateClientSettings({ readAloudEnabled: false });
  toastManager.add({ id: "read-aloud", type: "error", title: problem });
}

/** The user turned live voice on: confirm read aloud has a provider, and a key if it needs one. */
export async function startReadAloud() {
  appAtomRegistry.set(readAloudProblemAtom, null);
  const settings = getClientSettings().readAloud;
  if (settings.provider === "off")
    return reportProblem(m(msg("Choose a speech provider in Settings → Voice.")));
  void updateClientSettings({ readAloudEnabled: true });
  if (settings.provider === "system" || settings.provider === "local") return;
  const prepared =
    settings.environmentId === null ? null : readPreparedConnection(settings.environmentId);
  // Without a connection there is nothing to ask; the player says what is wrong when it reads.
  if (prepared === null) return;
  const company = CLOUD_SPEECH_PROVIDER_NAMES[settings.provider];
  try {
    const keys = await runEnvironmentSpeech(getCloudSpeechKeys(prepared));
    if (!keys[settings.provider]) reportProblem(m(msg`No ${{ company }} API key found`));
  } catch {
    // The player reports a failure to reach the environment when it reads.
  }
}
