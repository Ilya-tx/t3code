import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

/** Cost cap: spoken characters per reply. After this the rest of the reply stays silent. */
export const READ_ALOUD_MAX_REPLY_CHARS = 3_000;
// The longest sentence handed on in one piece.
const MAX_SENTENCE_CHARS = 500;

const TERMINATORS = ".!?…。！？";
const FULL_WIDTH_TERMINATORS = "。！？";
const CLOSERS = "\"'”’»)]*_~";
// How far an unclosed "[" holds back a sentence while the reply is still being written.
const OPEN_BRACKET_HOLD_CHARS = 300;
const ABBREVIATIONS = new Set(
  "e.g i.e etc vs cf mr mrs ms dr prof sr jr st fig approx incl".split(" "),
);

const QUOTE_PREFIX = /^(?: {0,3}>[ \t]?)+/;
const HEADING_PREFIX = /^ {0,3}#{1,6}(?:[ \t]+|$)/;
const LIST_PREFIX = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const TASK_PREFIX = /^\[[ xX]\][ \t]+/;
const TABLE_DIVIDER = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*(?::?-+:?)?[ \t]*)+$/;
const RULE_LINE = /^(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,}|-+|=+)$/;
const REFERENCE_DEFINITION = /^\[[^\]]+\]:(?:[ \t]|$)/;
// A bold line standing as a section title.
const BOLD_TITLE = /^(\*\*|__)(?:(?!\1).)+\1:?$/;
// A line that so far could still turn out to be a marker, fence, table, heading or comment.
const UNDECIDED_LINE = /^(?:`{1,2}$|```|~|\$$|\$\$|\||#|<!|\[[^\]]*\]:|[-*+_=:.)\d \t]*$)/;

const markdownParser = unified().use(remarkParse).use(remarkGfm).freeze();

const HTML_CODE_CONTENT =
  /<(?:pre|code|script|style|textarea|xmp|listing|samp|kbd)\b|<\?|<!\[CDATA\[|```|~~~/i;
const INLINE_HTML_CODE_OPEN = /^<(pre|code|script|style|textarea|xmp|listing|samp|kbd)\b[^>]*>$/i;
const INLINE_HTML_CODE_PAIR =
  /<(pre|code|script|style|textarea|xmp|listing|samp|kbd)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;

type CodeRange = { readonly start: number; readonly end: number };

function trimmedNodeRange(markdown: string, node: RootContent): CodeRange | null {
  const start = node.position?.start.offset;
  let end = node.position?.end.offset;
  if (start === undefined || end === undefined) return null;
  while (end > start && (markdown[end - 1] === "\n" || markdown[end - 1] === "\r")) end--;
  return end > start ? { start, end } : null;
}

function collectInlineHtmlCodeRanges(children: ReadonlyArray<RootContent>, ranges: CodeRange[]) {
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type === "html") {
      const open = INLINE_HTML_CODE_OPEN.exec(child.value.trim());
      if (open) {
        const tag = open[1]!.toLowerCase();
        const start = child.position?.start.offset;
        let end = child.position?.end.offset;
        const closePattern = new RegExp(`^<\\/${tag}\\s*>$`, "i");
        for (let look = index + 1; look < children.length; look++) {
          const next = children[look]!;
          if (next.position?.end.offset !== undefined) end = next.position.end.offset;
          if (next.type === "html" && closePattern.test(next.value.trim())) {
            index = look;
            break;
          }
        }
        if (start !== undefined && end !== undefined && end > start) {
          ranges.push({ start, end });
        }
        continue;
      }
    }
    if ("children" in child) {
      collectInlineHtmlCodeRanges(child.children as ReadonlyArray<RootContent>, ranges);
    }
  }
}

function codeBlockRanges(
  markdown: string,
  options: { readonly includeAllHtmlBlocks: boolean },
): CodeRange[] {
  if (
    markdown.length === 0 ||
    (!markdown.includes("```") &&
      !markdown.includes("~~~") &&
      !markdown.includes("    ") &&
      !markdown.includes("\t") &&
      !markdown.includes("<"))
  ) {
    return [];
  }
  const tree = markdownParser.parse(markdown);
  const ranges: CodeRange[] = [];
  const visitBlock = (node: Root | RootContent) => {
    if (node.type === "code") {
      const range = trimmedNodeRange(markdown, node);
      if (range) ranges.push(range);
      return;
    }
    if (node.type === "html") {
      if (options.includeAllHtmlBlocks || HTML_CODE_CONTENT.test(node.value)) {
        const range = trimmedNodeRange(markdown, node);
        if (range) ranges.push(range);
      }
      return;
    }
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
      if (options.includeAllHtmlBlocks) {
        collectInlineHtmlCodeRanges(node.children as ReadonlyArray<RootContent>, ranges);
      }
      return;
    }
    if ("children" in node) {
      for (const child of node.children) visitBlock(child);
    }
  };
  visitBlock(tree);
  return ranges;
}

function overlapsCode(ranges: ReadonlyArray<CodeRange>, start: number, end: number): boolean {
  for (const range of ranges) {
    if (range.start >= end) return false;
    if (range.end > start) return true;
  }
  return false;
}

const HAS_WORDS = /[\p{L}\p{N}]/u;

const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

/** Removes Markdown and addresses from one piece of prose, leaving what should be said. */
function cleanProse(raw: string): string {
  return (
    raw
      .replace(/<!--[\s\S]*?-->/g, " ")
      // Inline code stays silent.
      .replace(/(?<![\\`])(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, " ")
      .replace(/!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g, " ")
      .replace(/\[((?:[^[\]]|\[[^[\]]*\])*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
      .replace(/\[\^[^\]]*\]/g, "")
      .replace(/\[([^[\]]+)\]\[[^[\]]*\]/g, "$1")
      .replace(/\[![A-Za-z]+\]/g, " ")
      .replace(/<(?:[a-z][a-z\d+.-]*:[^\s<>]*|[^\s<>@]+@[^\s<>]+)>/gi, " ")
      .replace(INLINE_HTML_CODE_PAIR, " ")
      .replace(/<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/g, " ")
      // The punctuation after an address belongs to the sentence, so it stays.
      .replace(/(?:\b(?:https?|ftp|file):\/\/|\bwww\.)[^\s<>]*[^\s<>.,;:!?'"”’)\]*_~]/gi, " ")
      .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g, (entity) => HTML_ENTITIES[entity] ?? " ")
      .replace(/\\([\\`*_{}[\]()#+\-.!|>~<])/g, "$1")
      .replace(/(?<=\d)\*(?=\d)/g, " times ")
      .replace(/`+|~{2,}|\*+/g, "")
      .replace(/(?<=[\p{L}\p{N}])_+(?=[\p{L}\p{N}])/gu, " ")
      .replace(/_+/g, "")
      .replace(/\|/g, ",")
      .replace(/(?<=^|\s)#+(?=\s|$)/g, "")
      .replace(/\(\s*[,;]?\s*\)|\[\s*\]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/ (?=[,.;:!?)](?:\s|$))/g, "")
      .replace(/[,;:]+(?=[,.;:!?])/g, "")
      .replace(/^[\s,.;:)\]]+(?=\s|[\p{L}\p{N}])/u, "")
      .trim()
  );
}

/** A run-on sentence is split between words. */
function splitLong(sentence: string): string[] {
  const pieces: string[] = [];
  let rest = sentence;
  while (rest.length > MAX_SENTENCE_CHARS) {
    const space = rest.lastIndexOf(" ", MAX_SENTENCE_CHARS);
    const cut = space > 0 ? space : MAX_SENTENCE_CHARS;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) pieces.push(rest);
  return pieces;
}

function isRealPeriod(raw: string, sentenceStart: number, at: number): boolean {
  const before = raw.slice(Math.max(sentenceStart, at - 12), at);
  const word = /[A-Za-z][A-Za-z.]*$/.exec(before)?.[0];
  if (word !== undefined) {
    // Initials ("J. Doe") and common abbreviations do not end a sentence.
    if (/^[A-Z]$/.test(word) || ABBREVIATIONS.has(word.toLowerCase())) return false;
  }
  // "1. Plan" is a number in front of a title.
  return !(at - sentenceStart < 12 && /^\s*\d+$/.test(raw.slice(sentenceStart, at)));
}

/** The index after the bracket that closes the one at `open`, or -1. */
function closingIndex(raw: string, open: number, opener: string, closer: string): number {
  let depth = 0;
  for (let index = open; index < raw.length; index++) {
    const char = raw[index];
    if (char === "\\") index++;
    else if (char === opener) depth++;
    else if (char === closer && --depth === 0) return index + 1;
  }
  return -1;
}

/**
 * Where each finished sentence of `raw` ends. Punctuation inside inline code, links and addresses
 * does not count. Unless `complete`, `raw` may still grow, so its last character proves nothing.
 */
function sentenceEnds(raw: string, complete: boolean): number[] {
  const ends: number[] = [];
  let start = 0;
  let index = 0;
  while (index < raw.length) {
    const char = raw[index]!;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "`") {
      let run = 1;
      while (raw[index + run] === "`") run++;
      const fence = new RegExp(`(?<!\`)\`{${run}}(?!\`)`, "g");
      fence.lastIndex = index + run;
      const close = fence.exec(raw);
      if (close) {
        index = close.index + run;
        continue;
      }
      if (!complete) break;
      index += run;
      continue;
    }
    if (char === "<" && raw.startsWith("<!--", index)) {
      const close = raw.indexOf("-->", index + 4);
      if (close === -1 && !complete) break;
      index = close === -1 ? index + 4 : close + 3;
      continue;
    }
    if (char === "[") {
      const label = closingIndex(raw, index, "[", "]");
      if (label === -1) {
        if (!complete && raw.length - index < OPEN_BRACKET_HOLD_CHARS) break;
        index++;
        continue;
      }
      if (raw[label] !== "(") {
        index = label;
        continue;
      }
      const target = closingIndex(raw, label, "(", ")");
      if (target === -1) {
        if (!complete) break;
        index = label;
        continue;
      }
      index = target;
      continue;
    }
    if (!TERMINATORS.includes(char)) {
      index++;
      continue;
    }
    let end = index + 1;
    while (end < raw.length) {
      const next = raw[end]!;
      if (TERMINATORS.includes(next) || CLOSERS.includes(next)) {
        end++;
        continue;
      }
      const footnote = next === "[" && raw[end + 1] === "^" ? raw.indexOf("]", end) : -1;
      if (footnote === -1) break;
      end = footnote + 1;
    }
    const followed = end < raw.length ? /\s/.test(raw[end]!) : complete;
    if (
      (followed || FULL_WIDTH_TERMINATORS.includes(char)) &&
      (char !== "." || end !== index + 1 || isRealPeriod(raw, start, index))
    ) {
      ends.push(end);
      start = end;
    }
    index = end;
  }
  return ends;
}

export interface SpeechTextStream {
  /** Takes the reply's whole text so far and returns the sentences that became complete. */
  readonly push: (text: string) => string[];
  /** The reply ended: returns every sentence still waiting. Later calls return nothing. */
  readonly finish: (text: string) => string[];
}

/**
 * Turns one Markdown reply into speakable sentences while it streams. It reads each line once;
 * only the unfinished sentence at the end is looked at again.
 */
export function createSpeechTextStream(): SpeechTextStream {
  let lineStart = 0;
  let searchFrom = 0;
  /** Characters of the unfinished line already turned into sentences. */
  let lineConsumed = 0;
  /** Prose from earlier lines whose sentence has not ended. */
  let carry = "";
  let inMath = false;
  let inComment = false;
  let inTable = false;
  let quoted = false;
  let finished = false;
  let out: string[] = [];

  const say = (raw: string) => {
    const spoken = cleanProse(raw);
    if (HAS_WORDS.test(spoken)) out.push(...splitLong(spoken));
  };
  const flush = () => {
    if (carry !== "") say(carry);
    carry = "";
  };

  /** Says the finished sentences of `carry` plus `rest`; returns how much of `rest` they used. */
  const feed = (rest: string, lineComplete: boolean): number => {
    const joined = carry === "" ? rest : `${carry} ${rest}`;
    const offset = joined.length - rest.length;
    let used = 0;
    for (const end of sentenceEnds(joined, lineComplete)) {
      say(joined.slice(used, end));
      used = end;
    }
    if (lineComplete) {
      carry = joined.slice(used).trim();
      return rest.length;
    }
    if (used === 0) return 0;
    carry = used < offset ? joined.slice(used, offset).trim() : "";
    return Math.max(0, used - offset);
  };

  const standalone = (raw: string) => {
    flush();
    feed(raw, true);
    flush();
  };

  const tableRow = (row: string) => {
    const cells = row
      .replace(/(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, " ")
      .split(/(?<!\\)\|/)
      .map(cleanProse)
      .filter((cell) => HAS_WORDS.test(cell));
    flush();
    if (cells.length > 0) out.push(...splitLong(cells.join(", ")));
  };

  /** Strips a line's nested quote, list and task markers, ending the sentence before a new block. */
  const enterBlock = (line: string) => {
    const { body, quoted: isQuote, hasList } = stripContainerPrefix(line);
    if (isQuote !== quoted) flush();
    quoted = isQuote;
    if (hasList) flush();
    return { body };
  };

  const readLine = (
    line: string,
    start: number,
    end: number,
    codeRanges: ReadonlyArray<CodeRange>,
  ) => {
    if (overlapsCode(codeRanges, start, end)) {
      if (inComment && line.includes("-->")) inComment = false;
      flush();
      return;
    }
    if (inMath) {
      if (line.trim().endsWith("$$")) inMath = false;
      return;
    }
    if (inComment) {
      const close = line.indexOf("-->");
      if (close === -1) return;
      inComment = false;
      line = line.slice(close + 3);
    }
    const blank = line.replace(QUOTE_PREFIX, "").trim() === "";
    if (blank) {
      flush();
      inTable = false;
      return;
    }
    const { body } = enterBlock(line);
    const trimmed = body.trim();

    if (trimmed.startsWith("$$")) {
      flush();
      inMath = !(trimmed.length > 3 && trimmed.endsWith("$$"));
      return;
    }
    const comment = trimmed.lastIndexOf("<!--");
    if (comment !== -1 && !trimmed.includes("-->", comment)) {
      standalone(trimmed.slice(0, comment));
      inComment = true;
      return;
    }
    if (TABLE_DIVIDER.test(trimmed) && trimmed.includes("|")) {
      flush();
      inTable = true;
      return;
    }
    if (RULE_LINE.test(trimmed) || REFERENCE_DEFINITION.test(trimmed)) {
      flush();
      return;
    }
    if (trimmed.startsWith("|") || (inTable && trimmed.includes("|"))) {
      tableRow(trimmed);
      return;
    }
    inTable = false;
    const heading = HEADING_PREFIX.exec(body);
    if (heading) {
      standalone(body.slice(heading[0].length).replace(/[ \t]+#+[ \t]*$/, ""));
      return;
    }
    if (BOLD_TITLE.test(trimmed)) {
      standalone(trimmed);
      return;
    }
    feed(trimmed, true);
  };

  /** Releases sentences from the line still being written, once it is surely prose. */
  const readPartialLine = (
    line: string,
    start: number,
    end: number,
    codeRanges: ReadonlyArray<CodeRange>,
  ) => {
    if (inMath || inComment || overlapsCode(codeRanges, start, end)) return;
    if (lineConsumed > 0) {
      lineConsumed += feed(line.slice(lineConsumed), false);
      return;
    }
    const unquoted = line.replace(QUOTE_PREFIX, "");
    if (/^[ \t]*$/.test(unquoted)) return;
    if (/^[ \t]*[-*+_=.)\d]*[ \t]*$/.test(unquoted) || /^ {0,3}>?$/.test(line)) return;
    const { body } = enterBlock(line);
    const content = body.trimStart();
    if (HEADING_PREFIX.test(content) || content.startsWith("|")) {
      flush();
      return;
    }
    if (UNDECIDED_LINE.test(content) || inTable) return;
    const prefix = line.length - content.length;
    const used = feed(content, false);
    if (used > 0) lineConsumed = prefix + used;
  };

  const advance = (text: string, codeRanges: ReadonlyArray<CodeRange>) => {
    for (;;) {
      const newline = text.indexOf("\n", Math.max(searchFrom, lineStart));
      if (newline === -1) break;
      const line = text.slice(lineStart, newline).replace(/\r$/, "");
      if (lineConsumed > 0) feed(line.slice(lineConsumed).trim(), true);
      else readLine(line, lineStart, newline, codeRanges);
      lineStart = newline + 1;
      lineConsumed = 0;
    }
    searchFrom = text.length;
  };

  const take = () => {
    const sentences = out;
    out = [];
    return sentences;
  };

  return {
    push: (text) => {
      if (finished) return [];
      const codeRanges = codeBlockRanges(text, { includeAllHtmlBlocks: false });
      advance(text, codeRanges);
      if (lineStart < text.length) {
        readPartialLine(text.slice(lineStart), lineStart, text.length, codeRanges);
      }
      return take();
    },
    finish: (text) => {
      if (finished) return [];
      finished = true;
      const codeRanges = codeBlockRanges(text, { includeAllHtmlBlocks: false });
      advance(text, codeRanges);
      if (lineStart < text.length) {
        const line = text.slice(lineStart).replace(/\r$/, "");
        if (lineConsumed > 0) feed(line.slice(lineConsumed).trim(), true);
        else readLine(line, lineStart, text.length, codeRanges);
      }
      flush();
      return take();
    },
  };
}

/** One reply's share of the cost cap, shared by all the messages of that reply. */
export function createSpeechBudget(limit: number = READ_ALOUD_MAX_REPLY_CHARS) {
  let used = 0;
  let spent = false;
  return {
    /** The leading sentences that still fit. The first one that does not ends the reply. */
    take: (sentences: ReadonlyArray<string>): string[] => {
      const allowed: string[] = [];
      for (const sentence of sentences) {
        spent ||= used + sentence.length > limit;
        if (spent) break;
        used += sentence.length;
        allowed.push(sentence);
      }
      return allowed;
    },
  };
}

/**
 * The whole of a finished Markdown reply as plain speakable text, one sentence per paragraph so
 * splitting it again keeps the same sentences.
 */
export function prepareReadAloudText(markdown: string): string {
  return createSpeechTextStream().finish(markdown).join("\n\n");
}

export const OMITTED_CODE_PLACEHOLDER = "[code snippet omitted]";

/**
 * Strips leading quote, list, and task container markers, returning the preserved prefix, the
 * remaining line body, and whether the line was inside a blockquote.
 */
function stripContainerPrefix(line: string): {
  readonly body: string;
  readonly quoted: boolean;
  readonly hasList: boolean;
} {
  let index = 0;
  let quoted = false;
  let hasList = false;
  for (;;) {
    const rest = line.slice(index);
    const quote = QUOTE_PREFIX.exec(rest);
    if (quote) {
      index += quote[0].length;
      quoted = true;
      continue;
    }
    if (!RULE_LINE.test(rest.trim())) {
      const list = LIST_PREFIX.exec(rest);
      if (list) {
        index += list[0].length;
        hasList = true;
        const task = TASK_PREFIX.exec(line.slice(index));
        if (task) index += task[0].length;
        continue;
      }
    }
    break;
  }
  return { body: line.slice(index), quoted, hasList };
}

/**
 * The reply with each code block (fenced or indented, including inside quotes or nested lists)
 * replaced by a short placeholder, so code and anything secret in it never reaches a cleanup model
 * nor crowds the prose out of its limit. Parsed with CommonMark + GFM mdast so fence boundaries
 * match Markdown rendering.
 */
export function omitCodeBlocks(markdown: string): string {
  const ranges = codeBlockRanges(markdown, { includeAllHtmlBlocks: true });
  if (ranges.length === 0) return markdown;
  let out = "";
  let cursor = 0;
  for (const range of ranges) {
    out += markdown.slice(cursor, range.start);
    out += OMITTED_CODE_PLACEHOLDER;
    cursor = range.end;
  }
  out += markdown.slice(cursor);
  return out;
}
