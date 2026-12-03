import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_HANDS_FREE_OPTIONS,
  INITIAL_HANDS_FREE_STATE,
  transitionHandsFree,
  type HandsFreeEffect,
  type HandsFreeEvent,
  type HandsFreeGate,
  type HandsFreeHold,
  type HandsFreeOptions,
  type HandsFreeState,
  type TurnResult,
} from "./handsFreeVad";

const IDLE: HandsFreeGate = { threadRunning: false, replyActive: false };
const RUNNING: HandsFreeGate = { threadRunning: true, replyActive: false };
const SPEAKING: HandsFreeGate = { threadRunning: false, replyActive: true };

/** Drives the machine and keeps every effect it asks for. */
function conversation(
  gate: HandsFreeGate = IDLE,
  hold: HandsFreeHold | null = null,
  options: HandsFreeOptions = DEFAULT_HANDS_FREE_OPTIONS,
) {
  let state: HandsFreeState = INITIAL_HANDS_FREE_STATE;
  let now = 0;
  const effects: HandsFreeEffect[] = [];
  const send = (event: HandsFreeEvent) => {
    const step = transitionHandsFree(state, event, options);
    state = step.state;
    effects.push(...step.effects);
  };
  send({ type: "enable", gate, hold, now });
  return {
    effects,
    get state() {
      return state;
    },
    get now() {
      return now;
    },
    send,
    /** Feeds one level every 50 ms, as the capture worklet does, for `ms`. */
    level(level: number, ms: number) {
      for (let elapsed = 0; elapsed < ms; elapsed += 50) {
        now += 50;
        send({ type: "level", level, now });
      }
    },
    wait(ms: number) {
      const end = now + ms;
      while (now < end) {
        now = Math.min(end, now + 100);
        send({ type: "tick", now });
      }
    },
    gate(next: HandsFreeGate) {
      send({ type: "gate", gate: next, now });
    },
    result(result: TurnResult) {
      send({ type: "turn-result", result, now });
    },
    hold(next: HandsFreeHold | null) {
      send({ type: "hold", hold: next, now });
    },
    /** One spoken turn: speech, then the silence that ends it. */
    speak() {
      this.level(0.3, 400);
      this.level(0.01, 1_500);
    },
  };
}

describe("hands-free turn taking", () => {
  it("listens at once when the thread is idle, and waits when the agent is working", () => {
    expect(conversation(IDLE).state.phase).toBe("listening");
    expect(conversation(RUNNING).state.phase).toBe("waiting-reply");
    expect(conversation(SPEAKING).state.phase).toBe("speaking");
  });

  it("learns the room's noise floor and needs speech well above it", () => {
    const c = conversation();
    // A noisy fan at 0.05 sits under the 0.08 floor threshold, so it trains the floor.
    c.level(0.05, 3_000);
    expect(c.state.noiseFloor).toBeGreaterThan(0.045);
    expect(c.state.phase).toBe("listening");
    // 0.1 clears the fixed threshold but not 2.5x this room's floor.
    c.level(0.1, 1_000);
    expect(c.state.phase).toBe("listening");
    c.level(0.3, 300);
    expect(c.state.phase).toBe("hearing");
  });

  it("keeps the floor from learning the person's own voice", () => {
    const c = conversation();
    c.level(0.01, 2_000);
    const floor = c.state.noiseFloor;
    c.level(0.4, 2_000);
    expect(c.state.noiseFloor).toBe(floor);
  });

  it("rejects a tap or a click that decays within the onset window", () => {
    const c = conversation();
    c.level(0.01, 1_000);
    // The worklet's meter decays a spike by about 0.78 every 50 ms.
    for (const level of [0.6, 0.47, 0.37, 0.28, 0.22, 0.17, 0.13, 0.1, 0.08, 0.06, 0.04])
      c.level(level, 50);
    expect(c.state.phase).toBe("listening");
    expect(c.state.onsetAt).toBeNull();
  });

  it("does not count speech shorter than the onset debounce", () => {
    const c = conversation();
    c.level(0.3, 150);
    c.level(0.01, 200);
    expect(c.state.phase).toBe("listening");
    // Samples arrive every 50 ms, so 220 ms of speech is the sixth one.
    c.level(0.3, 250);
    expect(c.state.phase).toBe("listening");
    c.level(0.3, 50);
    expect(c.state.phase).toBe("hearing");
  });

  it("commits the turn after the silence delay, and not during a pause between words", () => {
    const c = conversation();
    c.level(0.3, 500);
    c.level(0.01, 800);
    c.level(0.3, 300);
    expect(c.state.phase).toBe("hearing");
    expect(c.effects).toEqual([]);
    c.level(0.01, 1_350);
    expect(c.state.phase).toBe("hearing");
    // The meter stops sending once the level settles; ticks finish the wait.
    c.wait(100);
    expect(c.state.phase).toBe("submitting");
    expect(c.effects).toEqual(["commit-turn"]);
  });

  it("honours a longer silence delay", () => {
    let state = transitionHandsFree(INITIAL_HANDS_FREE_STATE, {
      type: "enable",
      gate: IDLE,
      hold: null,
      now: 0,
    }).state;
    const options = { ...DEFAULT_HANDS_FREE_OPTIONS, silenceMs: 3_000 };
    for (let now = 50; now <= 500; now += 50)
      state = transitionHandsFree(state, { type: "level", level: 0.3, now }, options).state;
    for (let now = 550; now <= 3_400; now += 50)
      state = transitionHandsFree(state, { type: "level", level: 0, now }, options).state;
    expect(state.phase).toBe("hearing");
    state = transitionHandsFree(state, { type: "tick", now: 3_600 }, options).state;
    expect(state.phase).toBe("submitting");
  });

  it("keeps the microphone closed through the reply, then opens it after the echo cooldown", () => {
    const c = conversation();
    c.level(0.3, 400);
    c.level(0.01, 1_500);
    c.result("sent");
    expect(c.state.phase).toBe("waiting-reply");
    c.gate(RUNNING);
    c.wait(5_000);
    expect(c.state.phase).toBe("waiting-reply");
    c.gate({ threadRunning: true, replyActive: true });
    expect(c.state.phase).toBe("speaking");
    // Between sentences the reply is still active; only the run ending leaves speaking.
    c.gate(SPEAKING);
    c.wait(2_000);
    expect(c.state.phase).toBe("speaking");
    c.gate(IDLE);
    expect(c.state.phase).toBe("cooldown");
    c.level(0.9, 200);
    expect(c.state.phase).toBe("cooldown");
    c.wait(400);
    expect(c.state.phase).toBe("listening");
  });

  it("waits a moment for a reply that is still being queued before listening again", () => {
    const c = conversation(RUNNING);
    c.gate(IDLE);
    c.wait(200);
    expect(c.state.phase).toBe("waiting-reply");
    c.gate(SPEAKING);
    expect(c.state.phase).toBe("speaking");
  });

  it("listens again after a tool-only turn with nothing to say", () => {
    const c = conversation(RUNNING);
    c.gate(IDLE);
    c.wait(700);
    expect(c.state.phase).toBe("cooldown");
    c.wait(200);
    expect(c.state.phase).toBe("listening");
  });

  it("does not take the quiet before a sent turn's run starts as its end", () => {
    const c = conversation();
    c.level(0.3, 400);
    c.level(0.01, 1_500);
    c.result("sent");
    c.wait(3_000);
    expect(c.state.phase).toBe("waiting-reply");
    c.gate(RUNNING);
    c.gate(IDLE);
    c.wait(900);
    expect(c.state.phase).toBe("listening");
  });

  it("listens again if a sent turn's run never starts", () => {
    const c = conversation();
    c.level(0.3, 400);
    c.level(0.01, 1_500);
    c.result("sent");
    c.wait(DEFAULT_HANDS_FREE_OPTIONS.sendGraceMs + 1_000);
    expect(c.state.phase).toBe("listening");
  });

  it("re-arms quietly after an empty transcript, backing off when it repeats", () => {
    const c = conversation();
    const emptyTurn = () => {
      c.level(0.3, 400);
      c.level(0.01, 1_500);
      expect(c.state.phase).toBe("submitting");
      c.result("empty");
      expect(c.state.phase).toBe("cooldown");
      return c.state.cooldownUntil! - c.now;
    };
    expect(emptyTurn()).toBe(300);
    c.wait(300);
    expect(c.state.phase).toBe("listening");
    expect(emptyTurn()).toBe(600);
    c.wait(600);
    expect(emptyTurn()).toBe(1_200);
    c.wait(1_200);
    c.level(0.3, 400);
    c.level(0.01, 1_500);
    c.result("sent");
    expect(c.state.emptyStreak).toBe(0);
  });

  it("caps the empty backoff", () => {
    const c = conversation(IDLE, null, { ...DEFAULT_HANDS_FREE_OPTIONS, maxEmpty: 100 });
    let delay = 0;
    for (let turn = 0; turn < 10; turn++) {
      c.level(0.3, 400);
      c.level(0.01, 1_500);
      c.result("empty");
      delay = c.state.cooldownUntil! - c.now;
      c.wait(delay);
    }
    expect(delay).toBe(8_000);
  });

  it("backs off on failures and pauses after repeated ones instead of retrying forever", () => {
    const c = conversation();
    const delays: number[] = [];
    for (let turn = 0; turn < 3; turn++) {
      c.level(0.3, 400);
      c.level(0.01, 1_500);
      c.result("error");
      delays.push(c.state.cooldownUntil! - c.now);
      c.wait(delays.at(-1)!);
      expect(c.state.phase).toBe("listening");
    }
    expect(delays).toEqual([1_000, 2_000, 4_000]);
    c.level(0.3, 400);
    c.level(0.01, 1_500);
    c.result("error");
    expect(c.state.phase).toBe("paused");
    c.wait(60_000);
    c.gate(RUNNING);
    c.gate(IDLE);
    c.wait(2_000);
    expect(c.state.phase).toBe("paused");
    c.send({ type: "interrupt", now: c.now });
    expect(c.state.phase).toBe("listening");
    expect(c.state.errorStreak).toBe(0);
  });

  it("pauses at once when the microphone is refused, and retries a microphone that fails to open", () => {
    const c = conversation();
    c.result("error");
    expect(c.state.phase).toBe("cooldown");
    c.wait(1_000);
    c.result("blocked");
    expect(c.state.phase).toBe("paused");
  });

  it("lets the person interrupt a reply and talk over the running agent", () => {
    const c = conversation(RUNNING);
    c.gate({ threadRunning: true, replyActive: true });
    c.send({ type: "interrupt", now: c.now });
    expect(c.state.phase).toBe("listening");
    // The reply was silenced, but the run goes on; the barge-in keeps the microphone open.
    c.gate(RUNNING);
    expect(c.state.phase).toBe("listening");
    c.level(0.3, 400);
    c.level(0.01, 1_500);
    expect(c.effects).toEqual(["commit-turn"]);
    c.result("sent");
    expect(c.state.phase).toBe("waiting-reply");
    expect(c.state.bargeIn).toBe(false);
  });

  it("closes the microphone when the agent starts working without a barge-in", () => {
    const c = conversation();
    c.level(0.3, 300);
    c.gate(RUNNING);
    expect(c.state.phase).toBe("waiting-reply");
  });

  it("sends what was said when the recording is stopped by hand or by its length limit", () => {
    const c = conversation();
    c.send({ type: "recording-stopped", now: c.now });
    expect(c.state.phase).toBe("submitting");
    expect(c.effects).toEqual(["commit-turn"]);
  });

  it("sends a turn that never goes quiet after the turn limit", () => {
    const c = conversation();
    c.level(0.4, DEFAULT_HANDS_FREE_OPTIONS.maxTurnMs + 100);
    c.wait(100);
    expect(c.state.phase).toBe("submitting");
  });

  it("recycles a microphone that heard nothing for a minute", () => {
    const c = conversation();
    c.wait(DEFAULT_HANDS_FREE_OPTIONS.idleRecycleMs);
    expect(c.effects).toEqual(["recycle-mic"]);
    expect(c.state.phase).toBe("listening");
  });

  it("ignores everything once turned off", () => {
    const c = conversation();
    c.send({ type: "disable" });
    c.level(0.5, 1_000);
    c.gate(RUNNING);
    c.wait(5_000);
    expect(c.state).toEqual(INITIAL_HANDS_FREE_STATE);
    expect(c.effects).toEqual([]);
  });

  it("never opens the microphone while the draft has typed text, and listens once it clears", () => {
    const c = conversation(IDLE, "draft");
    expect(c.state.phase).toBe("held");
    c.level(0.5, 1_000);
    c.wait(5_000);
    expect(c.state.phase).toBe("held");
    expect(c.effects).toEqual([]);
    c.hold(null);
    expect(c.state.phase).toBe("listening");
    // Typing while listening shuts the microphone without sending what it heard.
    c.level(0.3, 400);
    c.hold("draft");
    expect(c.state.phase).toBe("held");
    c.wait(3_000);
    expect(c.effects).toEqual([]);
  });

  it("keeps a typed draft held across the agent's turn, and lets its own transcript through", () => {
    const c = conversation();
    c.level(0.3, 400);
    c.level(0.01, 1_500);
    expect(c.state.phase).toBe("submitting");
    // The transcript lands in the draft before it is sent.
    c.hold("draft");
    expect(c.state.phase).toBe("submitting");
    c.result("empty");
    c.wait(400);
    expect(c.state.phase).toBe("held");
    c.gate(RUNNING);
    expect(c.state.phase).toBe("waiting-reply");
    c.gate(IDLE);
    c.wait(1_000);
    expect(c.state.phase).toBe("held");
    c.hold(null);
    expect(c.state.phase).toBe("listening");
  });

  it("waits for voice setup without retrying, then listens when it is ready", () => {
    const c = conversation(IDLE, "setup");
    expect(c.state.phase).toBe("held");
    c.wait(60_000);
    expect(c.state.phase).toBe("held");
    expect(c.state.errorStreak).toBe(0);
    expect(c.effects).toEqual([]);
    c.hold(null);
    expect(c.state.phase).toBe("listening");
  });

  it("closes the microphone when a new reply starts after an interrupt", () => {
    const c = conversation(RUNNING);
    c.gate({ threadRunning: true, replyActive: true });
    c.send({ type: "interrupt", now: c.now });
    c.gate(RUNNING);
    expect(c.state.phase).toBe("listening");
    // The agent's next message starts reading aloud: the speakers must not be heard as the person.
    c.gate({ threadRunning: true, replyActive: true });
    expect(c.state.phase).toBe("speaking");
    expect(c.state.bargeIn).toBe(false);
    c.level(0.6, 2_000);
    expect(c.effects).toEqual([]);
  });

  it("pauses after five turns in a row with nothing heard, until the person resumes", () => {
    const c = conversation();
    for (let turn = 1; turn < DEFAULT_HANDS_FREE_OPTIONS.maxEmpty; turn++) {
      c.speak();
      c.result("empty");
      expect(c.state.phase).toBe("cooldown");
      c.wait(c.state.cooldownUntil! - c.now);
    }
    c.speak();
    c.result("empty");
    expect(c.state.phase).toBe("paused");
    expect(c.state.pauseReason).toBe("no-speech");
    c.wait(60_000);
    c.gate(RUNNING);
    c.gate(IDLE);
    c.wait(2_000);
    expect(c.state.phase).toBe("paused");
    c.send({ type: "resume", now: c.now });
    expect(c.state.phase).toBe("listening");
    expect(c.state.emptyStreak).toBe(0);
    expect(c.state.pauseReason).toBeNull();
  });

  it("resets the silence count when a turn is sent", () => {
    const c = conversation();
    for (let turn = 1; turn < DEFAULT_HANDS_FREE_OPTIONS.maxEmpty; turn++) {
      c.speak();
      c.result("empty");
      c.wait(c.state.cooldownUntil! - c.now);
    }
    c.speak();
    c.result("sent");
    c.wait(DEFAULT_HANDS_FREE_OPTIONS.sendGraceMs + 1_000);
    expect(c.state.phase).toBe("listening");
    c.speak();
    c.result("empty");
    expect(c.state.phase).toBe("cooldown");
  });

  it("ends an interrupt when a new reply starts while paused, so resuming waits for it", () => {
    const c = conversation(RUNNING);
    c.gate({ threadRunning: true, replyActive: true });
    c.send({ type: "interrupt", now: c.now });
    c.gate(RUNNING);
    c.result("blocked");
    expect(c.state.phase).toBe("paused");
    expect(c.state.bargeIn).toBe(true);
    c.gate({ threadRunning: true, replyActive: true });
    expect(c.state.bargeIn).toBe(false);
    c.send({ type: "resume", now: c.now });
    expect(c.state.phase).toBe("speaking");
  });
});
