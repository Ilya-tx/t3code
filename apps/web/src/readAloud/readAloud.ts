import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  getReadAloudStatus,
  prepareReadAloud,
  synthesizeReadAloud,
} from "@t3tools/client-runtime/voice-input";
import { ReadAloudError, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { getMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings, updateClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readAloudController } from "../speech/readAloud";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import { readPrimaryEnvironmentId } from "../state/environments";
import { readPreparedConnection } from "../state/session";
import { environmentThreadDetails } from "../state/threads";
import { createAudioPlayer } from "./audioPlayer";
import { cleanUpReply } from "./cleanUpReply";
import { createReplyTracker } from "./replyTracker";
import { createSpeakableFeed } from "./speakableFeed";
import { createSpeechQueue } from "./speechQueue";

const isReadAloudError = Schema.is(ReadAloudError);

/** Why read aloud last failed to start; the toggle shows it. */
export const readAloudProblemAtom = Atom.make<"missing-key" | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("read-aloud-problem"),
);

/** True while a reply is audible; the toggle animates its icon. */
export const readAloudSpeakingAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("read-aloud-speaking"),
);

/**
 * True from the moment a reply has something to say until its last clip ends, including the gaps
 * while a message is cleaned up or the next sentence is synthesized. Hands-free keeps the
 * microphone closed while it holds.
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

let audible = false;
const isManualReadAloudActive = () => {
  const status = readAloudController.getSnapshot().status;
  return status === "loading" || status === "playing";
};
const refreshActive = () =>
  appAtomRegistry.set(
    readAloudActiveAtom,
    audible || feed.busy() || queue.busy() || isManualReadAloudActive(),
  );

function silenceLiveOnly() {
  watch?.tracker.silence();
  feed.stop();
  queue.stop();
  refreshActive();
}

interface Watch {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly tracker: ReturnType<typeof createReplyTracker>;
  holders: number;
  unsubscribe: (() => void) | null;
}

let watch: Watch | null = null;

/**
 * The key belongs to the machine running this app, so its own server speaks, also for threads on
 * other environments. A client without a local server asks the thread's environment.
 */
function voiceConnection(threadEnvironmentId: EnvironmentId) {
  const primary = readPrimaryEnvironmentId();
  const prepared =
    (primary === null ? null : readPreparedConnection(primary)) ??
    readPreparedConnection(threadEnvironmentId);
  if (prepared === null) throw new ReadAloudError({ reason: "unavailable" });
  return prepared;
}

const player = createAudioPlayer((speaking) => {
  appAtomRegistry.set(readAloudSpeakingAtom, speaking);
  // A clip that outlives a failed queue still plays out.
  audible = speaking;
  refreshActive();
});
const queue = createSpeechQueue({
  player,
  synthesize: async (text, signal) => {
    if (watch === null) throw new ReadAloudError({ reason: "unavailable" });
    return runEnvironmentSpeech(synthesizeReadAloud(voiceConnection(watch.environmentId), text), {
      signal,
    });
  },
  onError: (error) => {
    watch?.tracker.silence();
    feed.stop();
    reportProblem(error);
  },
  onBusyChange: refreshActive,
});
// One cleanup request per finished message, never per sentence; it falls back to the plain text.
const feed = createSpeakableFeed({
  prepare: (reply, signal) =>
    cleanUpReply(reply, (text) => {
      if (watch === null) throw new ReadAloudError({ reason: "unavailable" });
      return runEnvironmentSpeech(
        prepareReadAloud(
          voiceConnection(watch.environmentId),
          text,
          getClientSettings().readAloudCleanupPrompt,
        ),
        { signal },
      );
    }),
  speak: (sentences) => {
    if (sentences.length > 0) readAloudController.stop();
    queue.enqueue(sentences);
  },
  onBusyChange: refreshActive,
});

// One playback owner: manual read-aloud silences live speech and holds hands-free's microphone gate.
readAloudController.subscribe(() => {
  if (isManualReadAloudActive()) silenceLiveOnly();
  else refreshActive();
});

function reportProblem(error: unknown) {
  if (isReadAloudError(error) && error.reason === "missing-key") {
    appAtomRegistry.set(readAloudProblemAtom, "missing-key");
    appAtomRegistry.set(handsFreeArmedOwnerAtom, null);
    feed.stop();
    queue.stop();
    void updateClientSettings({ readAloudEnabled: false });
    void getMessages().then((m) =>
      toastManager.add({
        id: "read-aloud",
        type: "error",
        title: m(msg("No ElevenLabs key found")),
      }),
    );
    return;
  }
  void getMessages().then((m) => {
    const description = !isReadAloudError(error)
      ? m(msg("Check that the server is connected and up to date."))
      : error.reason === "rejected-key"
        ? m(msg("ElevenLabs refused the request. Check the key and its credits."))
        : error.reason === "rate-limit"
          ? m(msg("ElevenLabs is limiting requests. Try again shortly."))
          : m(msg("ElevenLabs could not make the audio."));
    toastManager.add({
      id: "read-aloud",
      type: "error",
      title: m(msg("Could not read the reply aloud")),
      description,
    });
  });
}

function release() {
  watch?.unsubscribe?.();
  watch = null;
  feed.stop();
  queue.stop();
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
        if (step.stop) {
          feed.stop();
          queue.stop();
        }
        if (step.speak.length > 0) readAloudController.stop();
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
  readAloudController.stop();
  if (watch !== null) {
    watch.tracker.silence();
    feed.stop();
    queue.stop();
  }
  refreshActive();
  // Some browsers only allow sound after a gesture, such as this one.
  player.unlock();
}

/** The user turned read aloud on: allow sound, then confirm there is a key to speak with. */
export async function startReadAloud(threadEnvironmentId: EnvironmentId) {
  player.unlock();
  appAtomRegistry.set(readAloudProblemAtom, null);
  void updateClientSettings({ readAloudEnabled: true });
  try {
    const status = await runEnvironmentSpeech(
      getReadAloudStatus(voiceConnection(threadEnvironmentId)),
    );
    if (!status.available) reportProblem(new ReadAloudError({ reason: "missing-key" }));
  } catch (error) {
    reportProblem(error);
  }
}
