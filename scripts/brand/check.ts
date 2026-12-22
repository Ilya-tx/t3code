#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone build check.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FILE_PATCHES, KEPT_FILES, KEPT_TEXT, KEPT_VALUES } from "./brand.ts";
import { findLeftovers, normalizeText } from "./rename.ts";

/**
 * Fails when built output still shows the upstream name:
 * `node scripts/brand/check.ts apps/server/dist apps/desktop/dist-electron`
 */
// What kept modules say is expected to reach the build, and nothing else is.
const keptText = normalizeText(
  [
    ...KEPT_FILES.map((file) =>
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../..", file), "utf8"),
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
for (const directory of directories) {
  for (const file of NodeFS.globSync("**/*.{js,cjs,mjs,html,css,json,webmanifest,svg}", {
    cwd: directory,
  })) {
    // The licence list names every project we build on, upstream included.
    if (/third-party-licenses/i.test(file)) continue;
    checked += 1;
    const text = NodeFS.readFileSync(NodePath.join(directory, file), "utf8");
    for (const { segment, before, shown } of findLeftovers(text)) {
      const kept = segment === "T3Code" ? keepValue(before) : keptText.includes(segment);
      if (!kept) leftovers.push(`${NodePath.join(directory, file)}: ${shown}`);
    }
  }
}
if (checked === 0) throw new Error(`Nothing built in ${directories.join(", ") || "(no folder)"}.`);
if (leftovers.length > 0) {
  console.error(leftovers.join("\n"));
  console.error(
    `\n${leftovers.length} places still show the upstream name. See scripts/brand/README.md.`,
  );
  process.exitCode = 1;
} else {
  console.log(`Checked ${checked} built files: only our name shows.`);
}
