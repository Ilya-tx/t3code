// oxlint-disable effecttsgo/node-builtin-import -- realpath resolution walks host symlinks directly via node:fs/promises and node:path.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

const MAX_LINKS = 40;
/** What reading a link says about a place that is no link, or does not exist yet. */
const NO_LINK = new Set(["EINVAL", "ENOENT", "ENOTDIR"]);

/**
 * Every link followed, the parts that do not exist yet kept as written; `realpath` answers only
 * for a path that exists.
 */
async function followLinks(start: string): Promise<string | undefined> {
  // Split, not normalised: `link/..` is the parent of where the link leads.
  const partsOf = (text: string) =>
    text.slice(NodePath.parse(text).root.length).split(NodePath.sep);
  const ahead = partsOf(start.replaceAll("/", NodePath.sep)).toReversed();
  let at = NodePath.parse(start).root;
  let links = 0;
  while (ahead.length > 0) {
    const part = ahead.pop()!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      at = NodePath.dirname(at);
      continue;
    }
    const next = NodePath.join(at, part);
    let target: string;
    try {
      target = await NodeFSP.readlink(next);
    } catch (error) {
      if (!NO_LINK.has((error as NodeJS.ErrnoException).code ?? "")) return undefined;
      at = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) return undefined;
    if (NodePath.isAbsolute(target)) at = NodePath.parse(target).root;
    ahead.push(...partsOf(target).toReversed());
  }
  return at;
}

/**
 * Where a path a tool call names really is. Both places for one that steps back out of a link
 * (`link/..`), which a shell and an editor read differently. Empty when it cannot be told.
 */
export async function guardRealPaths(
  path: string,
  cwd: string | undefined,
  home: string,
): Promise<ReadonlyArray<string>> {
  const expanded = expandHomePath(path, home);
  const start =
    NodePath.isAbsolute(expanded) || cwd === undefined
      ? expanded
      : `${cwd}${NodePath.sep}${expanded}`;
  if (!NodePath.isAbsolute(start)) return [];
  const places = new Set([await followLinks(start), await followLinks(NodePath.normalize(start))]);
  const known = [...places].filter((place) => place !== undefined);
  return known.length === places.size ? known : [];
}
