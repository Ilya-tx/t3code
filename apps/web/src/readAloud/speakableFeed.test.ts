import { createSpeechBudget } from "@t3tools/shared/readAloud";
import { describe, expect, it } from "vite-plus/test";

import type { ReadAloudItem } from "./replyTracker";
import { createSpeakableFeed, type Utterance } from "./speakableFeed";

/** Lets every already-resolved promise run its continuations; the fakes use nothing else. */
async function settle() {
  for (let turn = 0; turn < 50; turn++) await Promise.resolve();
}

function setup(skipCodeBlocks = true) {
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
    skipCodeBlocks: () => skipCodeBlocks,
    onBusyChange: (value) => busy.push(value),
  });
  // What each utterance reads, for plain-text fixtures whose markdown is what is said.
  const texts = () =>
    spoken.map((utterance) => utterance.markdown.slice(utterance.from, utterance.until).trim());
  return { feed, requests, spoken, busy, texts };
}

let messages = 0;
/** A finished message to clean up first. */
const reply = (text: string, budget = createSpeechBudget()): ReadAloudItem => ({
  messageId: `message-${++messages}`,
  text,
  done: true,
  whole: true,
  budget,
});
/** A message read as written, so far. */
const written = (
  messageId: string,
  text: string,
  done = false,
  budget = createSpeechBudget(),
): ReadAloudItem => ({ messageId, text, done, whole: false, budget });

describe("speakable feed", () => {
  it("speaks streamed sentences at once when nothing is being cleaned up", () => {
    const { feed, requests, spoken, texts } = setup();
    feed.push([written("m", "One. Two. Thr")]);
    expect(texts()).toEqual(["One. Two."]);
    // The message itself, so playback follows it on screen.
    expect(spoken[0]).toMatchObject({ messageId: "m", markdown: "One. Two. Thr", from: 0 });
    expect(requests).toEqual([]);
  });

  it("speaks a reply sentence by sentence as it is written, each sentence once", () => {
    const { feed, spoken, texts } = setup();
    const budget = createSpeechBudget();
    feed.push([written("m", "I loo", false, budget)]);
    expect(spoken).toEqual([]);
    feed.push([written("m", "I looked. It is", false, budget)]);
    feed.push([written("m", "I looked. It is", false, budget)]);
    expect(texts()).toEqual(["I looked."]);
    feed.push([written("m", "I looked. It is fine", true, budget)]);
    expect(texts()).toEqual(["I looked.", "It is fine"]);
    expect(spoken[1]).toMatchObject({ from: "I looked.".length });
    feed.push([written("m", "I looked. It is fine. More", true, budget)]);
    expect(spoken).toHaveLength(2);
  });

  it("reads a reply's marks as it shows them, never half of one", () => {
    const { feed, spoken } = setup();
    feed.push([written("m", "**Done.** Next one. Thi")]);
    // Reading stops where the speech for the rest begins; the player reads the reply as parsed.
    expect(spoken).toEqual([
      {
        messageId: "m",
        markdown: "**Done.** Next one. Thi",
        from: 0,
        until: "**Done.** Next one.".length,
      },
    ]);
  });

  it("is busy while a message is being cleaned up, until it is handed on", async () => {
    const { feed, requests, texts, busy } = setup();
    feed.push([written("s", "Streamed. ")]);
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
    expect(requests.map((request) => request.text)).toEqual([message.text]);
    const prose = "I fixed the speech file. All three tests pass.";
    requests[0]!.resolve(prose);
    await settle();
    // The prose is heard; the message as shown is where its words light up.
    expect(spoken).toEqual([
      {
        messageId: message.messageId,
        markdown: prose,
        from: 0,
        until: prose.length,
        shown: message.text,
      },
    ]);
  });

  it("keeps reply order while an earlier message is still being cleaned up", async () => {
    const { feed, requests, texts } = setup();
    feed.push([reply("First."), reply("Second.")]);
    feed.push([written("third", "Third.", true)]);
    requests[1]!.resolve("Second, cleaned.");
    await settle();
    expect(texts()).toEqual([]);
    requests[0]!.resolve("First, cleaned.");
    await settle();
    expect(texts()).toEqual(["First, cleaned.", "Second, cleaned.", "Third."]);
    feed.push([written("fourth", "Fourth.", true)]);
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
      { messageId: message.messageId, markdown: message.text, from: 0, until: message.text.length },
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

  it("reads a message over the budget only up to the cap, as written", async () => {
    const { feed, requests, spoken } = setup();
    const message = reply("Short one. This one is over.", createSpeechBudget(12));
    feed.push([message]);
    requests[0]!.resolve(null);
    await settle();
    // Still the message itself, so its words light up as they are read.
    expect(spoken).toEqual([
      { messageId: message.messageId, markdown: message.text, from: 0, until: 10 },
    ]);
  });

  it("counts code blocks against the budget when the player reads them", async () => {
    const code = `Lead.\n\n~~~text\n${"code ".repeat(800)}\n~~~`;
    const read = setup(false);
    read.feed.push([reply(code)]);
    read.requests[0]!.resolve(null);
    await settle();
    // The block alone is over the cap, so only the lead is read.
    expect(read.spoken).toEqual([
      { messageId: expect.any(String), markdown: code, from: 0, until: code.indexOf("code") },
    ]);
    const skipped = setup(true);
    skipped.feed.push([reply(code)]);
    skipped.requests[0]!.resolve(null);
    await settle();
    expect(skipped.spoken[0]).toMatchObject({ until: code.length });
  });

  it("caps one reply at 3,000 characters across its messages", () => {
    const sentence = `${"a".repeat(399)}.`; // 400 characters
    const five = Array.from({ length: 5 }, () => sentence).join(" ");
    const { feed, texts } = setup();
    const budget = createSpeechBudget();
    feed.push([written("a", five, true, budget)]);
    expect(texts()).toEqual([five]); // 2,000
    // Two more sentences fit (2,800); a third would make 3,200.
    feed.push([written("b", five, true, budget)]);
    expect(texts()[1]).toBe(`${sentence} ${sentence}`);
    feed.push([written("c", "Short.", true, budget)]);
    expect(texts()).toHaveLength(2);
    // A new reply has its own allowance.
    feed.push([written("d", "New reply.", true)]);
    expect(texts().at(-1)).toBe("New reply.");
  });

  it("drops messages still being cleaned up when stopped", async () => {
    const { feed, requests, texts } = setup();
    feed.push([reply("Old.")]);
    feed.push([written("behind", "Behind it.", true)]);
    feed.stop();
    expect(requests[0]!.signal.aborted).toBe(true);
    requests[0]!.resolve("Old, cleaned.");
    await settle();
    expect(texts()).toEqual([]);
    feed.push([written("fresh", "Fresh.", true)]);
    expect(texts()).toEqual(["Fresh."]);
  });
});
