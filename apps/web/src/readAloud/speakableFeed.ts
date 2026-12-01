import { createSpeechTextStream } from "@t3tools/shared/readAloud";

import type { ReadAloudItem } from "./replyTracker";

/**
 * Hands sentences to the speech queue in reply order while whole messages are being cleaned up:
 * anything after a message waits for it. A failed cleanup reads the message as written.
 */
export function createSpeakableFeed(options: {
  /** Speakable prose for one finished message. */
  readonly prepare: (text: string, signal: AbortSignal) => Promise<string>;
  readonly speak: (sentences: ReadonlyArray<string>) => void;
}) {
  let abort = new AbortController();
  let pending = 0;
  let tail: Promise<void> = Promise.resolve();

  const later = (signal: AbortSignal, work: () => Promise<void> | void) => {
    pending++;
    tail = tail
      .then(async () => {
        if (signal.aborted) return;
        try {
          await work();
        } finally {
          if (!signal.aborted) pending--;
        }
      })
      .catch(() => {});
  };

  return {
    push: (items: ReadonlyArray<ReadAloudItem>) => {
      const { signal } = abort;
      let sentences: string[] = [];
      const flush = () => {
        if (sentences.length === 0) return;
        const batch = sentences;
        sentences = [];
        if (pending === 0) options.speak(batch);
        else later(signal, () => options.speak(batch));
      };
      for (const item of items) {
        if (typeof item === "string") {
          sentences.push(item);
          continue;
        }
        flush();
        const spoken = options.prepare(item.reply, signal).catch(() => item.reply);
        later(signal, async () => {
          const text = await spoken;
          if (!signal.aborted)
            options.speak(item.budget.take(createSpeechTextStream().finish(text)));
        });
      }
      flush();
    },
    /** Drops every message still being cleaned up and everything queued behind them. */
    stop: () => {
      abort.abort();
      abort = new AbortController();
      pending = 0;
      tail = Promise.resolve();
    },
  };
}
