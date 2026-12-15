import { describe, expect, it } from "vite-plus/test";

import { guardCommandPrograms } from "./guard.ts";

describe("guardCommandPrograms", () => {
  it.each<[string, ReadonlyArray<string>]>([
    ["TOKEN=hunter2 A='b c' curl -H x | jq . && /usr/bin/git log", ["curl", "jq", "/usr/bin/git"]],
    ["TOKEN=hunter2", []],
    ['git commit -m \'a; hunter2\' -m "b | hunter2 $(echo "c; hunter2")"', ["git"]],
    ["echo $(cat a; hunter2) `b; hunter2` ${a:-;hunter2}; ls", ["echo", "ls"]],
    ["echo $'it\\'s; hunter2'; ls # x; hunter2\npwd", ["echo", "ls", "pwd"]],
    ["make 2>&1 & sleep 1 \\\n  2", ["make", "sleep"]],
    ["psql <<EOF | tee out\nhunter2\nEOF", ["psql", "tee"]],
    ["'hunter2' x; $hunter2; (cd a; hunter2)", ["?", "?", "?"]],
    ["ls; echo 'a; hunter2", ["ls", "echo"]],
    ["", []],
  ])("%j", (command, programs) => {
    expect(guardCommandPrograms(command)).toEqual(programs);
  });
});
