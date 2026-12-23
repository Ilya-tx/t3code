import { checkSpeech, speechCases } from "../../../../packages/shared/test/speechCases";
import { readAloudSpeech } from "@t3tools/shared/read-aloud";
import { READ_ALOUD_PREPARE_MAX_CHARS } from "@t3tools/contracts/liveVoiceReadAloud";
import {
  createSpeechBudget,
  createSpeechTextStream,
  prepareReadAloudText,
} from "@t3tools/shared/readAloud";
import { describe, expect, it } from "vite-plus/test";

import { cleanUpReply } from "./cleanUpReply";
import { createSpeakableFeed, type Utterance } from "./speakableFeed";

async function settle() {
  for (let turn = 0; turn < 50; turn++) await Promise.resolve();
}

// A 21,000-character code dump ahead of the verdict.
const CODE = `\`\`\`ts\n${"const value = 'x';\n".repeat(1_105)}\`\`\``;
const REPLY = `${CODE}\nAll checks passed.`;

/** Speaks one reply through the feed with a fake cleanup endpoint; returns what it heard. */
async function speakWith(outcome: "cleaned" | "skipped" | "failed") {
  const sent: string[] = [];
  const spoken: Utterance[] = [];
  const feed = createSpeakableFeed({
    prepare: (reply) =>
      cleanUpReply(reply, async (text) => {
        sent.push(text);
        if (outcome === "failed") throw new Error("timed out");
        // The server's own fallback only ever sees the text it was sent.
        return outcome === "cleaned"
          ? { text: "All checks passed.", cleaned: true }
          : { text: prepareReadAloudText(text), cleaned: false };
      }),
    speak: (utterance) => spoken.push(utterance),
    skipCodeBlocks: () => true,
  });
  feed.push([
    { messageId: "message", text: REPLY, done: true, whole: true, budget: createSpeechBudget() },
  ]);
  await settle();
  return { sent, spoken };
}

describe("cleanUpReply", () => {
  it("never sends code and keeps the verdict when a code dump leads the reply", async () => {
    expect(CODE.length).toBeGreaterThan(21_000);
    const { sent, spoken } = await speakWith("cleaned");
    expect(sent).toEqual(["[code snippet omitted]\nAll checks passed."]);
    expect(sent[0]!.length).toBeLessThan(READ_ALOUD_PREPARE_MAX_CHARS);
    expect(spoken).toEqual([
      {
        messageId: "message",
        markdown: "All checks passed.",
        from: 0,
        until: "All checks passed.".length,
        shown: REPLY,
      },
    ]);
  });

  // The player then reads the message itself, with the reader's own code-block choice.
  it("reads the whole reply as written when cleanup is skipped", async () => {
    const { spoken } = await speakWith("skipped");
    expect(spoken).toEqual([
      { messageId: "message", markdown: REPLY, from: 0, until: REPLY.length },
    ]);
  });

  it("reads the whole reply as written when cleanup fails", async () => {
    const { spoken } = await speakWith("failed");
    expect(spoken).toEqual([
      { messageId: "message", markdown: REPLY, from: 0, until: REPLY.length },
    ]);
  });

  it("skips the request when nothing but code is left", async () => {
    const calls: string[] = [];
    const reply = "```\nonly code\n```";
    expect(
      await cleanUpReply(reply, async (text) => (calls.push(text), { text, cleaned: true })),
    ).toBeNull();
    expect(calls).toEqual([]);
  });

  it("never forwards fenced code opened on dash or numbered list items and keeps the verdict below", async () => {
    const sent: string[] = [];
    const reply = [
      "- ```ts",
      "  const token = 'client-list-secret';",
      "  ```",
      "1. ```sh",
      "   echo numbered-list-secret",
      "   ```",
      "All checks passed.",
    ].join("\n");
    const result = await cleanUpReply(reply, async (text) => {
      sent.push(text);
      return { text: "All checks passed.", cleaned: true };
    });
    expect(result).toBe("All checks passed.");
    expect(sent).toEqual([
      "- [code snippet omitted]\n1. [code snippet omitted]\nAll checks passed.",
    ]);
  });

  it("never forwards code after 4-space-indented backticks, nested lists, or quotes under nested lists, and preserves prose", async () => {
    const cases = [
      ["```js", "    ```", "CANARY.", "```", "", "Verdict."].join("\n"),
      ["- - ```js", "    CANARY.", "    ```", "", "Verdict."].join("\n"),
      ["- -  > ```js", "     > CANARY.", "     > ```", "", "Verdict."].join("\n"),
      ["123. > ```js", "     > CANARY.", "     > ```", "", "Verdict."].join("\n"),
    ];
    for (const reply of cases) {
      const sent: string[] = [];
      const result = await cleanUpReply(reply, async (text) => {
        sent.push(text);
        return { text: "Verdict.", cleaned: true };
      });
      expect(result).toBe("Verdict.");
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain("CANARY");
      expect(sent[0]).toContain("[code snippet omitted]");
      expect(sent[0]).toContain("Verdict.");
    }

    const taskSent: string[] = [];
    const taskReply = "- [ ] ~~~sale~~~ ends today.\n\nVerdict.";
    await cleanUpReply(taskReply, async (text) => {
      taskSent.push(text);
      return { text: "Sale ends today. Verdict.", cleaned: true };
    });
    expect(taskSent).toEqual([taskReply]);
  });
});

it("P1-1 web excludes HTML code from cleanup and incremental speech", async () => {
  const failures: string[] = [];
  for (const { name, text } of speechCases) {
    const sent: string[] = [];
    await cleanUpReply(text, async (reply) => {
      sent.push(reply);
      return { text: reply, cleaned: false };
    });
    const stream = createSpeechTextStream();
    const sentences: string[] = [];
    const heard: string[] = [];
    const budget = createSpeechBudget();
    const feed = createSpeakableFeed({
      prepare: async () => null,
      skipCodeBlocks: () => true,
      speak: ({ markdown, from, until }) => {
        const speech = readAloudSpeech(markdown, true);
        heard.push(
          [...speech.text]
            .filter((_, i) => {
              const source = speech.sources[i] ?? -1;
              return source >= from && source < until;
            })
            .join(""),
        );
      },
    });
    for (let i = 1; i <= text.length; i++) {
      const prefix = text.slice(0, i);
      sentences.push(...stream.push(prefix));
      feed.push([{ messageId: name, text: prefix, done: false, whole: false, budget }]);
    }
    sentences.push(...stream.finish(text));
    feed.push([{ messageId: name, text, done: true, whole: false, budget }]);
    failures.push(
      ...checkSpeech("request " + name, text, sent.join("")),
      ...checkSpeech("stream " + name, text, sentences.join("")),
      ...checkSpeech("feed " + name, text, heard.join("")),
    );
  }
  expect(failures).toEqual([]);
});
