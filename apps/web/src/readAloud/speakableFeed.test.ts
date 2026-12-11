import { createSpeechBudget } from "@t3tools/shared/readAloud";
import { describe, expect, it } from "vite-plus/test";

import { createSpeakableFeed, type Utterance } from "./speakableFeed";

/** Lets every already-resolved promise run its continuations; the fakes use nothing else. */
async function settle() {
  for (let turn = 0; turn < 50; turn++) await Promise.resolve();
}

function setup() {
  const requests: Array<{
    text: string;
    signal: AbortSignal;
    resolve: (text: string | null) => void;
    reject: (error: unknown) => void;
  }> = [];
  const spoken: Utterance[] = [];
  const busy: boolean[] = [];
  const feed = createSpeakableFeed({
    prepare: (text, signal) =>
      new Promise((resolve, reject) => requests.push({ text, signal, resolve, reject })),
    speak: (utterance) => spoken.push(utterance),
    onBusyChange: (value) => busy.push(value),
  });
  const texts = () => spoken.map((utterance) => utterance.text);
  return { feed, requests, spoken, busy, texts };
}

let messages = 0;
const reply = (text: string, budget = createSpeechBudget()) => ({
  reply: text,
  messageId: `message-${++messages}`,
  budget,
});

describe("speakable feed", () => {
  it("speaks streamed sentences at once when nothing is being cleaned up", () => {
    const { feed, requests, spoken } = setup();
    feed.push(["One.", "Two."]);
    expect(spoken).toEqual([{ messageId: null, text: "One. Two.", asWritten: false }]);
    expect(requests).toEqual([]);
  });

  it("is busy while a message is being cleaned up, until it is handed on", async () => {
    const { feed, requests, texts, busy } = setup();
    feed.push(["Streamed."]);
    expect(busy).toEqual([]);
    feed.push([reply("First."), reply("Second.")]);
    expect(feed.busy()).toBe(true);
    requests[0]!.resolve("First, spoken.");
    await settle();
    expect(feed.busy()).toBe(true);
    requests[1]!.resolve("Second, spoken.");
    await settle();
    expect(texts()).toEqual(["Streamed.", "First, spoken.", "Second, spoken."]);
    expect(busy).toEqual([true, false]);
    feed.push([reply("Third.")]);
    feed.stop();
    expect(busy).toEqual([true, false, true, false]);
  });

  it("cleans up a whole message once, then speaks the prose for that message", async () => {
    const { feed, requests, spoken } = setup();
    const message = reply("## Done\n\n- Fixed `http.ts`.\n- All **3** tests pass.");
    feed.push([message]);
    expect(requests.map((request) => request.text)).toEqual([message.reply]);
    requests[0]!.resolve("I fixed the speech file. All three tests pass.");
    await settle();
    expect(spoken).toEqual([
      {
        messageId: message.messageId,
        text: "I fixed the speech file. All three tests pass.",
        asWritten: false,
      },
    ]);
  });

  it("keeps reply order while an earlier message is still being cleaned up", async () => {
    const { feed, requests, texts } = setup();
    feed.push([reply("First."), reply("Second.")]);
    feed.push(["Third."]);
    requests[1]!.resolve("Second, cleaned.");
    await settle();
    expect(texts()).toEqual([]);
    requests[0]!.resolve("First, cleaned.");
    await settle();
    expect(texts()).toEqual(["First, cleaned.", "Second, cleaned.", "Third."]);
    feed.push(["Fourth."]);
    expect(texts().at(-1)).toBe("Fourth.");
  });

  it.each([
    ["is skipped", (request: { resolve: (text: string | null) => void }) => request.resolve(null)],
    [
      "fails",
      (request: { reject: (error: unknown) => void }) => request.reject(new Error("offline")),
    ],
  ])("reads the message exactly as written when cleanup %s", async (_, settleCleanup) => {
    const { feed, requests, spoken } = setup();
    const message = reply("**Bold** move. See [docs](https://example.com).");
    feed.push([message]);
    settleCleanup(requests[0]!);
    await settle();
    expect(spoken).toEqual([
      { messageId: message.messageId, text: message.reply, asWritten: true },
    ]);
  });

  it("charges cleaned sentences to the reply's budget", async () => {
    const { feed, requests, texts } = setup();
    const budget = createSpeechBudget(12);
    feed.push([reply("Long reply.", budget)]);
    requests[0]!.resolve("Short one. This one is over.");
    await settle();
    expect(texts()).toEqual(["Short one."]);
  });

  it("reads a message over the budget only up to the cap, as prose", async () => {
    const { feed, requests, spoken } = setup();
    const message = reply("Short one. This one is over.", createSpeechBudget(12));
    feed.push([message]);
    requests[0]!.resolve(null);
    await settle();
    expect(spoken).toEqual([
      { messageId: message.messageId, text: "Short one.", asWritten: false },
    ]);
  });

  it("drops messages still being cleaned up when stopped", async () => {
    const { feed, requests, texts } = setup();
    feed.push([reply("Old.")]);
    feed.push(["Behind it."]);
    feed.stop();
    expect(requests[0]!.signal.aborted).toBe(true);
    requests[0]!.resolve("Old, cleaned.");
    await settle();
    expect(texts()).toEqual([]);
    feed.push(["Fresh."]);
    expect(texts()).toEqual(["Fresh."]);
  });
});
