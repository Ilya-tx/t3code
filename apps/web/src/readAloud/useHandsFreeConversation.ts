import { useAtomValue } from "@effect/atom-react";
import {
  voiceInputBlocksSubmission,
  type VoiceInputPhase,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { useEffect, useLayoutEffect, useState } from "react";

import { getClientSettings, updateClientSettings } from "../hooks/useSettings";
import { isElementOfAnyWindow } from "../lib/ownerWindow";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  DEFAULT_HANDS_FREE_OPTIONS,
  handsFreeWantsMicrophone,
  INITIAL_HANDS_FREE_STATE,
  transitionHandsFree,
  type HandsFreeEvent,
  type HandsFreeHold,
  type HandsFreePauseReason,
  type HandsFreePhase,
} from "./handsFreeVad";
import {
  claimReadAloudWindow,
  foregroundReadAloudWindowAtom,
  handsFreeArmedOwnerAtom,
  readAloudActiveAtom,
  readAloudConfirmingAtom,
  silenceReadAloud,
  trackReadAloudWindow,
} from "./readAloud";

// Timers in the machine (silence, cooldown, backoff) advance on this beat; nothing repaints on it.
const TICK_MS = 100;
// A start that leaves the recording idle this long was refused without a trace.
const START_GRACE_MS = 1_000;

/** The composer's dictation, as hands-free drives it. */
export interface HandsFreeSpeech {
  /** Recording can start here now: a destination is chosen and no setup is in the way. */
  readonly ready: boolean;
  readonly state: VoiceInputState;
  readonly level: number;
  readonly start: () => Promise<void>;
  /** Discards the recording if `ownerKey` still holds it, transcribing nothing. */
  readonly cancelOwner: (ownerKey: string) => void;
}

interface HandsFreeInput {
  readonly liveVoiceOn: boolean;
  /** Hands-free is on and this composer is the one in front that can send. */
  readonly allowed: boolean;
  /** Who owns the recording: the thread's draft, or the answer to its open question. */
  readonly ownerKey: string;
  /** The thread's draft, which a press arms; it outlives a question opening and closing. */
  readonly armKey: string;
  /** `armKey` is an unsent draft, which becomes a server thread when its first turn is sent. */
  readonly armIsDraft: boolean;
  readonly threadRunning: boolean;
  /** A send from this composer is in flight: the agent's turn has begun, though nothing runs yet. */
  readonly sendBusy: boolean;
  /** The editor shows typed text: a spoken turn must never be merged into it and sent. */
  readonly draftHasText: boolean;
  /** The draft holds attachments (even without a text marker): never auto-submit them. */
  readonly draftHasAttachments?: boolean;
  /** Live check right before automatic dispatch in case an attachment landed mid-turn. */
  readonly hasDraftAttachments?: () => boolean;
  /** The agent asked a question; the editor answers it, so hands-free waits. */
  readonly questionPending: boolean;
  readonly silenceMs: number;
  readonly speech: HandsFreeSpeech;
  /** The window showing this composer (main window or a thread pop-out). */
  readonly ownerWindow?: Window | undefined;
  /** Ends the recording and sends its transcript once it lands in the draft. */
  readonly submitTurn: () => void;
}

export interface HandsFreeView {
  readonly phase: HandsFreePhase;
  readonly hold: HandsFreeHold | null;
  readonly pauseReason: HandsFreePauseReason | null;
  /** A spoken send has not settled yet; nobody can talk over it. */
  readonly sendPending: boolean;
}

const OFF_VIEW: HandsFreeView = { phase: "off", hold: null, pauseReason: null, sendPending: false };

const holdFor = ({
  speech,
  questionPending,
  draftHasText,
  draftHasAttachments,
}: Pick<
  HandsFreeInput,
  "speech" | "questionPending" | "draftHasText" | "draftHasAttachments"
>): HandsFreeHold | null =>
  !speech.ready
    ? "setup"
    : questionPending
      ? "question"
      : draftHasText || draftHasAttachments
        ? "draft"
        : null;

const setArmedOwner = (ownerKey: string | null) =>
  appAtomRegistry.set(handsFreeArmedOwnerAtom, ownerKey);

/** Runs the turn-taking machine against the composer's microphone, outside React's render. */
function createHandsFreeDriver(initial: HandsFreeInput, onView: (view: HandsFreeView) => void) {
  // The committed props; timers and microphone callbacks run between renders.
  let input = initial;
  let mounted = true;
  const read = () => input;
  let state = INITIAL_HANDS_FREE_STATE;
  // The send that followed this turn's transcript, reported by the composer.
  let sent = false;
  // A recording this driver cancelled, so it is not read as the person's Escape.
  let ownCancel = false;
  // The recording is one this driver opened; the person's own dictation is never sent or cut off.
  let own = false;
  let starting = false;
  let startSettledAt: number | null = null;
  let speechPhase: VoiceInputPhase = "idle";

  const holdNow = () => holdFor(read());
  // The draft whose spoken send started its turn; only its promotion to a thread carries the arm.
  let promotingDraft: string | null = null;
  // The spoken send's own promise is unsettled, e.g. through a workspace checkout.
  let spokenSendPending = false;
  let spokenSendToken = 0;

  const cancelMicrophone = (ownerKey = read().ownerKey) => {
    if (!own) return;
    const { speech } = read();
    if (voiceInputBlocksSubmission(speech.state)) ownCancel = true;
    speech.cancelOwner(ownerKey);
  };

  const openMicrophone = () => {
    const { speech } = read();
    // A start that returned with nothing recording waits for its verdict on the tick.
    if (holdNow() !== null || starting || startSettledAt !== null) return;
    if (speech.state.phase !== "idle" && speech.state.phase !== "error") return;
    starting = true;
    own = true;
    void speech.start().finally(() => {
      starting = false;
      if (speechPhase === "idle") startSettledAt = performance.now();
    });
  };

  const syncMicrophone = () => {
    if (state.phase === "off" || state.phase === "submitting") return;
    if (handsFreeWantsMicrophone(state.phase)) openMicrophone();
    else if (speechPhase === "recording" || speechPhase === "preparing") cancelMicrophone();
  };

  function dispatch(event: HandsFreeEvent) {
    const before = state;
    const step = transitionHandsFree(state, event, {
      ...DEFAULT_HANDS_FREE_OPTIONS,
      silenceMs: read().silenceMs,
    });
    state = step.state;
    // The conversation moved on to listening without the draft becoming a thread: no promotion.
    if (
      state.phase !== "submitting" &&
      state.phase !== "waiting-reply" &&
      state.phase !== "speaking"
    )
      promotingDraft = null;
    publish();
    for (const effect of step.effects) {
      if (effect === "recycle-mic") {
        cancelMicrophone();
        continue;
      }
      // commit-turn: a turn with no recording of ours behind it has nothing to send.
      if (!own || !voiceInputBlocksSubmission(read().speech.state)) {
        queueMicrotask(() =>
          dispatch({ type: "turn-result", result: "empty", now: performance.now() }),
        );
        continue;
      }
      if (read().hasDraftAttachments?.()) {
        cancelMicrophone();
        dispatch({ type: "hold", hold: "draft", now: performance.now() });
        continue;
      }
      sent = false;
      promotingDraft = null;
      read().submitTurn();
    }
    if (state.phase !== before.phase) syncMicrophone();
  }

  const gateNow = () => ({
    threadRunning: read().threadRunning || read().sendBusy || spokenSendPending,
    replyActive: appAtomRegistry.get(readAloudActiveAtom),
  });
  let published = OFF_VIEW;
  function publish() {
    const view = {
      phase: state.phase,
      hold: state.hold,
      pauseReason: state.pauseReason,
      sendPending: spokenSendPending,
    };
    if (
      view.phase === published.phase &&
      view.hold === published.hold &&
      view.pauseReason === published.pauseReason &&
      view.sendPending === published.sendPending
    )
      return;
    published = view;
    onView(view);
  }
  const syncGate = () => dispatch({ type: "gate", gate: gateNow(), now: performance.now() });
  const forgetSpokenSend = () => {
    spokenSendToken += 1;
    spokenSendPending = false;
    promotingDraft = null;
    publish();
  };

  const stop = () => {
    silenceReadAloud();
    dispatch({ type: "disable" });
    startSettledAt = null;
    forgetSpokenSend();
    cancelMicrophone();
    setArmedOwner(null);
    void updateClientSettings({ readAloudEnabled: false });
  };

  /** How one of this driver's recordings moved on: a turn ended, failed, or was cancelled. */
  const followOwnRecording = (previous: VoiceInputPhase, next: VoiceInputPhase) => {
    const now = performance.now();
    if (next === "error") {
      promotingDraft = null;
      const code = read().speech.state.errorCode;
      // The error would stay on the composer until the next start; hands-free clears it.
      cancelMicrophone();
      dispatch({
        type: "turn-result",
        result:
          code === "no-speech" ? "empty" : code === "microphone-blocked" ? "blocked" : "error",
        now,
      });
      return;
    }
    if (state.phase === "submitting") {
      if (next !== "idle") return;
      if (!sent) promotingDraft = null;
      dispatch({ type: "turn-result", result: sent ? "sent" : "empty", now });
      return;
    }
    if (!handsFreeWantsMicrophone(state.phase)) return;
    if (previous === "recording" && (next === "transcribing" || next === "post-processing")) {
      dispatch({ type: "recording-stopped", now });
      return;
    }
    if (next === "idle" && previous === "preparing" && !ownCancel) {
      // The microphone never opened, e.g. a setup step took over: retry with backoff, not forever.
      dispatch({ type: "turn-result", result: "error", now });
      return;
    }
    if (next === "idle" && previous === "recording" && !ownCancel) {
      // The person cancelled the recording (Escape or its own button): live voice ends.
      stop();
    }
  };

  const onSpeechPhase = (next: VoiceInputPhase) => {
    const previous = speechPhase;
    speechPhase = next;
    if (next === previous) return;
    if (next !== "idle") startSettledAt = null;
    if (state.phase !== "off" && own) followOwnRecording(previous, next);
    if (next === "idle" || next === "error") {
      own = false;
      ownCancel = false;
    }
    syncMicrophone();
  };

  return {
    update: (next: HandsFreeInput) => {
      const previousKey = input.armKey;
      input = next;
      if (next.armKey === previousKey) return;
      const promoted = promotingDraft === previousKey;
      promotingDraft = null;
      // A send still pending belongs to the thread left behind, unless it created this one.
      if (!promoted) forgetSpokenSend();
      if (appAtomRegistry.get(handsFreeArmedOwnerAtom) !== previousKey) return;
      // Only the draft that just sent a spoken turn keeps listening as its new thread.
      setArmedOwner(promoted ? next.armKey : null);
    },
    /** The composer is gone: a remount must be pressed again before it listens. */
    unmount: () => {
      mounted = false;
      if (appAtomRegistry.get(handsFreeArmedOwnerAtom) === read().armKey) setArmedOwner(null);
    },
    dispatch,
    /** The agent's run or the reply changed; a spoken send still settling keeps it busy too. */
    gate: (threadRunning: boolean, replyActive: boolean) =>
      dispatch({
        type: "gate",
        gate: { threadRunning: threadRunning || spokenSendPending, replyActive },
        now: performance.now(),
      }),
    stop,
    onSpeechPhase,
    syncMicrophone,
    get phase() {
      return state.phase;
    },
    hold: (hold: HandsFreeHold | null) => {
      dispatch({ type: "hold", hold, now: performance.now() });
    },
    level: (level: number) => {
      if (own) dispatch({ type: "level", level, now: performance.now() });
    },
    tick: () => {
      const now = performance.now();
      dispatch({ type: "tick", now });
      if (startSettledAt !== null && now - startSettledAt >= START_GRACE_MS) {
        startSettledAt = null;
        own = false;
        dispatch({ type: "turn-result", result: "error", now });
      }
      // A start can be refused without a trace, e.g. while the last thread's recording winds down.
      syncMicrophone();
    },
    enable: () => {
      dispatch({ type: "enable", gate: gateNow(), hold: holdNow(), now: performance.now() });
      syncMicrophone();
    },
    release: (ownerKey: string) => {
      dispatch({ type: "disable" });
      startSettledAt = null;
      // A spoken send still settling keeps the next thread's microphone shut until it does.
      promotingDraft = null;
      cancelMicrophone(ownerKey);
    },
    /** The composer dispatched a send; `started` settles true once its turn has started. */
    noteSent: (started?: Promise<boolean | void> | void) => {
      // A send outside a spoken turn is the person's own, which a later promotion must not follow.
      if (state.phase !== "submitting") {
        promotingDraft = null;
        return;
      }
      sent = true;
      const draft = read().armIsDraft ? read().armKey : null;
      promotingDraft = draft;
      const token = ++spokenSendToken;
      spokenSendPending = true;
      syncGate();
      const settle = (turnStarted: boolean) => {
        if (token !== spokenSendToken) return;
        spokenSendPending = false;
        // A send that returned early or failed created no thread, whatever is sent next.
        if (!turnStarted && promotingDraft === draft) promotingDraft = null;
        syncGate();
      };
      Promise.resolve(started).then(
        (value) => settle(value === true),
        () => settle(false),
      );
    },
    /** The person cancelled dictation, e.g. Escape while a turn transcribes: live voice ends. */
    cancelledByPerson: () => {
      if (state.phase !== "off") stop();
    },
    interrupt: () => {
      if (appAtomRegistry.get(readAloudConfirmingAtom)) return;
      // Talking over a send still on its way would reopen the microphone and lose its thread.
      if (spokenSendPending || read().sendBusy) return;
      claimReadAloudWindow(read().ownerWindow ?? window);
      setArmedOwner(read().armKey);
      silenceReadAloud();
      dispatch({ type: "interrupt", now: performance.now() });
      if (handsFreeWantsMicrophone(state.phase)) openMicrophone();
    },
    resume: () => {
      if (appAtomRegistry.get(readAloudConfirmingAtom)) return;
      claimReadAloudWindow(read().ownerWindow ?? window);
      setArmedOwner(read().armKey);
      dispatch({ type: "resume", now: performance.now() });
      if (handsFreeWantsMicrophone(state.phase)) openMicrophone();
    },
    beginFor: (expectedArmKey: string, expectedWindow: Window) => {
      if (!mounted || appAtomRegistry.get(readAloudConfirmingAtom)) return;
      // The press that turns live voice on gets here before React commits the new setting.
      if (!getClientSettings().readAloudEnabled || !read().allowed) return;
      if (read().armKey !== expectedArmKey) return;
      if ((read().ownerWindow ?? window) !== expectedWindow) return;
      claimReadAloudWindow(expectedWindow);
      setArmedOwner(expectedArmKey);
      dispatch({ type: "enable", gate: gateNow(), hold: holdNow(), now: performance.now() });
      // Some browsers only allow recording from a press, so it opens here, not on the next tick.
      if (handsFreeWantsMicrophone(state.phase)) openMicrophone();
    },
  };
}

/**
 * Hands-free live voice for one composer: listens, sends what the person said when they stop
 * talking, keeps the microphone shut while the agent works and its reply is read aloud, and
 * listens again after an echo cooldown. It only listens after a press in this composer.
 */
export function useHandsFreeConversation(input: HandsFreeInput) {
  const replyActive = useAtomValue(readAloudActiveAtom);
  const armedOwner = useAtomValue(handsFreeArmedOwnerAtom);
  const foregroundWindow = useAtomValue(foregroundReadAloudWindowAtom);
  const confirming = useAtomValue(readAloudConfirmingAtom);
  const ownerWindow = input.ownerWindow ?? window;
  const isForegroundWindow = foregroundWindow === null || foregroundWindow === ownerWindow;
  const [view, setView] = useState<HandsFreeView>(OFF_VIEW);
  const [driver] = useState(() => createHandsFreeDriver(input, setView));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timers and microphone callbacks read the committed props
  useLayoutEffect(() => driver.update(input));

  const { liveVoiceOn, allowed, ownerKey } = input;
  const threadRunning = input.threadRunning || input.sendBusy;
  const enabled =
    liveVoiceOn && !confirming && allowed && isForegroundWindow && armedOwner === input.armKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks which window is in front so unfocused windows stand down
  useEffect(
    () => (liveVoiceOn && allowed ? trackReadAloudWindow(ownerWindow) : undefined),
    [liveVoiceOn, allowed, ownerWindow],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the listening arm, an app-wide registry entry, only while this composer is mounted
  useEffect(() => driver.unmount, [driver]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- turning live voice off anywhere (settings, a missing key) also forgets which composer may listen
  useEffect(() => {
    if (!liveVoiceOn) setArmedOwner(null);
  }, [liveVoiceOn]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the conversation for this thread's draft and releases its microphone when it ends or the thread changes
  useEffect(() => {
    if (!enabled) {
      // A press may have started it before the setting saved, and the setting never came.
      if (driver.phase !== "off") driver.release(ownerKey);
      return;
    }
    driver.enable();
    const timer = window.setInterval(driver.tick, TICK_MS);
    return () => {
      window.clearInterval(timer);
      driver.release(ownerKey);
    };
  }, [enabled, ownerKey, driver]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the agent's run and the reply's playback into the turn-taking machine
  useEffect(() => driver.gate(threadRunning, replyActive), [threadRunning, replyActive, driver]);

  const { level, ready } = input.speech;
  const hold = holdFor(input);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a typed draft or missing voice setup keeps the microphone shut until it clears
  useEffect(() => driver.hold(hold), [hold, driver]);

  const speechPhase = input.speech.state.phase;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the microphone meter into speech detection
  useEffect(() => {
    if (speechPhase === "recording") driver.level(level);
  }, [level, speechPhase, driver]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the composer's recording to read how each turn ended
  useEffect(() => driver.onSpeechPhase(speechPhase), [speechPhase, driver]);

  const on = view.phase !== "off";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape anywhere outside a menu or dialog ends live voice in this window
  useEffect(() => {
    if (!on) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (
        isElementOfAnyWindow(event.target) &&
        event.target.closest("[role=dialog],[role=menu],[role=listbox],[data-keybinding-capture]")
      )
        return;
      driver.stop();
    };
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => ownerWindow.removeEventListener("keydown", onKeyDown);
  }, [on, driver, ownerWindow]);

  return {
    phase: view.phase,
    /** A send is on its way; `interrupt` waits for it. */
    sendPending: view.sendPending || input.sendBusy,
    hold: view.hold,
    pauseReason: view.pauseReason,
    /** Live voice is on here but waits for a press before it listens. */
    awaitingStart: !on && liveVoiceOn && !confirming && allowed && isForegroundWindow,
    /** The microphone can be used; without it live voice only reads replies aloud. */
    microphoneReady: ready,
    /** The composer dispatched a send. */
    noteSent: driver.noteSent,
    /** Call before cancelling dictation for the person, so live voice ends instead of re-arming. */
    cancelledByPerson: driver.cancelledByPerson,
    /** Stop the reply and listen now, even while the agent works. Call from a press. */
    interrupt: driver.interrupt,
    /** Listen again after a pause. Call from a press. */
    resume: driver.resume,
    /** Start listening in this composer. Call from a press, which some browsers need to record. */
    begin: () => driver.beginFor(input.armKey, ownerWindow),
    /** Turns live voice off: stops the reply and the microphone. */
    stop: driver.stop,
  };
}
