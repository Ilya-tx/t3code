// oxlint-disable effecttsgo/node-builtin-import -- Runs in the bundler, before any app code.
import * as NodeCrypto from "node:crypto";

import { BRAND, KEPT_TEXT, PHRASES } from "./brand.ts";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const phrases = new Map(PHRASES);
const kept = [...KEPT_TEXT].sort((a, b) => b.length - a.length).map(escape);

// Kept text comes first, so it is consumed before the name inside it can match. The product name
// must not run on into an identifier such as `T3Code`, and a URL has no spaces to match.
// The name alone in a sentence is ours too: "T3 sends it again". What belongs to the makers is not,
// nor a path, a key, a type, or the namespace of a script. Built code also has variables called T3.
const MAKERS = "Connect|Tools|Chat|Code|Stack|team|account|relay|feedback";
const NOT_CODE_BEFORE = "(?<!(?:Namespace|let|var|const|class|function|return|typeof|=) )";
const PLAIN = `(?:(?<![\\w@/.:#%=-])|(?<=\\\\n))${NOT_CODE_BEFORE}T3(?! as [\\w$]+ ?[,}])(?=['’]s\\b|[ \\u00a0](?:(?!(?:${MAKERS}|extends|instanceof)\\b)[a-z$]|Server\\b|MCP\\b)|[.,;!?](?:["'\`\\s]|$))`;
// "Managed by T3 Code · v1.2" names this app; the marker "T3 Code · " is followed by a label.
const NOT_A_VERSION = "(?!v(?:[\"'`$]|$))";
const PATTERN = new RegExp(
  `(${kept.join("|")})${NOT_A_VERSION}|(T3[ \\u00a0-]Codes?\\b)|(${[...phrases.keys()].map(escape).join("|")})|(${PLAIN})`,
  "g",
);

const rename = (text: string, plain: string): string =>
  text.replace(PATTERN, (match, keep?: string, name?: string) => {
    if (keep !== undefined) return keep;
    if (name === undefined) return phrases.get(match) ?? plain;
    return name.endsWith("s") ? `${BRAND.name}s` : BRAND.name;
  });

/** `text` with the upstream product name replaced by ours. */
export const renameText = (text: string): string =>
  text.includes("T3") ? rename(text, BRAND.name) : text;

/** Every string in `value`, renamed. */
export function renameDeep<T>(value: T, renameString = renameText): T {
  if (typeof value === "string") return renameString(value) as T;
  if (Array.isArray(value)) return value.map((entry) => renameDeep(entry, renameString)) as T;
  if (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  )
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, renameDeep(entry, renameString)]),
    ) as T;
  return value;
}

/** The key `gt-react` gives a text without values. */
export const messageKey = (text: string): string =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify({ dataFormat: "MESSAGE_TREE", source: text }))
    .digest("hex")
    .slice(0, 16);

const PLAIN_ANYWHERE =
  /(?<![\w@/.])T3(?![\w./@]|[ \u00a0](?:Connect|Tools|Chat|Code|Stack)\b|[ -]?[Tt]eam)/g;

/** The makers' name is left in an English text once ours is in, so it is meant in a translation too. */
const namesMakers = (english: unknown) => /\bT3\b/.test(renameText(JSON.stringify(english ?? "")));

/**
 * Other languages put the name anywhere, so the English text of a key decides whom a "T3" means.
 * A `msg("…")` text is looked up by the hash of its English as built, so it gets that key too.
 */
export function renameTranslations(source: string, english: string): string {
  const texts = JSON.parse(english) as Record<string, unknown>;
  const renamed = Object.entries(JSON.parse(source) as Record<string, unknown>).flatMap(
    ([key, value]) => {
      const before = texts[key];
      const built = renameDeep(before);
      const ours = JSON.stringify(built) !== JSON.stringify(before);
      const entry = renameDeep(value, (text) => {
        if (namesMakers(before)) return rename(text, "T3");
        return ours ? renameText(text).replace(PLAIN_ANYWHERE, BRAND.name) : renameText(text);
      });
      return typeof built === "string" && ours
        ? [
            [key, entry],
            [messageKey(built), entry],
          ]
        : [[key, entry]];
    },
  );
  return JSON.stringify(Object.fromEntries(renamed));
}

/** The renamed translations that keep the makers' name, for the check of a build. */
export function makersTranslations(source: string, english: string): string {
  const texts = JSON.parse(english) as Record<string, unknown>;
  const renamed = JSON.parse(renameTranslations(source, english)) as Record<string, unknown>;
  return JSON.stringify(Object.entries(renamed).filter(([key]) => namesMakers(texts[key])));
}

/** Built and source text compared without quoting, escapes and line breaks. */
export function normalizeText(text: string): string {
  return text
    .replace(/\\u00b7/gi, "·")
    .replace(/\\[nrt]/g, "")
    .replace(/[\s\\]/g, "");
}

export interface Leftover {
  /** Up to twelve characters each side, normalized and cut at the string's ends. */
  readonly segment: string;
  /** The code just before, for a string that is only the name. */
  readonly before: string;
  readonly shown: string;
}

/** Places in built output that still show the upstream name. */
export function findLeftovers(text: string): ReadonlyArray<Leftover> {
  const leftovers: Leftover[] = [];
  for (const match of text.matchAll(PATTERN)) {
    if (match[2] === undefined && match[4] === undefined) continue;
    const end = match.index + match[0].length;
    const before = text.slice(Math.max(0, match.index - 40), match.index);
    const after = text.slice(end, end + 40);
    const head = normalizeText(before.split(/["'`}]/).at(-1)!).slice(-12);
    const tail = normalizeText(after.split(/["'`]|\$\{/)[0]!).slice(0, 12);
    leftovers.push({
      segment: head + normalizeText(match[0]) + tail,
      before,
      shown: (before + match[0] + after).replace(/\s+/g, " "),
    });
  }
  return leftovers;
}
