import { useAtomValue } from "@effect/atom-react";
import {
  voiceInputBlocksSubmission,
  type VoiceInputPhase,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { useEffect, useLayoutEffect, useState } from "react";

import { updateClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  DEFAULT_HANDS_FREE_OPTIONS,
  handsFreeWantsMicrophone,
  INITIAL_HANDS_FREE_STATE,
  transitionHandsFree,
  type HandsFreeEvent,
  type HandsFreePhase,
} from "./handsFreeVad";
import { readAloudActiveAtom, silenceReadAloud } from "./readAloud";

// Timers in the machine (silence, cooldown, backoff) advance on this beat; nothing repaints on it.
const TICK_MS = 100;

/** The composer's dictation, as hands-free drives it. */
export interface HandsFreeSpeech {
  /** A transcription destination is chosen and the microphone can record here. */
  readonly ready: boolean;
  readonly state: VoiceInputState;
  readonly level: number;
  readonly start: () => Promise<void>;
  /** Discards the recording if `ownerKey` still holds it, transcribing nothing. */
  readonly cancelOwner: (ownerKey: string) => void;
}

interface HandsFreeInput {
  /** Live voice and hands-free are on and this composer can send. */
  readonly enabled: boolean;
  readonly ownerKey: string;
  readonly threadRunning: boolean;
  readonly silenceMs: number;
  readonly speech: HandsFreeSpeech;
  /** Ends the recording and sends its transcript once it lands in the draft. */
  readonly submitTurn: () => void;
}

/** Runs the turn-taking machine against the composer's microphone, outside React's render. */
function createHandsFreeDriver(initial: HandsFreeInput, onPhase: (phase: HandsFreePhase) => void) {
  // The committed props; timers and microphone callbacks run between renders.
  let input = initial;
  const read = () => input;
  let state = INITIAL_HANDS_FREE_STATE;
  // The send that followed this turn's transcript, reported by the composer.
  let sent = false;
  // A recording this driver cancelled, so it is not read as the person's Escape.
  let ownCancel = false;
  let starting = false;
  let speechPhase: VoiceInputPhase = "idle";

  const cancelMicrophone = (ownerKey = read().ownerKey) => {
    const { speech } = read();
    if (voiceInputBlocksSubmission(speech.state)) ownCancel = true;
    speech.cancelOwner(ownerKey);
  };

  /** `pressed`: from the person's press, before the setting that enables this has saved. */
  const openMicrophone = (pressed = false) => {
    const { speech, enabled } = read();
    if ((!enabled && !pressed) || !speech.ready || starting) return;
    if (speech.state.phase !== "idle" && speech.state.phase !== "error") return;
    starting = true;
    void speech.start().finally(() => {
      starting = false;
    });
  };

  const syncMicrophone = () => {
    if (state.phase === "off" || state.phase === "submitting") return;
    if (handsFreeWantsMicrophone(state.phase)) openMicrophone();
    else if (speechPhase === "recording" || speechPhase === "preparing") cancelMicrophone();
  };

  function dispatch(event: HandsFreeEvent) {
    const before = state.phase;
    const step = transitionHandsFree(state, event, {
      ...DEFAULT_HANDS_FREE_OPTIONS,
      silenceMs: read().silenceMs,
    });
    state = step.state;
    if (state.phase !== before) onPhase(state.phase);
    for (const effect of step.effects) {
      if (effect === "recycle-mic") {
        cancelMicrophone();
        continue;
      }
      // commit-turn: a turn with no recording behind it has nothing to send.
      if (!voiceInputBlocksSubmission(read().speech.state)) {
        queueMicrotask(() =>
          dispatch({ type: "turn-result", result: "empty", now: performance.now() }),
        );
        continue;
      }
      sent = false;
      read().submitTurn();
    }
    if (state.phase !== before) syncMicrophone();
  }

  const gateNow = () => ({
    threadRunning: read().threadRunning,
    replyActive: appAtomRegistry.get(readAloudActiveAtom),
  });

  const stop = () => {
    silenceReadAloud();
    dispatch({ type: "disable" });
    cancelMicrophone();
    void updateClientSettings({ readAloudEnabled: false });
  };

  /** Reads how the composer's recording moved on, then opens or closes the microphone. */
  const onSpeechPhase = (next: VoiceInputPhase) => {
    const previous = speechPhase;
    speechPhase = next;
    if (state.phase === "off" || next === previous) return;
    const now = performance.now();
    if (next === "error") {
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
      if (next === "idle") dispatch({ type: "turn-result", result: sent ? "sent" : "empty", now });
      return;
    }
    if (handsFreeWantsMicrophone(state.phase) && previous === "recording") {
      if (next === "transcribing" || next === "post-processing") {
        dispatch({ type: "recording-stopped", now });
        return;
      }
      if (next === "idle" && !ownCancel) {
        // The person cancelled the recording (Escape or its own button): live voice ends.
        stop();
        return;
      }
    }
    if (!voiceInputBlocksSubmission(read().speech.state)) ownCancel = false;
    syncMicrophone();
  };

  return {
    update: (next: HandsFreeInput) => {
      input = next;
    },
    dispatch,
    stop,
    onSpeechPhase,
    syncMicrophone,
    get phase() {
      return state.phase;
    },
    tick: () => {
      dispatch({ type: "tick", now: performance.now() });
      // A start can be refused without a trace, e.g. while the last thread's recording winds down.
      syncMicrophone();
    },
    enable: () => {
      dispatch({ type: "enable", gate: gateNow(), now: performance.now() });
      syncMicrophone();
    },
    release: (ownerKey: string) => {
      dispatch({ type: "disable" });
      cancelMicrophone(ownerKey);
    },
    noteSent: () => {
      sent = true;
    },
    interrupt: () => {
      silenceReadAloud();
      dispatch({ type: "interrupt", now: performance.now() });
      openMicrophone(true);
    },
    begin: () => {
      dispatch({ type: "enable", gate: gateNow(), now: performance.now() });
      if (handsFreeWantsMicrophone(state.phase)) openMicrophone(true);
    },
  };
}

/**
 * Hands-free live voice for one composer: listens, sends what the person said when they stop
 * talking, keeps the microphone shut while the agent works and its reply is read aloud, and
 * listens again after an echo cooldown.
 */
export function useHandsFreeConversation(input: HandsFreeInput) {
  const replyActive = useAtomValue(readAloudActiveAtom);
  const [phase, setPhase] = useState<HandsFreePhase>("off");
  const [driver] = useState(() => createHandsFreeDriver(input, setPhase));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timers and microphone callbacks read the committed props
  useLayoutEffect(() => driver.update(input));

  const { enabled, ownerKey, threadRunning } = input;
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
  useEffect(() => {
    driver.dispatch({ type: "gate", gate: { threadRunning, replyActive }, now: performance.now() });
  }, [threadRunning, replyActive, driver]);

  const { level, ready } = input.speech;
  const speechPhase = input.speech.state.phase;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the microphone meter into speech detection
  useEffect(() => {
    if (speechPhase === "recording")
      driver.dispatch({ type: "level", level, now: performance.now() });
  }, [level, speechPhase, driver]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the composer's recording to read how each turn ended
  useEffect(() => driver.onSpeechPhase(speechPhase), [speechPhase, driver]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the microphone once a transcription destination is chosen
  useEffect(() => {
    if (ready) driver.syncMicrophone();
  }, [ready, driver]);

  const on = phase !== "off";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape anywhere outside a menu or dialog ends live voice
  useEffect(() => {
    if (!on) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (
        event.target instanceof Element &&
        event.target.closest("[role=dialog],[role=menu],[role=listbox],[data-keybinding-capture]")
      )
        return;
      driver.stop();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [on, driver]);

  return {
    phase,
    /** The microphone can be used; without it live voice only reads replies aloud. */
    microphoneReady: ready,
    /** The composer dispatched a send. */
    noteSent: driver.noteSent,
    /** Stop the reply and listen now, even while the agent works. Call from a press. */
    interrupt: driver.interrupt,
    /** Live voice was just turned on by a press, which some browsers need before recording. */
    begin: driver.begin,
    /** Turns live voice off: stops the reply and the microphone. */
    stop: driver.stop,
  };
}
