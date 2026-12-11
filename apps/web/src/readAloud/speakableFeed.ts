import { readAloudSpeech, type ReadAloudSpeech } from "@t3tools/shared/read-aloud";

import type { ReadAloudItem, SpeechBudget } from "./replyTracker";

/** What live voice hands the player: part of a message as written, or prose made from it. */
export interface Utterance {
  /** The message it reads, as the timeline names it. */
  readonly messageId: string;
  /** What the player reads: the message as written so far, or prose made from it to be heard. */
  readonly markdown: string;
  /** Markdown offset to read from, past what was read before; 0 reads from the top. */
  readonly from: number;
  /** Markdown offset reading stops before: the end of the last sentence that fits. */
  readonly until: number;
  /** The message as shown, when `markdown` is prose made from it. */
  readonly shown?: string;
}

const ADDED = -1;
const SENTENCE_MARK = /[.!?…。！？]/u;
const CLOSING = /["'”’)\]」』）]/u;

/**
 * Where the sentences of `speech` from offset `start` end, as offsets just past each. One is over
 * when more follows it: a space after its mark, or the next line. All of `finished` speech is.
 */
function sentenceEnds(markdown: string, speech: ReadAloudSpeech, start: number, finished: boolean) {
  const { text, sources } = speech;
  const ends: number[] = [];
  for (let index = start; index < text.length; index++) {
    const character = text.charAt(index);
    if (character === "\n") {
      if (index > start) ends.push(index);
      continue;
    }
    // A mark the reply has; the one added to close a line still being written ends nothing.
    if (!SENTENCE_MARK.test(character) || sources[index] === ADDED) continue;
    let end = index + 1;
    while (end < text.length && CLOSING.test(text.charAt(end))) end++;
    const next = text.charAt(end);
    // At the end of what is written so far, the space the reply has after the mark ends it.
    const spaced = next === "" && /\s/u.test(markdown.charAt((sources[end - 1] ?? -2) + 1));
    if (next === " " || spaced || (next !== "" && /[。！？]/u.test(character))) ends.push(end);
  }
  if (finished && ends.at(-1) !== text.length) ends.push(text.length);
  return ends;
}

/**
 * The part of `markdown` from offset `from` to read now: its finished sentences, as many as the
 * reply's budget still allows. Measured as the player speaks it, so the cap holds for what is
 * heard. `part` is null when there is nothing to read yet; `spent` once the budget is used up.
 */
export function readablePart(
  markdown: string,
  from: number,
  finished: boolean,
  budget: SpeechBudget,
  skipCodeBlocks: boolean,
) {
  const speech = readAloudSpeech(markdown, skipCodeBlocks);
  const found = speech.sources.findIndex((source) => source >= from);
  const start = from === 0 ? 0 : found === -1 ? speech.text.length : found;
  let end = start;
  let spent = false;
  for (const at of sentenceEnds(markdown, speech, start, finished)) {
    const sentence = speech.text.slice(end, at).trim();
    if (sentence && budget.take([sentence]).length === 0) {
      spent = true;
      break;
    }
    end = at;
  }
  if (speech.text.slice(start, end).trim() === "") return { part: null, spent };
  // Reading stops where the speech for the rest of the markdown begins.
  const rest = speech.sources.slice(end).find((source) => source !== ADDED);
  return { part: { from, until: rest ?? markdown.length }, spent };
}

/**
 * Hands utterances to the player in reply order while whole messages are being cleaned up:
 * anything after a message waits for it. A message as written is handed on sentence by sentence
 * as it is written; a failed or skipped cleanup reads the message as written. Each reply's budget
 * caps what is spoken; a message over it is read only up to the cap.
 */
export function createSpeakableFeed(options: {
  /** Speakable prose for one finished message, or null to read it as written. */
  readonly prepare: (text: string, signal: AbortSignal) => Promise<string | null>;
  readonly speak: (utterance: Utterance) => void;
  /** Whether the player skips code blocks, so the budget measures what it says. */
  readonly skipCodeBlocks: () => boolean;
  /** Whether a message is still being cleaned up, so its reply is not over yet. */
  readonly onBusyChange?: (busy: boolean) => void;
}) {
  let abort = new AbortController();
  let pending = 0;
  let tail: Promise<void> = Promise.resolve();
  // How far each message being written was handed on; "done" once over or out of budget.
  let handed = new Map<string, number | "done">();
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

  const asWritten = (item: ReadAloudItem, from: number): Utterance | null => {
    const { part, spent } = readablePart(
      item.text,
      from,
      item.done,
      item.budget,
      options.skipCodeBlocks(),
    );
    if (spent || item.done) handed.set(item.messageId, "done");
    else if (part) handed.set(item.messageId, part.until);
    return part && { messageId: item.messageId, markdown: item.text, ...part };
  };

  return {
    push: (items: ReadonlyArray<ReadAloudItem>) => {
      const { signal } = abort;
      for (const item of items) {
        if (!item.whole) {
          const from = handed.get(item.messageId) ?? 0;
          if (from === "done") continue;
          const utterance = asWritten(item, from);
          if (utterance === null) continue;
          if (pending === 0) options.speak(utterance);
          else later(signal, () => options.speak(utterance));
          continue;
        }
        const spoken = options.prepare(item.text, signal).catch(() => null);
        later(signal, async () => {
          const prose = await spoken;
          if (signal.aborted) return;
          if (prose === null) {
            const utterance = asWritten(item, 0);
            if (utterance) options.speak(utterance);
            return;
          }
          const { part } = readablePart(prose, 0, true, item.budget, options.skipCodeBlocks());
          if (part)
            options.speak({
              messageId: item.messageId,
              markdown: prose,
              ...part,
              shown: item.text,
            });
        });
      }
    },
    /** Drops every message still being cleaned up and everything queued behind them. */
    stop: () => {
      abort.abort();
      abort = new AbortController();
      tail = Promise.resolve();
      handed = new Map();
      setPending(0);
    },
    busy: () => pending > 0,
  };
}
