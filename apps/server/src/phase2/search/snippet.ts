const MAX_SNIPPET_CHARS = 240;
const LEAD_CHARS = 48;

/** At most 240 characters of `text` around the first query term found in it. */
export const sessionSnippet = (text: string, query: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= MAX_SNIPPET_CHARS) return flat;
  const lowered = flat.toLowerCase();
  const found = query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .map((term) => lowered.indexOf(term))
    .filter((at) => at >= 0);
  const start = Math.max(0, Math.min(...found, flat.length) - LEAD_CHARS);
  const from = found.length === 0 ? 0 : start;
  // toWellFormed: a cut may land inside a surrogate pair.
  const slice = flat.slice(from, from + MAX_SNIPPET_CHARS - 2).toWellFormed();
  const more = from + MAX_SNIPPET_CHARS - 2 < flat.length;
  return `${from > 0 ? "…" : ""}${slice}${more ? "…" : ""}`;
};
