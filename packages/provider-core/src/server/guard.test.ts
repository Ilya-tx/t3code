import { describe, expect, it } from "vite-plus/test";

import {
  guardCommandMaybeWrites,
  guardCommandPrograms,
  guardCommandSegments,
  guardCommandWrites,
} from "./guard.ts";

describe("guardCommandSegments", () => {
  it.each<[string, ReadonlyArray<string>]>([
    ["(sudo rm -rf /)", ["sudo rm -rf /"]],
    ["echo $(sudo rm -rf /)", ["echo", "sudo rm -rf /"]],
    ["echo `sudo rm -rf /`", ["echo", "sudo rm -rf /"]],
    ["wipe /tmp/scratch $(wipe /home)", ["wipe /tmp/scratch", "wipe /home"]],
    ['git commit -m "fix(search): x"', ['git commit -m "fix(search): x']],
  ])("splits %j into segments", (command, segments) => {
    expect(guardCommandSegments(command)).toEqual(segments);
  });
});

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

describe("guardCommandWrites", () => {
  it.each<[string, ReadonlyArray<string>]>([
    ['echo x > ""/etc/passwd', ["/etc/passwd"]],
    ['echo x > "/tmp/my dir/.env"', ["/tmp/my dir/.env"]],
    ["echo x > /etc/'pas'\"sw\"d", ["/etc/passwd"]],
    ["echo x > /tmp/my\\ dir/file.txt", ["/tmp/my dir/file.txt"]],
    ["echo x >& /etc/passwd", ["/etc/passwd"]],
    ["echo x &>/etc/passwd", ["/etc/passwd"]],
    ["echo x &>> /etc/hosts", ["/etc/hosts"]],
    ["echo x >| /etc/hosts", ["/etc/hosts"]],
    ["echo x >&2; echo y 2>&1; echo z >&-", []],
    ['ssh host "echo x > /etc/passwd" && ls', ["/etc/passwd"]],
    ['ssh host "echo x > /etc/passwd" && echo "done"', ["/etc/passwd"]],
    ['sh -c "echo x > /etc/passwd";echo"ok"', ["/etc/passwd"]],
    ['echo "a -> b" && echo secret > /etc/passwd && echo "ok"', ["/etc/passwd", "b"]],
    ["echo \"it's\" > /etc/passwd; echo 'x'", ["/etc/passwd"]],
    ['bash -c "echo x > \\"/etc/passwd\\""', ["/etc/passwd"]],
    ["echo x > /dev/null", []],
  ])("extracts redirect targets from %j", (command, writes) => {
    expect(guardCommandWrites(command)).toEqual(writes);
  });
});

describe("guardCommandMaybeWrites", () => {
  it.each<[string, ReadonlyArray<string>]>([
    ['git log --format="%h -> %s"', ["%s"]],
    ["jq '.count > 0' stats.json > out.json", ["0"]],
    ['git push origin "a > b"', ["b"]],
    ['echo "a > b" > b', []],
    ['sudo bash -c "echo x > /etc/passwd"', []],
  ])("tells text from redirects in %j", (command, maybe) => {
    expect([...guardCommandMaybeWrites(command)]).toEqual(maybe);
  });
});
