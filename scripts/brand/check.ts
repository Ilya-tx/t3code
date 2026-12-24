#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone build check.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FILE_PATCHES, KEPT_FILES, KEPT_TEXT, KEPT_VALUES } from "./brand.ts";
import { findLeftovers, makersTranslations, normalizeText } from "./rename.ts";

/**
 * Fails when built output still shows the upstream name or an unapproved maker host:
 * `node scripts/brand/check.ts apps/server/dist apps/desktop/dist-electron`
 */

const MAKER_HOST_PATTERN =
  /(?<![a-z0-9_-])(?:[a-z0-9-]+\.)*(?:t3\.codes|t3coderelay\.com|t3tools\.com|t3\.chat|t3\.sh|ping\.gg)\b|(?:raw\.githubusercontent\.com|api\.github\.com\/repos|github\.com)\/pingdotgg\b|(?<![a-z0-9_-])pingdotgg\/(?:t3code|audio\.cpp)\b|\bowner\s*(?:===?|:)\s*["'`]pingdotgg["'`]|(?<![a-z0-9_-])(?:[a-z0-9-]+\.)*axiom\.co\b|pk_live_Y2xlcms[A-Za-z0-9]*|registry\.npmjs\.org\/t3\b/gi;

interface MakerHostAllowance {
  /** Matches the snippet surrounding the match. */
  readonly snippet: RegExp;
  /** Why this occurrence cannot make a network request and is intentionally kept. */
  readonly reason: string;
}

const ALLOWED_MAKER_HOSTS: ReadonlyArray<MakerHostAllowance> = [
  {
    snippet: /[`"']https:\/\/app\.t3\.codes(?:\/threads\/)?[`"']/,
    reason: "MAKERS_HOSTED_APP_URL: old chat links are recognised and opened in the app itself.",
  },
  {
    snippet: /snap-shot@t3\.codes/,
    reason:
      "GNOME Shell extension UUID identifier (not a network host); must match the installed extension ID.",
  },
  {
    snippet:
      /repository:\{type:[`"']git[`"'],url:[`"']https:\/\/github\.com\/pingdotgg\/t3code[`"']/,
    reason: "Upstream attribution metadata in apps/server/package.json; never fetched at runtime.",
  },
  {
    snippet: /\bid:[`"']pingdotgg\/audio\.cpp[`"']/,
    reason:
      "Local cache subdirectory name for already-installed audio.cpp files; download URLs are replaced and blocked.",
  },
  {
    snippet:
      /(?:confirm the link on t3\.chat|children:[`"']t3\.chat[`"']|c:[`"']t3\.chat[`"']|9a17753b519411c1[`"']:[`"'][^`"']*t3\.chat)/,
    reason:
      "Static UI copy and i18n entries for the disabled T3 Chat profile page (Clerk never mounts; never rendered or fetched).",
  },
  {
    snippet:
      /(?:support engineer for T3 Code \(https:\/\/github\.com\/pingdotgg\/t3code|raw\.githubusercontent\.com\/pingdotgg\/t3code\/main\/\.github\/triage\/PLAYBOOK\.md|--branch <release-tag>.*github\.com\/pingdotgg\/t3code|the website \(app\.t3\.codes\)|Search existing issues in pingdotgg\/t3code|repos\/pingdotgg\/t3code --jq|github\.com\/pingdotgg\/t3code\/issues\/new\?template=via-triage\.yml|- Repo: https:\/\/github\.com\/pingdotgg\/t3code)/,
    reason:
      "Static prompt template inside the disabled triage module (TriageService, capabilities.triage, and `t3 triage` are all off).",
  },
];

// What kept modules say is expected to reach the build, and nothing else is.
const root = NodePath.join(import.meta.dirname, "../..");
const readSource = (file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");
const keptText = normalizeText(
  [
    ...KEPT_FILES.map(readSource),
    ...NodeFS.globSync("apps/{web,desktop}/src/i18n/translations/*.json", { cwd: root }).map(
      (file) =>
        makersTranslations(
          readSource(file),
          readSource(NodePath.join(NodePath.dirname(file), "en.json")),
        ),
    ),
    ...KEPT_TEXT,
    ...FILE_PATCHES.map((patch) => patch.to),
  ].join("\n"),
);
const valuesLeft = KEPT_VALUES.map(([before, times]) => ({ before, times }));
const keepValue = (before: string) => {
  const kept = valuesLeft.find(
    (value) => value.times > 0 && value.before.test(before.replace(/["'`]$/, "")),
  );
  if (kept) kept.times -= 1;
  return kept !== undefined;
};
const directories = process.argv.slice(2);
let checked = 0;
const leftovers: string[] = [];
const makerHosts: string[] = [];
const brokenPreloads: string[] = [];
let preloads = 0;
for (const directory of directories) {
  for (const file of NodeFS.globSync("**/*.{js,cjs,mjs,html,css,json,webmanifest,svg}", {
    cwd: directory,
  })) {
    // The licence list names every project we build on, upstream included.
    if (/third-party-licenses/i.test(file)) continue;
    checked += 1;
    const text = NodeFS.readFileSync(NodePath.join(directory, file), "utf8");
    // A sandboxed preload can load nothing but Electron. With anything else the window stays empty.
    if (/(^|-)preload\.cjs$/.test(NodePath.basename(file))) {
      preloads += 1;
      for (const [, id] of text.matchAll(/\brequire\(["'`]([^"'`]+)["'`]\)/g)) {
        if (id !== "electron") brokenPreloads.push(`${NodePath.join(directory, file)}: ${id}`);
      }
    }
    for (const { segment, before, shown } of findLeftovers(text)) {
      const kept = segment === "T3Code" ? keepValue(before) : keptText.includes(segment);
      if (!kept) leftovers.push(`${NodePath.join(directory, file)}: ${shown}`);
    }
    for (const match of text.matchAll(MAKER_HOST_PATTERN)) {
      const start = Math.max(0, match.index - 60);
      const end = Math.min(text.length, match.index + match[0].length + 60);
      const snippet = text.slice(start, end).replace(/\s+/g, " ");
      const allowed = ALLOWED_MAKER_HOSTS.some((entry) => entry.snippet.test(snippet));
      if (!allowed) makerHosts.push(`${NodePath.join(directory, file)}: ${snippet}`);
    }
  }
}
if (checked === 0) throw new Error(`Nothing built in ${directories.join(", ") || "(no folder)"}.`);
if (directories.some((directory) => directory.includes("dist-electron")) && preloads === 0) {
  throw new Error("No preload script found, so nothing shows that the window can start.");
}
if (brokenPreloads.length > 0) {
  console.error(brokenPreloads.join("\n"));
  console.error("\nThe window cannot load these. Bundle them in apps/desktop/vite.config.ts.");
  process.exitCode = 1;
}
if (leftovers.length > 0) {
  console.error(leftovers.join("\n"));
  console.error(
    `\n${leftovers.length} places still show the upstream name. See scripts/brand/README.md.`,
  );
  process.exitCode = 1;
}
if (makerHosts.length > 0) {
  console.error(makerHosts.join("\n"));
  console.error(
    `\n${makerHosts.length} places still contain a maker host. Patch in scripts/brand/brand.ts or switch off via MAKERS_SERVICES.`,
  );
  process.exitCode = 1;
}
if (leftovers.length === 0 && makerHosts.length === 0) {
  console.log(`Checked ${checked} built files: only our name shows and no maker hosts remain.`);
}
