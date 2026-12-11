import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type GuardFile, ThreadId } from "@t3tools/contracts";
import type { GuardCall } from "@t3tools/provider-core/server/guard";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Guard from "./Guard.ts";
import { compileGuard, evaluateGuard, guardSeatForTags } from "./guardEvaluate.ts";

const file: GuardFile = {
  version: 1,
  seats: {
    "front-door": {
      tagPrefix: "front-door:",
      write: "deny",
      writeAllow: ["/system/brain/DECISIONS\\.md$", "^/home/u/system/brain/"],
      commands: {
        maxPerTurn: 3,
        allow: ["^git (status|log|diff|show)\\b", "^ls\\b", "^cat\\b", "^head\\b", "^echo\\b"],
      },
      reason: "Hand this on.",
    },
  },
  rules: [
    { id: "ship-ask", verdict: "ask", reason: "Ask first.", match: { command: "shipit\\s+now" } },
    {
      id: "ship-hard",
      verdict: "deny",
      reason: "Never.",
      match: { command: "shipit\\s+now\\b.*(--hard|\\s-h\\b)" },
    },
    { id: "sudo", verdict: "deny", reason: "No root.", match: { command: "^sudo\\b" } },
    {
      id: "wipe",
      verdict: "deny",
      reason: "No.",
      match: { command: "\\bwipe\\b" },
      unless: { command: "\\bwipe /tmp/scratch\\b" },
    },
    {
      id: "send",
      verdict: "ask",
      reason: "Sending needs the owner.",
      match: { mcpTool: "(send_message|reply)$" },
      unless: { mcpTool: "draft_reply$" },
    },
    {
      id: "board",
      verdict: "deny",
      reason: "Elsewhere.",
      match: { mcpTool: "^mail/board" },
      seats: ["front-door"],
    },
    { id: "keys", verdict: "deny", reason: "Secret.", match: { path: "/\\.ssh/|\\.env$" } },
    {
      id: "contract",
      verdict: "ask",
      reason: "The owner reads it first.",
      match: { writePath: "/contract\\.md$" },
    },
    { id: "etc", verdict: "deny", reason: "System.", match: { writePath: "^/etc/" } },
    {
      id: "both",
      verdict: "deny",
      reason: "Both.",
      match: { tool: "^Fetch$", any: "evil\\.test" },
    },
  ],
};
const guard = compileGuard(file);

const command = (text: string): GuardCall => ({
  kind: "command",
  tool: "Bash",
  command: text,
  raw: { command: text },
});
const write = (...writePaths: ReadonlyArray<string>): GuardCall => ({
  kind: "write",
  tool: "Write",
  cwd: "/home/u/work",
  writePaths,
  raw: {},
});
const mcp = (mcpServer: string, mcpTool: string): GuardCall => ({
  kind: "mcp",
  tool: `mcp__${mcpServer}__${mcpTool}`,
  mcpServer,
  mcpTool,
  raw: {},
});
const read = (path: string): GuardCall => ({ kind: "read", tool: "Read", paths: [path], raw: {} });

const verdict = (call: GuardCall, seat?: string, commandsUsed = 0) => {
  const decision = evaluateGuard({ guard, call, seat, commandsUsed, home: "/home/u" });
  return decision.verdict === "allow" ? "allow" : `${decision.verdict} ${decision.ruleId}`;
};

describe("evaluateGuard", () => {
  it.each<[string, GuardCall, string]>([
    ["nothing matches", command("ls"), "allow"],
    ["ask", command("shipit now"), "ask ship-ask"],
    ["ask about a write", write("/home/u/contract.md"), "ask contract"],
    ["deny beats an earlier ask", command("shipit now --hard"), "deny ship-hard"],
    ["case is ignored", command("SHIPIT NOW"), "ask ship-ask"],
    ["a later segment", command("cd x && sudo y"), "deny sudo"],
    ["a segment after a lone &", command("sleep 1 & sudo y"), "deny sudo"],
    ["a quoted chain", command('ssh host "cd /repo && sudo x"'), "deny sudo"],
    ["a quoted first word", command("'sudo x'"), "deny sudo"],
    ["an anchored pattern elsewhere", command("echo sudo"), "allow"],
    ["unless", command("wipe /tmp/scratch/a"), "allow"],
    ["unless on half a chain", command("wipe /tmp/scratch && wipe /home"), "deny wipe"],
    ["mcp by bare name", mcp("mail", "send_message"), "ask send"],
    ["mcp unless", mcp("mail", "draft_reply"), "allow"],
    ["a rule for another seat", mcp("mail", "board"), "allow"],
    ["a path", read("~/.ssh/id_ed25519"), "deny keys"],
    ["a written path with ..", write("../../../etc/passwd"), "deny etc"],
    [
      "an unnamed target",
      { ...mcp("t3-code", "tool_call"), unresolved: true },
      "ask unknown-target",
    ],
    ["a denied unnamed target", { ...command("sudo x"), unresolved: true }, "deny sudo"],
    ["one of two fields", { kind: "other", tool: "Fetch", raw: { url: "ok.test" } }, "allow"],
    ["both fields", { kind: "other", tool: "Fetch", raw: { url: "evil.test" } }, "deny both"],
  ])("%s", (_name, call, expected) => {
    assert.equal(verdict(call), expected);
  });

  it.each<[string, GuardCall, number, string]>([
    ["a seat's rule", mcp("mail", "board"), 0, "deny board"],
    ["a deny rule before the lock", command("sudo x"), 0, "deny sudo"],
    ["the lock before an ask rule", command("shipit now"), 0, "deny seat:front-door:command"],
    [
      "a write an ask rule also matches",
      write("/home/u/contract.md"),
      0,
      "deny seat:front-door:write",
    ],
    ["an ask rule the lock allows", command("git log shipit now"), 0, "ask ship-ask"],
    [
      "an unnamed target the lock forbids",
      { ...command("npm test"), unresolved: true },
      0,
      "deny seat:front-door:command",
    ],
    [
      "an unnamed target the lock allows",
      { ...mcp("t3-code", "tool_call"), unresolved: true },
      0,
      "ask unknown-target",
    ],
    ["a read", read("/home/u/a"), 0, "allow"],
    ["an MCP call", mcp("t3-code", "delegate_task"), 9, "allow"],
    ["a write", write("/home/u/a"), 0, "deny seat:front-door:write"],
    ["a write nowhere known", write(), 0, "deny seat:front-door:write"],
    ["an allowed write", write("~/Developer/system/brain/DECISIONS.md"), 0, "allow"],
    ["allowed writes", write("~/system/brain/a", "/home/u/system/brain/b"), 0, "allow"],
    [
      "one write outside",
      write("~/system/brain/a", "~/system/tools/b"),
      0,
      "deny seat:front-door:write",
    ],
    ["a write that climbs out", write("~/system/brain/../x"), 0, "deny seat:front-door:write"],
    ["a listed command", command("git log -3"), 2, "allow"],
    ["a fourth command", command("git log -3"), 3, "deny seat:front-door:max-commands"],
    ["an unlisted command", command("npm test"), 0, "deny seat:front-door:command"],
    ["a chain of listed", command("cat a | head"), 0, "allow"],
    ["a chain hiding one", command("ls && rm -rf x"), 0, "deny seat:front-door:command"],
    ["a second line", command("ls\nrm x"), 0, "deny seat:front-door:command"],
    ["a background half", command("ls & rm x"), 0, "deny seat:front-door:command"],
    ["a background command", command("ls & python3 build.py"), 0, "deny seat:front-door:command"],
    ["a joined redirect", command("git status 2>&1"), 0, "deny seat:front-door:command"],
    ["a redirect", command("ls > out"), 0, "deny seat:front-door:command"],
    ["a substitution", command("echo $(rm x)"), 0, "deny seat:front-door:command"],
    ["backticks", command("echo `rm x`"), 0, "deny seat:front-door:command"],
    ["process substitution", command("cat <(rm x)"), 0, "deny seat:front-door:command"],
    ["no text", command(""), 0, "deny seat:front-door:command"],
  ])("locked seat: %s", (_name, call, used, expected) => {
    assert.equal(verdict(call, "front-door", used), expected);
  });

  it("seats a thread by the start of a tag", () => {
    assert.equal(guardSeatForTags(guard, ["x", "front-door:t1"]), "front-door");
    assert.isUndefined(guardSeatForTags(guard, ["my front-door:t1"]));
  });

  it.each<[string, GuardFile]>([
    ["a pattern", { ...file, rules: [{ ...file.rules![0]!, match: { tool: "(" } }] }],
    ["a rule's seat", { ...file, rules: [{ ...file.rules![0]!, seats: ["nobody"] }] }],
  ])("refuses a file with a broken %s", (_name, broken) => {
    assert.throws(() => compileGuard(broken));
  });
});

const threadId = ThreadId.make("thread-1");

/** A guard over its own state directory, with `tags` on the thread it asks about. */
const layerGuard = (tags: ReadonlyArray<string> = []) =>
  Guard.layer.pipe(
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        findThread: () => Effect.succeed({ tags } as never),
      }),
    ),
    Layer.provide(Layer.succeed(HostProcess.Environment, {})),
    Layer.provideMerge(ServerConfig.layerTest("/tmp", { prefix: "t3-guard-" })),
    Layer.provideMerge(NodeServices.layer),
  );

const inState = Effect.fnUntraced(function* (name: string) {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(path.dirname(settingsPath), name);
});
const save = Effect.fnUntraced(function* (text: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.writeFileString(yield* inState("guard.json"), text);
});
const readLog = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const text = yield* fileSystem.readFileString(yield* inState("guard.log.jsonl"));
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
});
const ask = Effect.fnUntraced(function* (call: GuardCall, turn = "run-1") {
  const service = yield* Guard.Guard;
  return yield* service.check({ threadId, provider: "test", call, turn });
});
const denyAll = JSON.stringify({
  version: 1,
  rules: [{ id: "all", verdict: "deny", reason: "No.", match: { tool: "." } }],
} satisfies GuardFile);

describe("Guard", () => {
  it.effect("is inert without a file", () =>
    Effect.gen(function* () {
      const service = yield* Guard.Guard;
      const fileSystem = yield* FileSystem.FileSystem;
      assert.isFalse(yield* service.active);
      assert.deepEqual(yield* ask(command("sudo rm -rf /")), { verdict: "allow" });
      assert.equal(yield* service.instructions(threadId), "");
      assert.isFalse(yield* fileSystem.exists(yield* inState("guard.log.jsonl")));
    }).pipe(Effect.provide(layerGuard(["front-door:x"]))),
  );

  it.effect("picks up a saved, edited and removed file without a restart", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      assert.equal((yield* ask(command("ls"))).verdict, "allow");
      yield* save(denyAll);
      assert.equal((yield* ask(command("ls"))).verdict, "deny");
      yield* save(denyAll.replace('"deny"', '"ask"'));
      yield* fileSystem.utimes(yield* inState("guard.json"), 1_000, 1_000);
      assert.equal((yield* ask(command("ls"))).verdict, "ask");
      yield* fileSystem.remove(yield* inState("guard.json"));
      assert.equal((yield* ask(command("ls"))).verdict, "allow");
    }).pipe(Effect.provide(layerGuard())),
  );

  it.effect.each([
    { name: "not JSON", text: "{" },
    { name: "an unknown field", text: JSON.stringify({ version: 1, rulez: [] }) },
    { name: "a bad pattern", text: denyAll.replace('"."', '"("') },
    { name: "another version", text: JSON.stringify({ version: 2 }) },
  ])("asks about every call when the file is $name", ({ text }) =>
    Effect.gen(function* () {
      yield* save(text);
      const decision = yield* ask(read("/a"));
      assert.equal(decision.verdict, "ask");
      assert.match("reason" in decision ? decision.reason : "", /^guard file is broken: ./);
    }).pipe(Effect.provide(layerGuard())),
  );

  it.effect("counts a seat's commands per turn and logs refusals and answers", () =>
    Effect.gen(function* () {
      const service = yield* Guard.Guard;
      yield* save(JSON.stringify(file));
      for (const _ of [1, 2, 3]) assert.equal((yield* ask(command("ls"))).verdict, "allow");
      assert.equal((yield* ask(command("ls"))).verdict, "deny");
      assert.equal((yield* ask(command("ls"), "run-2")).verdict, "allow");
      const call = command(`git log shipit now ${"x".repeat(400)}`);
      const decision = yield* ask(call, "run-3");
      yield* service.answered({ threadId, provider: "test", call, decision, approved: false });

      const entries = yield* readLog;
      assert.deepEqual(
        entries.map((entry) => `${entry.seat} ${entry.provider} ${entry.ruleId} ${entry.verdict}`),
        [
          "front-door test seat:front-door:max-commands deny",
          "front-door test ship-ask ask",
          "front-door test ship-ask declined",
        ],
      );
      assert.equal(String(entries[1]!.command).length, 200);
    }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect("lets an MCP call that asks through only once it was approved", () =>
    Effect.gen(function* () {
      const service = yield* Guard.Guard;
      yield* save(JSON.stringify(file));
      const reach = (args: unknown) =>
        service.checkMcp({ threadId, server: "mail", tool: "reply", args });
      assert.equal((yield* reach({ a: 1, b: 2 })).verdict, "deny");
      const call = { ...mcp("mail", "reply"), raw: { b: 2, a: 1 } };
      const decision = yield* ask(call);
      yield* service.answered({ threadId, provider: "test", call, decision, approved: true });
      assert.equal((yield* reach({ a: 9 })).verdict, "deny");
      assert.equal((yield* reach({ a: 1, b: 2 })).verdict, "allow");
      yield* TestClock.adjust("11 minutes");
      assert.equal((yield* reach({ a: 1, b: 2 })).verdict, "deny");
    }).pipe(Effect.provide(layerGuard())),
  );

  it.effect("hands out the shared instructions, then the seat's", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const service = yield* Guard.Guard;
      yield* fileSystem.writeFileString(yield* inState("all.md"), "é".repeat(20_000));
      yield* fileSystem.writeFileString(yield* inState("seat.md"), "Seat rules.\n");
      yield* save(
        JSON.stringify({
          ...file,
          instructions: {
            all: yield* inState("all.md"),
            seats: { "front-door": yield* inState("seat.md") },
          },
        }),
      );
      assert.equal(yield* service.instructions(threadId), `${"é".repeat(12_000)}\n\nSeat rules.`);
      yield* fileSystem.remove(yield* inState("all.md"));
      assert.equal(yield* service.instructions(threadId), "Seat rules.");
    }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );
});
