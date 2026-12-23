import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { createReplyTracker, type ReadAloudStep } from "./replyTracker";

const threadId = ThreadId.make("thread-1");

interface Row {
  id: string;
  type: "assistant_message" | "user_message" | "reasoning" | "command_execution";
  text?: string;
  streaming?: boolean;
  status?: string;
  runId?: string | null;
  createdBy?: string;
  visibility?: string;
}

const said = (id: string, text: string, extra: Partial<Row> = {}): Row => ({
  id,
  type: "assistant_message",
  text,
  streaming: true,
  status: "running",
  ...extra,
});
const done = (id: string, text: string, extra: Partial<Row> = {}) =>
  said(id, text, { streaming: false, status: "completed", ...extra });
const asked = (id: string, extra: Partial<Row> = {}): Row => ({
  id,
  type: "user_message",
  createdBy: "user",
  text: "Please. Do it.",
  ...extra,
});

/** Only the fields the tracker reads. */
const state = (
  rows: ReadonlyArray<Row>,
  runs: Record<string, string> = { "run-1": "running" },
  status: EnvironmentThreadState["status"] = "live",
) =>
  ({
    status,
    data: Option.some({
      runs: Object.entries(runs).map(([id, runStatus]) => ({ id, status: runStatus })),
      visibleTurnItems: rows.map(({ visibility, ...row }) => ({
        visibility: visibility ?? "local",
        item: {
          threadId,
          runId: "run-1",
          status: "running",
          streaming: false,
          messageId: `message-${row.id}`,
          ...row,
        },
      })),
    }),
  }) as unknown as EnvironmentThreadState;

const empty = { data: Option.none(), status: "empty" } as unknown as EnvironmentThreadState;
const quiet = { stop: false, speak: [] };

/**
 * What a step hands on: each message's text so far, marked "(done)" once it is finished. The feed
 * says it sentence by sentence; see speakableFeed.test.ts.
 */
const handed = (step: ReadAloudStep) => ({
  stop: step.stop,
  speak: step.speak.map((item) => (item.done ? `${item.text} (done)` : item.text)),
});

const opened = (rows: ReadonlyArray<Row> = [], runs?: Record<string, string>) => {
  const tracker = createReplyTracker({ threadId, startsEmpty: false });
  tracker.observe(state(rows, runs));
  return tracker;
};

describe("what read aloud says", () => {
  it("never reads history, whether it was cached or arrives with the first live state", () => {
    const tracker = createReplyTracker({ threadId, startsEmpty: false });
    expect(tracker.observe(empty)).toEqual(quiet);
    expect(tracker.observe(state([done("old", "Old news.")], {}, "cached"))).toEqual(quiet);
    expect(
      tracker.observe(
        state([done("old", "Old news."), done("older", "More.")], {}, "synchronizing"),
      ),
    ).toEqual(quiet);
    expect(tracker.observe(state([done("old", "Old news."), done("late", "Late.")]))).toEqual(
      quiet,
    );
  });

  it("stays silent about a reply already under way, then speaks the next one", () => {
    const tracker = opened([said("a", "Half a")]);
    expect(tracker.observe(state([said("a", "Half a sentence. More. ")]))).toEqual(quiet);
    expect(
      handed(
        tracker.observe(state([done("a", "Half a sentence. More."), said("b", "Fresh one. And")])),
      ),
    ).toEqual({ stop: false, speak: ["Fresh one. And"] });
  });

  it("hands a streaming reply on as it grows, and once more when it is done", () => {
    const tracker = opened();
    const step = (rows: ReadonlyArray<Row>) => handed(tracker.observe(state(rows))).speak;
    expect(step([asked("q"), said("a", "I loo")])).toEqual(["I loo"]);
    expect(step([asked("q"), said("a", "I looked. It is")])).toEqual(["I looked. It is"]);
    // Nothing new, nothing handed on.
    expect(tracker.observe(state([asked("q"), said("a", "I looked. It is")]))).toEqual(quiet);
    expect(step([asked("q"), done("a", "I looked. It is fine")])).toEqual([
      "I looked. It is fine (done)",
    ]);
    expect(tracker.observe(state([asked("q"), done("a", "I looked. It is fine")]))).toEqual(quiet);
  });

  it("speaks a reply that arrives whole while its run is, or just was, going", () => {
    const tracker = opened();
    expect(handed(tracker.observe(state([done("a", "All at once.")]))).speak).toEqual([
      "All at once. (done)",
    ]);
    expect(
      handed(
        tracker.observe(
          state([done("a", "All at once."), done("b", "And the end.")], { "run-1": "completed" }),
        ),
      ).speak,
    ).toEqual(["And the end. (done)"]);
  });

  it("ignores thinking, tools, other threads' rows and older pages", () => {
    const tracker = opened([done("kept", "Kept.")]);
    expect(
      tracker.observe(
        state([
          done("paged-in", "From long ago."),
          done("kept", "Kept."),
          { id: "r", type: "reasoning", text: "Secret thought. ", streaming: true },
          { id: "c", type: "command_execution", text: "output. " },
          said("child", "Not ours. ", { visibility: "inherited" }),
        ]),
      ),
    ).toEqual(quiet);
  });

  it("starts speaking at once in a thread that did not exist yet", () => {
    const tracker = createReplyTracker({ threadId, startsEmpty: true });
    expect(
      handed(
        tracker.observe(
          state([asked("q"), said("a", "Hello. ")], { "run-1": "running" }, "synchronizing"),
        ),
      ).speak,
    ).toEqual(["Hello. "]);
  });

  it("does not read what was missed while reconnecting", () => {
    const tracker = opened();
    expect(handed(tracker.observe(state([said("a", "One. ")]))).speak).toEqual(["One. "]);
    tracker.observe(state([said("a", "One. ")], undefined, "synchronizing"));
    expect(
      handed(tracker.observe(state([done("a", "One. Two."), said("missed", "Gap. ")]))).speak,
    ).toEqual(["One. Two. (done)"]);
  });

  it("stops when the user sends a message, and speaks only what answers it", () => {
    const tracker = opened();
    tracker.observe(state([said("a", "One. ")]));
    expect(tracker.observe(state([said("a", "One. Two. "), asked("steer")]))).toEqual({
      stop: true,
      speak: [],
    });
    expect(
      handed(
        tracker.observe(
          state([said("a", "One. Two. Three. "), asked("steer"), said("b", "Okay. ")]),
        ),
      ),
    ).toEqual({ stop: false, speak: ["Okay. "] });
  });

  it("keeps talking when another agent sends the message", () => {
    const tracker = opened();
    tracker.observe(state([said("a", "One. ")]));
    expect(
      handed(tracker.observe(state([said("a", "One. Two. "), asked("n", { createdBy: "agent" })]))),
    ).toEqual({ stop: false, speak: ["One. Two. "] });
  });

  it.each(["interrupted", "cancelled", "rolled_back"])(
    "stops when a spoken run is %s, even after its message finished",
    (status) => {
      const tracker = opened();
      tracker.observe(state([done("a", "Said.")]));
      expect(tracker.observe(state([done("a", "Said.")], { "run-1": status }))).toEqual({
        stop: true,
        speak: [],
      });
      expect(tracker.observe(state([done("a", "Said.")], { "run-1": status }))).toEqual(quiet);
    },
  );

  it("stops when the message itself is interrupted, without saying the rest", () => {
    const tracker = opened();
    tracker.observe(state([said("a", "One. Tw")]));
    expect(
      tracker.observe(state([said("a", "One. Two", { streaming: false, status: "interrupted" })])),
    ).toEqual({ stop: true, speak: [] });
  });

  it("says nothing more of a silenced message", () => {
    const tracker = opened();
    tracker.observe(state([said("a", "One. ")]));
    tracker.silence();
    expect(tracker.observe(state([said("a", "One. Two. ")]))).toEqual(quiet);
  });

  // The 3,000-character cap itself is measured where sentences are said: speakableFeed.test.ts.
  it("gives a reply one budget for all its messages, and a new reply its own", () => {
    const tracker = opened();
    const [a] = tracker.observe(state([done("a", "One.")])).speak;
    const [b] = tracker.observe(state([done("a", "One."), done("b", "Two.")])).speak;
    const [d] = tracker.observe(
      state([done("a", "One."), done("b", "Two."), done("d", "New reply.", { runId: "run-2" })], {
        "run-1": "completed",
        "run-2": "running",
      }),
    ).speak;
    expect(a?.budget).toBe(b?.budget);
    expect(d?.budget).not.toBe(a?.budget);
  });

  it("says nothing more of a run the person stopped, and speaks the next one", () => {
    const tracker = opened();
    tracker.observe(state([said("a", "One. ")]));
    tracker.mute();
    expect(tracker.observe(state([said("a", "One. Two. ")]))).toEqual(quiet);
    expect(tracker.observe(state([done("a", "One. Two."), said("b", "More. ")]))).toEqual(quiet);
    expect(
      handed(
        tracker.observe(
          state(
            [done("a", "One. Two."), done("b", "More."), said("c", "Next. ", { runId: "run-2" })],
            { "run-1": "completed", "run-2": "running" },
          ),
        ),
      ).speak,
    ).toEqual(["Next. "]);
  });
});

describe("read aloud with cleanup", () => {
  const whole = (enabled: { value: boolean }) => {
    const tracker = createReplyTracker({
      threadId,
      startsEmpty: false,
      wholeMessages: () => enabled.value,
    });
    tracker.observe(state([]));
    return tracker;
  };
  const replies = (step: ReadAloudStep) =>
    step.speak.map((item) => (item.whole ? item.text : `${item.text} (as written)`));

  it("waits for a message to finish and hands it over whole", () => {
    const tracker = whole({ value: true });
    expect(tracker.observe(state([said("a", "# Plan\n\nFirst. Sec")]))).toEqual(quiet);
    expect(tracker.observe(state([said("a", "# Plan\n\nFirst. Second.")]))).toEqual(quiet);
    const step = tracker.observe(state([done("a", "# Plan\n\nFirst. Second.")]));
    expect(replies(step)).toEqual(["# Plan\n\nFirst. Second."]);
    // Named as the timeline names it, so playback follows that message on screen.
    expect(step.speak[0]).toMatchObject({ messageId: "message-a" });
    expect(tracker.observe(state([done("a", "# Plan\n\nFirst. Second.")]))).toEqual(quiet);
  });

  it("streams the message as it is written when cleanup is off", () => {
    const tracker = whole({ value: false });
    expect(replies(tracker.observe(state([said("a", "First. Sec")])))).toEqual([
      "First. Sec (as written)",
    ]);
  });

  it("decides per message, so a toggle applies from the next message", () => {
    const enabled = { value: false };
    const tracker = whole(enabled);
    expect(replies(tracker.observe(state([said("a", "One. Tw")])))).toEqual([
      "One. Tw (as written)",
    ]);
    enabled.value = true;
    expect(replies(tracker.observe(state([done("a", "One. Two.")])))).toEqual([
      "One. Two. (as written)",
    ]);
    const step = tracker.observe(state([done("a", "One. Two."), done("b", "Three.")]));
    expect(replies(step)).toEqual(["Three."]);
  });

  it("drops an interrupted or blank message without cleaning it up", () => {
    const tracker = whole({ value: true });
    tracker.observe(state([said("a", "Half")]));
    expect(
      tracker.observe(state([said("a", "Half", { streaming: false, status: "interrupted" })])),
    ).toEqual({ stop: true, speak: [] });
    tracker.observe(state([said("b", "")]));
    expect(tracker.observe(state([done("b", "  ")]))).toEqual(quiet);
  });

  it("shares one budget between the messages of a run", () => {
    const tracker = whole({ value: true });
    tracker.observe(state([said("a", "")]));
    const first = tracker.observe(state([done("a", "One.")])).speak[0];
    tracker.observe(state([done("a", "One."), said("b", "")]));
    const second = tracker.observe(state([done("a", "One."), done("b", "Two.")])).speak[0];
    expect(typeof first === "object" && typeof second === "object").toBe(true);
    expect((first as { budget: unknown }).budget).toBe((second as { budget: unknown }).budget);
  });
});
