// oxlint-disable effecttsgo/node-builtin-import -- A bundler plugin, read before any app code.
import * as NodeFS from "node:fs";

import { parseSync } from "vite-plus";

import { BRAND, FILE_PATCHES, KEPT_FILES } from "./brand.ts";
import { renameDeep, renameText, renameTranslations } from "./rename.ts";

const modulePath = (id: string) => id.replace(/[?#].*$/, "").replaceAll("\\", "/");
const TRANSLATION = /^(.*\/i18n\/translations\/)(?!en\.json$)[\w-]+\.json$/;
const THIRD_PARTY = /\/node_modules\/(?!@t3tools\/)/;
const SCRIPT = /\.[cm]?[jt]sx?$/;

type Range = { readonly start: number; readonly end: number };

/** Strings, templates, JSX text and regular expressions, which are matched against such text. */
function textNodes(node: unknown): Range[] {
  if (typeof node !== "object" || node === null) return [];
  if (Array.isArray(node)) return node.flatMap(textNodes);
  const { type, value } = node as Record<string, unknown>;
  const isText =
    type === "TemplateElement" ||
    type === "JSXText" ||
    (type === "Literal" && (typeof value === "string" || "regex" in node));
  return isText ? [node as Range] : Object.values(node).flatMap(textNodes);
}

/** Splits a module: every second part is text or a comment, the parts between are code. */
export function splitModule(path: string, source: string): string[] {
  // A module without a script ending, such as a virtual one, reaches the rename compiled.
  const { program, comments, errors } = parseSync(SCRIPT.test(path) ? path : `${path}.jsx`, source);
  if (errors.length > 0) throw new Error(`brand: cannot read ${path}: ${errors[0]!.message}`);
  const parts: string[] = [];
  let done = 0;
  for (const { start, end } of [...textNodes(program), ...comments].toSorted(
    (a, b) => a.start - b.start,
  )) {
    parts.push(source.slice(done, start), source.slice(start, end));
    done = end;
  }
  return [...parts, source.slice(done)];
}

const codeOf = (path: string, source: string) =>
  splitModule(path, source)
    .filter((_, index) => index % 2 === 0)
    .join("\0");

const scriptsOf = (html: string) => html.match(/<script[\s\S]*?<\/script/gi)?.join("\0");

/** A page or a JSON file renamed, or null for code: some JSON arrives here compiled. */
function renameData(path: string, source: string): string | null {
  const renamed = renameText(source);
  if (path.endsWith(".html")) {
    if (scriptsOf(renamed) === scriptsOf(source)) return renamed;
    throw new Error(`brand: renaming ${path} changed its code.`);
  }
  if (!path.endsWith(".json") || !/^\s*[[{]/.test(source)) return null;
  const values = JSON.stringify(renameDeep(JSON.parse(source), renameText));
  if (JSON.stringify(JSON.parse(renamed)) === values) return renamed;
  throw new Error(`brand: renaming ${path} changed its keys.`);
}

/**
 * A module renamed inside its text only: in code a "T3" can be a variable, as the React compiler
 * names its own. A build that would change code, or holds a module it cannot read, stops here.
 */
export function renameModule(path: string, source: string): string {
  if (renameText(source) === source) return source;
  const data = renameData(path, source);
  if (data !== null) return data;
  const renamed = splitModule(path, source)
    .map((part, index) => (index % 2 === 0 ? part : renameText(part)))
    .join("");
  if (codeOf(path, renamed) !== codeOf(path, source))
    throw new Error(`brand: renaming ${path} changed its code.`);
  return renamed;
}

/**
 * Puts the app's name into a bundle, for Vite and Rolldown alike. Two plugins, because patches
 * must run before every other transform and the name after them: translations are
 * looked up by a hash the translation compiler takes of the upstream English text.
 */
export function brandPlugins() {
  return [
    {
      name: "tx:brand-source",
      enforce: "pre" as const,
      transform: {
        order: "pre" as const,
        handler(source: string, id: string) {
          const path = modulePath(id);
          let code = source;
          for (const patch of FILE_PATCHES) {
            if (!path.endsWith(patch.file) || (patch.buildOnly && process.env.VITEST)) continue;
            if (!code.includes(patch.from))
              throw new Error(`brand: ${patch.file} no longer contains ${patch.from}`);
            code = code.replace(patch.from, () => patch.to);
          }
          const [, translations] = TRANSLATION.exec(path) ?? [];
          if (translations !== undefined) {
            code = renameTranslations(code, NodeFS.readFileSync(`${translations}en.json`, "utf8"));
          }
          return code === source ? null : { code, map: null };
        },
      },
      transformIndexHtml: {
        order: "post" as const,
        handler: (html: string) => renameText(html).replace(`${BRAND.name} (Beta)`, BRAND.name),
      },
    },
    {
      name: "tx:brand-name",
      enforce: "post" as const,
      transform: {
        order: "post" as const,
        handler(source: string, id: string) {
          const path = modulePath(id);
          // Translations are done: a second pass would rename the makers' name they keep.
          if (THIRD_PARTY.test(path) || TRANSLATION.test(path)) return null;
          if (KEPT_FILES.some((file) => path.endsWith(file))) return null;
          const code = renameModule(path, source);
          return code === source ? null : { code, map: null };
        },
      },
    },
  ];
}
