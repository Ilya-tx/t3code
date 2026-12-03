import { createSpeechBudget } from "@t3tools/shared/readAloud";
import { describe, expect, it } from "vite-plus/test";

import { createSpeakableFeed } from "./speakableFeed";

/** Lets every already-resolved promise run its continuations; the fakes use nothing else. */
async function settle() {
  for (let turn = 0; turn < 50; turn++) await Promise.resolve();
}

function setup() {
  const requests: Array<{
    text: string;
    signal: AbortSignal;
    resolve: (text: string) => void;
    reject: (error: unknown) => void;
  }> = [];
  const spoken: string[][] = [];
  const busy: boolean[] = [];
  const feed = createSpeakableFeed({
    prepare: (text, signal) =>
      new Promise((resolve, reject) => requests.push({ text, signal, resolve, reject })),
    speak: (sentences) => spoken.push([...sentences]),
    onBusyChange: (value) => busy.push(value),
  });
  return { feed, requests, spoken, busy };
}

const reply = (text: string, budget = createSpeechBudget()) => ({ reply: text, budget });

describe("speakable feed", () => {
  it("speaks streamed sentences at once when nothing is being cleaned up", () => {
    const { feed, requests, spoken } = setup();
    feed.push(["One.", "Two."]);
    expect(spoken).toEqual([["One.", "Two."]]);
    expect(requests).toEqual([]);
  });

  it("is busy while a message is being cleaned up, until its sentences are handed on", async () => {
    const { feed, requests, spoken, busy } = setup();
    feed.push(["Streamed."]);
    expect(busy).toEqual([]);
    feed.push([reply("First."), reply("Second.")]);
    expect(feed.busy()).toBe(true);
    requests[0]!.resolve("First.");
    await settle();
    expect(feed.busy()).toBe(true);
    requests[1]!.resolve("Second.");
    await settle();
    expect(spoken).toEqual([["Streamed."], ["First."], ["Second."]]);
    expect(busy).toEqual([true, false]);
    feed.push([reply("Third.")]);
    feed.stop();
    expect(busy).toEqual([true, false, true, false]);
  });

  it("cleans up a whole message once, then speaks its sentences", async () => {
    const { feed, requests, spoken } = setup();
    feed.push([reply("## Done\n\n- Fixed `http.ts`.\n- All **3** tests pass.")]);
    expect(requests.map((request) => request.text)).toEqual([
      "## Done\n\n- Fixed `http.ts`.\n- All **3** tests pass.",
    ]);
    requests[0]!.resolve("I fixed the speech file. All three tests pass.");
    await settle();
    expect(spoken).toEqual([["I fixed the speech file.", "All three tests pass."]]);
  });

  it("keeps reply order while an earlier message is still being cleaned up", async () => {
    const { feed, requests, spoken } = setup();
    feed.push([reply("First."), reply("Second.")]);
    feed.push(["Third."]);
    requests[1]!.resolve("Second, cleaned.");
    await settle();
    expect(spoken).toEqual([]);
    requests[0]!.resolve("First, cleaned.");
    await settle();
    expect(spoken).toEqual([["First, cleaned."], ["Second, cleaned."], ["Third."]]);
    feed.push(["Fourth."]);
    expect(spoken.at(-1)).toEqual(["Fourth."]);
  });

  it("reads the message as written when cleanup fails", async () => {
    const { feed, requests, spoken } = setup();
    feed.push([reply("**Bold** move. See [docs](https://example.com).")]);
    requests[0]!.reject(new Error("offline"));
    await settle();
    expect(spoken).toEqual([["Bold move.", "See docs."]]);
  });

  it("charges cleaned sentences to the reply's budget", async () => {
    const { feed, requests, spoken } = setup();
    const budget = createSpeechBudget(12);
    feed.push([reply("Long reply.", budget)]);
    requests[0]!.resolve("Short one. This one is over.");
    await settle();
    expect(spoken).toEqual([["Short one."]]);
  });

  it("drops messages still being cleaned up when stopped", async () => {
    const { feed, requests, spoken } = setup();
    feed.push([reply("Old.")]);
    feed.push(["Behind it."]);
    feed.stop();
    expect(requests[0]!.signal.aborted).toBe(true);
    requests[0]!.resolve("Old, cleaned.");
    await settle();
    expect(spoken).toEqual([]);
    feed.push(["Fresh."]);
    expect(spoken).toEqual([["Fresh."]]);
  });
});
