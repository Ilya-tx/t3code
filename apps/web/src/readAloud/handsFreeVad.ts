/**
 * Hands-free turn taking, pure: every event carries its own time. Half duplex: the microphone
 * stays closed while the agent works or a reply is prepared or spoken, then opens after an echo
 * cooldown, so laptop speakers never feed a reply back in as the next message.
 */

export type HandsFreePhase =
  | "off"
  | "listening"
  | "hearing"
  | "submitting"
  | "waiting-reply"
  | "speaking"
  | "cooldown"
  /** Waiting on the person: a typed draft, a question to answer, or voice setup keeps it shut. */
  | "held"
  /** Stopped retrying after repeated failures or silence; only the person resumes it. */
  | "paused";

/** Why the microphone may not open now, whatever the conversation wants. */
export type HandsFreeHold = "draft" | "question" | "setup";

export type HandsFreePauseReason = "errors" | "no-speech" | "blocked";

/** How a turn ended. `blocked` means the microphone itself is refused, so retrying cannot help. */
export type TurnResult = "sent" | "empty" | "error" | "blocked";

export interface HandsFreeOptions {
  /** Quiet after speech that ends the turn. */
  readonly silenceMs: number;
  /** Lowest level that counts as speech, whatever the room noise. */
  readonly speechThreshold: number;
  /** Speech must last this long before it counts, which rejects taps and clicks. */
  readonly onsetMs: number;
  /** Echo tail after the agent's turn before the microphone opens. */
  readonly cooldownMs: number;
  /** After a turn ends with nothing to say, wait this long for a reply that is still being queued. */
  readonly settleMs: number;
  /** Re-open a microphone that heard nothing for this long, so idle recordings stay short. */
  readonly idleRecycleMs: number;
  /** A turn that never goes quiet (a television, a fan) is sent after this long. */
  readonly maxTurnMs: number;
  /** After a send, how long to wait for the agent to start before listening again. */
  readonly sendGraceMs: number;
  /** Consecutive failed turns before hands-free waits for the person. */
  readonly maxErrors: number;
  /** Consecutive turns with nothing transcribed before hands-free waits for the person. */
  readonly maxEmpty: number;
}

export const DEFAULT_HANDS_FREE_OPTIONS: HandsFreeOptions = {
  silenceMs: 1_400,
  speechThreshold: 0.08,
  onsetMs: 220,
  cooldownMs: 450,
  settleMs: 350,
  idleRecycleMs: 60_000,
  maxTurnMs: 90_000,
  sendGraceMs: 8_000,
  maxErrors: 4,
  maxEmpty: 5,
};

const EMPTY_BACKOFF_MS = 300;
const EMPTY_BACKOFF_MAX_MS = 8_000;
const ERROR_BACKOFF_MS = 1_000;
const ERROR_BACKOFF_MAX_MS = 30_000;
const NOISE_FLOOR_START = 0.02;
const NOISE_FLOOR_TAU_MS = 1_500;
const NOISE_FLOOR_ONSET_RATIO = 2.5;
const NOISE_FLOOR_RELEASE_RATIO = 1.8;
const RELEASE_RATIO = 0.6;
// A click decays to well under half its peak within the onset window; a voice does not.
const SUSTAIN_RATIO = 0.5;

export interface HandsFreeGate {
  /** The agent is working on a turn in this thread. */
  readonly threadRunning: boolean;
  /** A reply is being prepared, synthesized, or played. */
  readonly replyActive: boolean;
}

export interface HandsFreeState {
  readonly phase: HandsFreePhase;
  readonly gate: HandsFreeGate;
  /** The person asked to talk now: the gate is ignored until their turn is sent. */
  readonly bargeIn: boolean;
  readonly noiseFloor: number;
  readonly level: number;
  readonly lastSampleAt: number | null;
  /** When the level first crossed the onset threshold, while it stays there. */
  readonly onsetAt: number | null;
  readonly onsetPeak: number;
  readonly silenceSince: number | null;
  /** When the microphone opened for this turn. */
  readonly listeningSince: number | null;
  /** When the agent and reply both went quiet while waiting. */
  readonly quietSince: number | null;
  readonly cooldownUntil: number | null;
  /** When the last turn was sent, until the agent is seen working on it. */
  readonly sentAt: number | null;
  readonly emptyStreak: number;
  readonly errorStreak: number;
  readonly hold: HandsFreeHold | null;
  readonly pauseReason: HandsFreePauseReason | null;
}

export type HandsFreeEvent =
  | {
      readonly type: "enable";
      readonly gate: HandsFreeGate;
      readonly hold: HandsFreeHold | null;
      readonly now: number;
    }
  | { readonly type: "hold"; readonly hold: HandsFreeHold | null; readonly now: number }
  /** The person asked to listen again after a pause. */
  | { readonly type: "resume"; readonly now: number }
  | { readonly type: "disable" }
  | { readonly type: "gate"; readonly gate: HandsFreeGate; readonly now: number }
  | { readonly type: "level"; readonly level: number; readonly now: number }
  | { readonly type: "tick"; readonly now: number }
  /** The recording stopped without a commit from here, e.g. its stop button or a length limit. */
  | { readonly type: "recording-stopped"; readonly now: number }
  | { readonly type: "turn-result"; readonly result: TurnResult; readonly now: number }
  | { readonly type: "interrupt"; readonly now: number };

/** What the caller must do after a transition. */
export type HandsFreeEffect =
  /** Stop the recording, transcribe it, and send it into the thread. */
  | "commit-turn"
  /** Discard the open recording and open a fresh one. */
  | "recycle-mic";

export interface HandsFreeStep {
  readonly state: HandsFreeState;
  readonly effects: ReadonlyArray<HandsFreeEffect>;
}

const IDLE_GATE: HandsFreeGate = { threadRunning: false, replyActive: false };

export const INITIAL_HANDS_FREE_STATE: HandsFreeState = {
  phase: "off",
  gate: IDLE_GATE,
  bargeIn: false,
  noiseFloor: NOISE_FLOOR_START,
  level: 0,
  lastSampleAt: null,
  onsetAt: null,
  onsetPeak: 0,
  silenceSince: null,
  listeningSince: null,
  quietSince: null,
  cooldownUntil: null,
  sentAt: null,
  emptyStreak: 0,
  errorStreak: 0,
  hold: null,
  pauseReason: null,
};

/** The microphone should be recording in this phase. */
export function handsFreeWantsMicrophone(phase: HandsFreePhase): boolean {
  return phase === "listening" || phase === "hearing";
}

const busy = (gate: HandsFreeGate) => gate.threadRunning || gate.replyActive;

const step = (state: HandsFreeState, ...effects: HandsFreeEffect[]): HandsFreeStep => ({
  state,
  effects,
});

function listen(state: HandsFreeState, now: number): HandsFreeState {
  return {
    ...state,
    phase: "listening",
    level: 0,
    lastSampleAt: null,
    onsetAt: null,
    onsetPeak: 0,
    silenceSince: null,
    listeningSince: now,
    quietSince: null,
    cooldownUntil: null,
  };
}

/** Opens the microphone for the person's turn, unless something holds it shut. */
function arm(state: HandsFreeState, now: number): HandsFreeState {
  const listening = listen({ ...state, pauseReason: null }, now);
  return state.hold === null ? listening : { ...listening, phase: "held", listeningSince: null };
}

/** The person's turn, or the agent's if it is busy and they did not ask to talk over it. */
function nextTurn(state: HandsFreeState, now: number): HandsFreeState {
  return busy(state.gate) && !state.bargeIn ? closeForAgent(state) : arm(state, now);
}

function cooldown(state: HandsFreeState, until: number): HandsFreeState {
  return {
    ...state,
    phase: "cooldown",
    onsetAt: null,
    silenceSince: null,
    listeningSince: null,
    quietSince: null,
    cooldownUntil: until,
  };
}

/** Where the agent's side of the conversation stands, for a gate that is busy. */
function agentPhase(gate: HandsFreeGate): HandsFreePhase {
  return gate.replyActive ? "speaking" : "waiting-reply";
}

function closeForAgent(state: HandsFreeState): HandsFreeState {
  return {
    ...state,
    phase: agentPhase(state.gate),
    onsetAt: null,
    silenceSince: null,
    listeningSince: null,
    quietSince: null,
    cooldownUntil: null,
  };
}

const backoff = (base: number, max: number, streak: number) =>
  Math.min(max, base * 2 ** Math.max(0, streak - 1));

function onLevel(
  state: HandsFreeState,
  level: number,
  now: number,
  options: HandsFreeOptions,
): HandsFreeStep {
  const dt = state.lastSampleAt === null ? 0 : Math.max(0, now - state.lastSampleAt);
  const sampled = { ...state, level, lastSampleAt: now };
  const onset = Math.max(options.speechThreshold, state.noiseFloor * NOISE_FLOOR_ONSET_RATIO);

  if (state.phase === "listening") {
    if (level < onset) {
      // Only room noise teaches the floor; speech would raise it and deafen the detector.
      const alpha = dt === 0 ? 0 : 1 - Math.exp(-dt / NOISE_FLOOR_TAU_MS);
      return step({
        ...sampled,
        noiseFloor: state.noiseFloor + alpha * (level - state.noiseFloor),
        onsetAt: null,
        onsetPeak: 0,
      });
    }
    const onsetAt = state.onsetAt ?? now;
    const onsetPeak = Math.max(state.onsetPeak, level);
    if (now - onsetAt >= options.onsetMs && level >= onsetPeak * SUSTAIN_RATIO) {
      return step({ ...sampled, phase: "hearing", onsetAt, onsetPeak, silenceSince: null });
    }
    return step({ ...sampled, onsetAt, onsetPeak });
  }

  if (state.phase === "hearing") {
    const release = Math.max(
      options.speechThreshold * RELEASE_RATIO,
      state.noiseFloor * NOISE_FLOOR_RELEASE_RATIO,
    );
    if (level >= release) return step({ ...sampled, silenceSince: null });
    return endOfSpeech({ ...sampled, silenceSince: state.silenceSince ?? now }, now, options);
  }

  return step(sampled);
}

function endOfSpeech(state: HandsFreeState, now: number, options: HandsFreeOptions) {
  if (
    state.phase === "hearing" &&
    state.silenceSince !== null &&
    now - state.silenceSince >= options.silenceMs
  ) {
    return step({ ...state, phase: "submitting", silenceSince: null }, "commit-turn");
  }
  return step(state);
}

function afterAgentQuiet(state: HandsFreeState, now: number, options: HandsFreeOptions) {
  // A reply that ends with nothing speakable may still have audio on its way: wait it out.
  if (state.phase === "waiting-reply") {
    if (state.sentAt !== null && now - state.sentAt < options.sendGraceMs) return step(state);
    const quietSince = state.quietSince ?? now;
    if (now - quietSince < options.settleMs) return step({ ...state, quietSince });
    return step(cooldown(state, quietSince + options.settleMs + options.cooldownMs));
  }
  if (state.phase === "speaking") return step(cooldown(state, now + options.cooldownMs));
  return step(state);
}

export function transitionHandsFree(
  state: HandsFreeState,
  event: HandsFreeEvent,
  options: HandsFreeOptions = DEFAULT_HANDS_FREE_OPTIONS,
): HandsFreeStep {
  if (event.type === "disable") return step({ ...INITIAL_HANDS_FREE_STATE });
  if (event.type === "enable") {
    if (state.phase !== "off") return step(state);
    const enabled = { ...INITIAL_HANDS_FREE_STATE, gate: event.gate, hold: event.hold };
    return step(nextTurn(enabled, event.now));
  }
  if (state.phase === "off") return step(state);

  switch (event.type) {
    case "interrupt": {
      const resumed = { ...state, bargeIn: true, emptyStreak: 0, errorStreak: 0 };
      return step(handsFreeWantsMicrophone(state.phase) ? resumed : arm(resumed, event.now));
    }

    case "resume": {
      if (state.phase !== "paused") return step(state);
      return step(nextTurn({ ...state, emptyStreak: 0, errorStreak: 0 }, event.now));
    }

    case "hold": {
      const next = { ...state, hold: event.hold };
      // The transcript itself fills the draft while a turn is being sent.
      if (state.phase === "submitting" || state.phase === "paused") return step(next);
      if (event.hold !== null && handsFreeWantsMicrophone(state.phase))
        return step(arm(next, event.now));
      if (event.hold === null && state.phase === "held") return step(nextTurn(next, event.now));
      return step(next);
    }

    case "gate": {
      // A new reply ends an interrupt in every phase, so resuming waits for it to finish.
      const newReply = event.gate.replyActive && !state.gate.replyActive;
      const next = {
        ...state,
        gate: event.gate,
        sentAt: busy(event.gate) ? null : state.sentAt,
        bargeIn: newReply ? false : state.bargeIn,
      };
      if (state.phase === "paused" || state.phase === "submitting") return step(next);
      // A new reply starting after an interrupt must not be heard as the person's next turn.
      if (state.bargeIn && newReply) return step(closeForAgent(next));
      if (handsFreeWantsMicrophone(state.phase)) {
        return step(busy(event.gate) && !state.bargeIn ? closeForAgent(next) : next);
      }
      if (state.phase === "held") return step(busy(event.gate) ? closeForAgent(next) : next);
      if (busy(event.gate)) {
        // Cooldown after a failed turn is not the agent's: a run starting now still closes it.
        return step(closeForAgent(next));
      }
      return afterAgentQuiet(next, event.now, options);
    }

    case "level":
      return handsFreeWantsMicrophone(state.phase)
        ? onLevel(state, event.level, event.now, options)
        : step(state);

    case "tick": {
      if (state.phase === "hearing") {
        if (state.onsetAt !== null && event.now - state.onsetAt >= options.maxTurnMs)
          return step({ ...state, phase: "submitting", silenceSince: null }, "commit-turn");
      }
      if (
        state.phase === "listening" &&
        state.listeningSince !== null &&
        event.now - state.listeningSince >= options.idleRecycleMs
      )
        return step(listen(state, event.now), "recycle-mic");
      // The meter only reports changes, so a steady level holds until the next one.
      if (handsFreeWantsMicrophone(state.phase) && state.lastSampleAt !== null)
        return onLevel(state, state.level, event.now, options);
      if (state.phase === "listening") return step(state);
      if (state.phase === "waiting-reply" || state.phase === "speaking") {
        return busy(state.gate) ? step(state) : afterAgentQuiet(state, event.now, options);
      }
      if (state.phase === "cooldown" && state.cooldownUntil !== null) {
        if (event.now < state.cooldownUntil) return step(state);
        return step(busy(state.gate) ? closeForAgent(state) : arm(state, event.now));
      }
      return step(state);
    }

    case "recording-stopped":
      // The person pressed the recording's own stop button: they want this sent.
      return handsFreeWantsMicrophone(state.phase)
        ? step({ ...state, phase: "submitting", silenceSince: null }, "commit-turn")
        : step(state);

    case "turn-result": {
      // A microphone that fails to open fails the turn before anything was said.
      const failedToListen =
        handsFreeWantsMicrophone(state.phase) &&
        event.result !== "sent" &&
        event.result !== "empty";
      if (state.phase !== "submitting" && !failedToListen) return step(state);
      if (event.result === "blocked")
        return step({ ...state, phase: "paused", pauseReason: "blocked" });
      if (event.result === "sent") {
        return step({
          ...closeForAgent({ ...state, bargeIn: false, emptyStreak: 0, errorStreak: 0 }),
          phase: state.gate.replyActive ? "speaking" : "waiting-reply",
          sentAt: state.gate.threadRunning ? null : event.now,
        });
      }
      if (event.result === "empty") {
        const emptyStreak = state.emptyStreak + 1;
        if (emptyStreak >= options.maxEmpty)
          return step({ ...state, phase: "paused", pauseReason: "no-speech", emptyStreak });
        return step(
          cooldown(
            { ...state, emptyStreak },
            event.now + backoff(EMPTY_BACKOFF_MS, EMPTY_BACKOFF_MAX_MS, emptyStreak),
          ),
        );
      }
      const errorStreak = state.errorStreak + 1;
      if (errorStreak >= options.maxErrors)
        return step({ ...state, phase: "paused", pauseReason: "errors", errorStreak });
      return step(
        cooldown(
          { ...state, errorStreak },
          event.now + backoff(ERROR_BACKOFF_MS, ERROR_BACKOFF_MAX_MS, errorStreak),
        ),
      );
    }
  }
}
