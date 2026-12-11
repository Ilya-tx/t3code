import { createSpeechTextStream } from "@t3tools/shared/readAloud";

import type { ReadAloudItem } from "./replyTracker";

/** What live voice hands the player: a reply as written, or prose made to be heard. */
export interface Utterance {
  /** The message it reads; null for sentences that were not handed over as a whole message. */
  readonly messageId: string | null;
  /** Markdown as written when `asWritten`, else plain prose. */
  readonly text: string;
  /** The message exactly as shown, so the player can follow it on screen. */
  readonly asWritten: boolean;
}

/**
 * Hands utterances to the player in reply order while whole messages are being cleaned up:
 * anything after a message waits for it. A failed or skipped cleanup reads the message as written.
 * Each reply's budget caps what is spoken; a message over it is read only up to the cap.
 */
export function createSpeakableFeed(options: {
  /** Speakable prose for one finished message, or null to read it as written. */
  readonly prepare: (text: string, signal: AbortSignal) => Promise<string | null>;
  readonly speak: (utterance: Utterance) => void;
  /** Whether a message is still being cleaned up, so its reply is not over yet. */
  readonly onBusyChange?: (busy: boolean) => void;
}) {
  let abort = new AbortController();
  let pending = 0;
  let tail: Promise<void> = Promise.resolve();
  const setPending = (next: number) => {
    const changed = pending > 0 !== next > 0;
    pending = next;
    if (changed) options.onBusyChange?.(pending > 0);
  };

  const later = (signal: AbortSignal, work: () => Promise<void> | void) => {
    setPending(pending + 1);
    tail = tail
      .then(async () => {
        if (signal.aborted) return;
        try {
          await work();
        } finally {
          if (!signal.aborted) setPending(pending - 1);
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
        const utterance = { messageId: null, text: sentences.join(" "), asWritten: false };
        sentences = [];
        if (pending === 0) options.speak(utterance);
        else later(signal, () => options.speak(utterance));
      };
      for (const item of items) {
        if (typeof item === "string") {
          sentences.push(item);
          continue;
        }
        flush();
        const spoken = options.prepare(item.reply, signal).catch(() => null);
        later(signal, async () => {
          const prose = await spoken;
          if (signal.aborted) return;
          const said = createSpeechTextStream().finish(prose ?? item.reply);
          const allowed = item.budget.take(said);
          if (allowed.length === 0) return;
          options.speak(
            prose === null && allowed.length === said.length
              ? { messageId: item.messageId, text: item.reply, asWritten: true }
              : { messageId: item.messageId, text: allowed.join(" "), asWritten: false },
          );
        });
      }
      flush();
    },
    /** Drops every message still being cleaned up and everything queued behind them. */
    stop: () => {
      abort.abort();
      abort = new AbortController();
      tail = Promise.resolve();
      setPending(0);
    },
    busy: () => pending > 0,
  };
}
