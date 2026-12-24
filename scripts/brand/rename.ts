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
const PATTERN = new RegExp(
  `(${kept.join("|")})|(T3[ \\u00a0-]Codes?\\b)|(${[...phrases.keys()].map(escape).join("|")})|(${PLAIN})`,
  "g",
);

/** `text` with the upstream product name replaced by ours. */
export function renameText(text: string): string {
  if (!text.includes("T3")) return text;
  return text.replace(PATTERN, (match, keep?: string, name?: string) => {
    if (keep !== undefined) return keep;
    if (name === undefined) return phrases.get(match) ?? BRAND.name;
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

/** The key `gt-react` gives a text without values. */
export const messageKey = (text: string): string =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify({ dataFormat: "MESSAGE_TREE", source: text }))
    .digest("hex")
    .slice(0, 16);

const MAKERS_TEXT = new RegExp(`T3 (?:${MAKERS})\\b`);
const PLAIN_ANYWHERE =
  /(?<![\w@/.])T3(?![\w./@]|[ \u00a0](?:Connect|Tools|Chat|Code|Stack)\b|[ -]?[Tt]eam)/g;

/**
 * A translation file renamed. Other languages put the name anywhere, so the English text of a key
 * decides: where it names this app alone, every "T3" of the translation is this app.
 *
 * A `msg("…")` text is looked up while the app runs, by the hash of its English text as built, so
 * a renamed one is listed under that key too.
 */
export function renameTranslations(source: string, english: string): string {
  const texts = JSON.parse(english) as Record<string, unknown>;
  const everywhere = (value: unknown): unknown => {
    if (typeof value === "string") return renameText(value).replace(PLAIN_ANYWHERE, BRAND.name);
    if (Array.isArray(value)) return value.map(everywhere);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, everywhere(entry)]),
    );
  };
  const renamed = Object.entries(JSON.parse(source) as Record<string, unknown>).flatMap(
    ([key, value]) => {
      const text = JSON.stringify(texts[key] ?? "");
      const ours = renameText(text) !== text && !MAKERS_TEXT.test(text.replaceAll("T3 Code", ""));
      const entry = ours ? everywhere(value) : renameDeep(value);
      const before = texts[key];
      const built = typeof before === "string" ? renameText(before) : before;
      return typeof built !== "string" || built === before
        ? [[key, entry]]
        : [
            [key, entry],
            [messageKey(built), entry],
          ];
    },
  );
  return JSON.stringify(Object.fromEntries(renamed));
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
