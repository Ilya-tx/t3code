import { BRAND, KEPT_TEXT, PHRASES } from "./brand.ts";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const phrases = new Map(PHRASES);
const kept = [...KEPT_TEXT].sort((a, b) => b.length - a.length).map(escape);

// Kept text comes first, so it is consumed before the name inside it can match. The product name
// must not run on into an identifier such as `T3Code`, and a URL has no spaces to match.
const PATTERN = new RegExp(
  `(${kept.join("|")})|(T3[ \\u00a0-]Codes?\\b)|(${[...phrases.keys()].map(escape).join("|")})`,
  "g",
);

/** `text` with the upstream product name replaced by ours. */
export function renameText(text: string): string {
  if (!text.includes("T3")) return text;
  return text.replace(PATTERN, (match, keep?: string, name?: string) => {
    if (keep !== undefined) return keep;
    if (name === undefined) return phrases.get(match) ?? match;
    return name.endsWith("s") ? `${BRAND.name}s` : BRAND.name;
  });
}

/** Every string in `value`, renamed. */
export function renameDeep<T>(value: T): T {
  if (typeof value === "string") return renameText(value) as T;
  if (Array.isArray(value)) return value.map((entry) => renameDeep(entry)) as T;
  if (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  )
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, renameDeep(entry)]),
    ) as T;
  return value;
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
    if (match[2] === undefined) continue;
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
