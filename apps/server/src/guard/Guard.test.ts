// oxlint-disable effecttsgo/node-builtin-import -- temp fixture path construction uses node:path directly.
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  type GuardFile,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { GuardCall } from "@t3tools/provider-core/server/guard";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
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
    {
      id: "keys",
      verdict: "deny",
      reason: "Secret.",
      match: { path: "/\\.ssh/|\\.env" },
      unless: { path: "\\.env\\.example$" },
    },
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

const links = new Map([
  ["/repo/link/.env.example", "/repo/.env"],
  ["/repo/notes", "/home/u/.ssh/id"],
  ["/home/u/system/brain/link", "/etc/hosts"],
]);
const realPathsOf = ({ paths, writePaths, cwd }: GuardCall) =>
  new Map(
    [...(paths ?? []), ...(writePaths ?? [])].flatMap((path): Array<[string, Array<string>]> => {
      const expanded = path.replace(/^~/u, "/home/u");
      if (!expanded.startsWith("/") && cwd === undefined) return [];
      const absolute = NodePath.resolve(cwd ?? "/", expanded);
      return [[path, [links.get(absolute) ?? absolute]]];
    }),
  );

const verdict = (call: GuardCall, seat?: string, commandsUsed = 0) => {
  const places = { home: "/home/u", realPaths: realPathsOf(call) };
  const decision = evaluateGuard({ guard, call, seat, commandsUsed, places });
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
    ["a path unless", read("/repo/.env.example"), "allow"],
    ["a link named like the excuse", read("/repo/link/.env.example"), "deny keys"],
    ["a link to a path", read("/repo/notes"), "deny keys"],
    ["a path in an MCP call", { ...mcp("x", "open"), paths: ["/repo/.env"] }, "deny keys"],
    ["a written path with ..", write("../../../etc/passwd"), "deny etc"],
    ["a written link", write("~/system/brain/link"), "deny etc"],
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
    [
      "a write from nowhere known",
      { ...write("system/brain/DECISIONS.md"), cwd: undefined },
      0,
      "deny seat:front-door:write",
    ],
    ["a listed command", command("git log -3"), 2, "allow"],
    ["a fourth command", command("git log -3"), 3, "deny seat:front-door:max-commands"],
    ["an unlisted command", command("npm test"), 0, "deny seat:front-door:command"],
    ["a chain of listed", command("cat a | head"), 0, "allow"],
    ["a chain up to the cap", command("ls && cat a | head"), 0, "allow"],
    ["a chain past the cap", command("ls && cat a | head"), 1, "deny seat:front-door:max-commands"],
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
const layerGuard = (tags: ReadonlyArray<string> = [], worktreePath: string | null = null) => {
  const projectId = ProjectId.make("project-1");
  const nowIso = "2026-12-11T00:00:00.000Z";
  const now = DateTime.makeUnsafe(nowIso);
  const layerPersistence = Layer.mergeAll(
    ProjectionStore.layer,
    ProjectStore.layer,
    EventStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
  const layerStores = EventSink.layer.pipe(
    Layer.provideMerge(layerPersistence),
    Layer.provide(NodeCrypto.layer),
  );
  const layerSeeded = Layer.effectDiscard(
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("event:guard-test:project"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: nowIso,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/home/u/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      });
      yield* sink.write({
        commandId: CommandId.make("command:guard-test:thread"),
        events: [
          {
            id: EventId.make("event:guard-test:thread"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              id: threadId,
              projectId,
              title: "Guard test",
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: "claude-opus-5-5",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath,
              createdBy: "user",
              creationSource: "web",
              activeProviderThreadId: null,
              lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
              ...(tags.length > 0 ? { tags: [...tags] } : {}),
            },
          },
        ],
      });
    }),
  ).pipe(Layer.provideMerge(layerStores));
  return Guard.layer.pipe(
    Layer.provideMerge(layerSeeded),
    Layer.provide(Layer.succeed(HostProcess.Environment, {})),
    Layer.provideMerge(ServerConfig.layerTest("/tmp", { prefix: "t3-guard-" })),
    Layer.provideMerge(NodeServices.layer),
  );
};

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

  it.effect("skips folder and run lookups on disabled background commands", () =>
    Effect.gen(function* () {
      const service = yield* Guard.Guard;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      using folder = vi.spyOn(store, "findThread");
      using runs = vi.spyOn(store, "getThreadRecords");
      const args = { command: "git status" };
      yield* ask({
        kind: "mcp",
        tool: "watchdog_run",
        mcpTool: "watchdog_run",
        mcpServer: "t3-code",
        mcpArguments: args,
        raw: args,
      });
      yield* service.checkMcp({ threadId, server: "t3-code", tool: "watchdog_run", args });
      assert.lengthOf(folder.mock.calls, 0);
      assert.lengthOf(runs.mock.calls, 0);
      yield* save(denyAll);
      assert.equal((yield* ask(command("ls"))).verdict, "deny");
      assert.lengthOf(runs.mock.calls, 0);
    }).pipe(Effect.provide(layerGuard())),
  );

  it.effect("keeps a broken-file approval tied to the turn that asked", () =>
    Effect.gen(function* () {
      const service = yield* Guard.Guard;
      yield* save("{");
      const call = read("/repo/file");
      const decision = yield* ask(call, "first");
      assert.equal(decision.verdict, "ask");
      yield* ask(call, "next");
      const stale = yield* service.answered({
        threadId,
        provider: "test",
        call,
        decision,
        approved: true,
      });
      assert.equal(stale.verdict, "deny");
    }).pipe(Effect.provide(layerGuard())),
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
      assert.equal((yield* ask(command("ls; ls"))).verdict, "allow");
      assert.equal((yield* ask(command("ls"))).verdict, "allow");
      assert.equal((yield* ask(command("ls"))).verdict, "deny");
      assert.equal((yield* ask(command("ls"), "run-2")).verdict, "allow");
      const call = command("git log shipit now hunter2 | head");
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
      assert.deepEqual(entries[1]!.programs, ["git", "head"]);
      assert.notMatch(JSON.stringify(entries), /shipit|hunter2/u);
    }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect("gives a turn that follows calls between turns its own count", () =>
    Effect.gen(function* () {
      yield* save(JSON.stringify(file));
      const run = (turn: string | null, text = "ls; ls; ls") =>
        Effect.flatMap(Guard.Guard, (service) =>
          Effect.map(
            service.check({ threadId, provider: "test", call: command(text), turn }),
            (decision) => decision.verdict,
          ),
        );
      for (const turn of ["run-1", null, "run-2", null]) {
        assert.equal(yield* run(turn), "allow");
        assert.equal(yield* run(turn, "ls"), "deny");
      }
    }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect("counts a command that asks once it is approved", () =>
    Effect.gen(function* () {
      const service = yield* Guard.Guard;
      yield* save(JSON.stringify(file));
      const call = command("git log shipit now");
      const answer = Effect.fnUntraced(function* (approved: boolean) {
        const decision = yield* ask(call);
        assert.equal(decision.verdict, "ask");
        return (yield* service.answered({ threadId, provider: "test", call, decision, approved }))
          .verdict;
      });
      for (let times = 0; times < 4; times += 1) assert.equal(yield* answer(false), "deny");
      assert.equal((yield* ask(command("ls; ls"))).verdict, "allow");
      const early = yield* ask(call);
      assert.equal(yield* answer(true), "allow");
      assert.equal((yield* ask(command("ls"))).verdict, "deny");
      const late = yield* service.answered({
        threadId,
        provider: "test",
        call,
        decision: early,
        approved: true,
      });
      assert.equal(late.verdict === "deny" && late.ruleId, "seat:front-door:max-commands");
    }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect("decides an approved call again by the rules of the moment", () =>
    Effect.gen(function* () {
      const service = yield* Guard.Guard;
      yield* save(JSON.stringify(file));
      const call = { ...mcp("mail", "reply"), raw: {} };
      const subject = { threadId, provider: "test", call };
      const reach = Effect.map(
        service.checkMcp({ threadId, server: "mail", tool: "reply", args: {} }),
        (decision) => decision.verdict,
      );
      const decision = yield* ask(call);
      yield* save(denyAll);
      const outcome = yield* service.answered({ ...subject, decision, approved: true });
      assert.deepInclude(outcome, { verdict: "deny", ruleId: "all", reason: "No." });

      yield* save(JSON.stringify(file));
      yield* service.answered({ ...subject, decision, approved: true });
      yield* save(`${JSON.stringify(file)} `);
      assert.equal(yield* reach, "deny");
      yield* service.answered({ ...subject, decision, approved: true });
      assert.equal(yield* reach, "allow");
      assert.deepEqual(
        (yield* readLog).map((entry) => `${entry.ruleId} ${entry.verdict}`),
        ["send ask", "send approved", "all deny", "send approved", "send deny", "send approved"],
      );
    }).pipe(Effect.provide(layerGuard())),
  );

  it.effect("keeps the last good rules through a broken edit", () =>
    Effect.gen(function* () {
      yield* save(denyAll);
      assert.equal((yield* ask(command("ls"))).verdict, "deny");
      yield* save("{");
      const decision = yield* ask(command("ls"));
      assert.equal("ruleId" in decision ? decision.ruleId : "", "all");
      yield* save(denyAll.replace('"all"', '"mended"'));
      const mended = yield* ask(command("ls"));
      assert.equal("ruleId" in mended ? mended.ruleId : "", "mended");
    }).pipe(Effect.provide(layerGuard())),
  );

  it.effect("tests a file where its links lead", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const folder = yield* inState("folder");
      yield* fileSystem.makeDirectory(`${folder}/kept`, { recursive: true });
      yield* fileSystem.makeDirectory(`${folder}/out/deep`, { recursive: true });
      yield* fileSystem.symlink(`${folder}/out/deep`, `${folder}/kept/link`);
      yield* fileSystem.symlink("../out/unborn.md", `${folder}/kept/dangling.md`);
      yield* fileSystem.symlink("loop", `${folder}/kept/loop`);
      yield* fileSystem.makeDirectory(`${folder}/kept/deep`);
      yield* fileSystem.symlink("../kept/deep", `${folder}/out/back`);
      yield* save(
        JSON.stringify({
          version: 1,
          seats: {
            "front-door": { tagPrefix: "front-door:", write: "deny", writeAllow: ["/kept/"] },
          },
        }),
      );
      for (const [path, expected] of [
        ["kept/new/a.md", "allow"],
        ["out/../kept/a.md", "allow"],
        ["kept/link/a.md", "deny"],
        ["kept/link/../a.md", "deny"],
        ["out/back/../a.md", "deny"],
        ["kept/dangling.md", "deny"],
        ["kept/loop/a.md", "deny"],
      ] as const) {
        const decision = yield* ask({ ...write(path), cwd: folder });
        assert.equal(decision.verdict, expected, path);
      }
    }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect("lets an MCP call that asks through once for each approval", () =>
    Effect.gen(function* () {
      const service = yield* Guard.Guard;
      yield* save(JSON.stringify(file));
      const reach = (args: unknown, server = "my-mail") =>
        Effect.map(
          service.checkMcp({ threadId, server, tool: "reply", args }),
          (decision) => decision.verdict,
        );
      const approve = Effect.fnUntraced(function* (call: GuardCall) {
        const decision = yield* ask(call);
        yield* service.answered({ threadId, provider: "test", call, decision, approved: true });
      });
      const call = { ...mcp("my-mail", "reply"), raw: { b: 2, a: 1 } };
      assert.equal(yield* reach({ a: 1, b: 2 }), "deny");
      yield* approve(call);
      assert.equal(yield* reach({ a: 9 }), "deny");
      assert.equal(yield* reach({ a: 1, b: 2 }, "other"), "deny");
      assert.equal(yield* reach({ a: 1, b: 2 }, "my_mail"), "deny");
      assert.equal(yield* reach({ a: 1, b: 2 }), "allow");
      assert.equal(yield* reach({ a: 1, b: 2 }), "deny");
      yield* approve(call);
      yield* approve(call);
      assert.equal(yield* reach({ a: 1, b: 2 }), "allow");
      yield* TestClock.adjust("11 minutes");
      assert.equal(yield* reach({ a: 1, b: 2 }), "deny");
      yield* approve(call);
      yield* save(JSON.stringify(file).replace('"send"', '"other-rule"'));
      assert.equal(yield* reach({ a: 1, b: 2 }), "deny");
    }).pipe(Effect.provide(layerGuard())),
  );

  it.effect.each([
    { args: { path: "/repo/.env" }, worktreePath: null },
    { args: { page: { path: "/repo/.env" } }, worktreePath: null },
    { args: { pages: [{ title: "a" }, { path: "/repo/.env" }] }, worktreePath: null },
    { args: { path: "secret" }, worktreePath: null },
    { args: { path: "../secret" }, worktreePath: "/home/u/project/tree" },
    { args: { path: "secret", cwd: "/home/u/project" }, worktreePath: "/home/u/elsewhere" },
    { args: { path: "secret", cwd: "../project" }, worktreePath: "/home/u/elsewhere" },
    { args: { path: "secret", cwd: "/tmp" }, worktreePath: null },
  ])("tests the files an MCP call's arguments name: $args", ({ args, worktreePath }) =>
    Effect.gen(function* () {
      const service = yield* Guard.Guard;
      yield* save(
        JSON.stringify({
          ...file,
          rules: file.rules!.map((rule) =>
            rule.id === "keys"
              ? { ...rule, match: { path: "\\.env$|^/home/u/project/secret$" } }
              : rule,
          ),
        }),
      );
      const decision = yield* service.checkMcp({
        threadId,
        server: "t3-code",
        tool: "html_preview",
        args,
      });
      assert.equal("ruleId" in decision ? decision.ruleId : "", "keys");
    }).pipe(Effect.provide(layerGuard([], worktreePath))),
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
      const unreadable =
        "The house rules file could not be read. Ask the owner before any send, spend, deploy or delete.";
      assert.equal(yield* service.instructions(threadId), `${unreadable}\n\nSeat rules.`);
    }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect(
    "enforces seat commands, write paths, MCP rules, and safe cwd on t3-code watchdog_run (direct and wrapped)",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const service = yield* Guard.Guard;
        const folder = yield* inState("watchdog-folder");
        yield* fileSystem.makeDirectory(`${folder}/kept`, { recursive: true });
        yield* fileSystem.makeDirectory(`${folder}/out/deep`, { recursive: true });
        yield* fileSystem.symlink(`${folder}/out/deep`, `${folder}/kept/link`);
        const watchdogRules: GuardFile = {
          ...file,
          rules: [
            ...file.rules!,
            { id: "out-write", verdict: "deny", reason: "Out.", match: { writePath: "/out/" } },
          ],
        };
        yield* save(JSON.stringify(watchdogRules));

        const checkDirect = (args: unknown, turn = "run-1") =>
          ask(
            {
              ...mcp("t3-code", "watchdog_run"),
              mcpArguments: args,
              raw: args,
            },
            turn,
          );
        const checkWrapped = (args: unknown, turn = "run-1") =>
          ask(
            {
              ...mcp("t3-code", "tool_call"),
              mcpArguments: { name: "watchdog_run", arguments: args },
              raw: { name: "watchdog_run", arguments: args },
            },
            turn,
          );

        // Seat command allow-list applies to direct and wrapped watchdog_run in check and checkMcp.
        for (const decision of [
          yield* checkDirect({ command: "npm test" }),
          yield* checkWrapped({ command: "npm test" }),
          yield* checkDirect({}),
          yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: { command: "npm test" },
          }),
          yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "tool_call",
            args: { name: "watchdog_run", arguments: { command: "npm test" } },
          }),
          yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: { command: "ls > out.txt" },
          }),
          yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: {},
          }),
        ]) {
          assert.equal(decision.verdict === "deny" && decision.ruleId, "seat:front-door:command");
        }

        // Write-path rules and symlinked cwd apply to redirected command writes.
        for (const decision of [
          yield* checkDirect({ command: "echo ok > /etc/hosts" }),
          yield* checkWrapped({ command: "echo ok > hosts", cwd: "/etc" }),
          yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: { command: "echo ok > hosts", cwd: "/etc" },
          }),
          yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "tool_call",
            args: {
              name: "watchdog_run",
              arguments: { command: "echo ok > ../etc/hosts", cwd: "/tmp" },
            },
          }),
        ]) {
          assert.equal(decision.verdict === "deny" && decision.ruleId, "etc");
        }

        const linked = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: { command: "echo ok > note.txt", cwd: `${folder}/kept/link` },
        });
        assert.equal(linked.verdict === "deny" && linked.ruleId, "out-write");

        // Relative cwd on an unseated thread without a known base must not resolve against "/"
        // and must not excuse a rule whose `unless` requires a resolved real path.
        const unknownThread = ThreadId.make("unknown-thread");
        const unknownCwd = yield* service.checkMcp({
          threadId: unknownThread,
          server: "t3-code",
          tool: "watchdog_run",
          args: { command: "echo ok > hosts", cwd: "etc" },
        });
        assert.equal(unknownCwd.verdict, "allow");
        const unknownUnless = yield* service.checkMcp({
          threadId: unknownThread,
          server: "t3-code",
          tool: "watchdog_run",
          args: { command: "echo ok > .env.example", cwd: "repo" },
        });
        assert.equal(unknownUnless.verdict === "deny" && unknownUnless.ruleId, "keys");

        // Double-wrapped call_mcp_tool -> tool_call -> watchdog_run and t3-code-direct are enforced.
        const doubleWrapped = yield* ask({
          ...mcp("t3-code", "call_mcp_tool"),
          mcpArguments: {
            ServerName: "t3-code",
            ToolName: "tool_call",
            Arguments: { name: "watchdog_run", arguments: { command: "npm test" } },
          },
          raw: {},
        });
        assert.equal(
          doubleWrapped.verdict === "deny" && doubleWrapped.ruleId,
          "seat:front-door:command",
        );
        const directServer = yield* service.checkMcp({
          threadId,
          server: "t3-code-direct",
          tool: "watchdog_run",
          args: { command: "npm test" },
        });
        assert.equal(
          directServer.verdict === "deny" && directServer.ruleId,
          "seat:front-door:command",
        );

        // Third-party tools named watchdog_run or accepting command are not treated as T3 shell commands.
        const thirdPartyDirect = yield* service.checkMcp({
          threadId,
          server: "third-party",
          tool: "watchdog_run",
          args: { command: "npm test > /etc/hosts" },
        });
        assert.equal(thirdPartyDirect.verdict, "allow");
        const thirdPartyUnderscore = yield* service.checkMcp({
          threadId,
          server: "t3_code",
          tool: "watchdog_run",
          args: { command: "npm test > /etc/hosts" },
        });
        assert.equal(thirdPartyUnderscore.verdict, "allow");
        const thirdPartyCheck = yield* ask({
          ...mcp("third-party", "watchdog_run"),
          mcpArguments: { command: "npm test > /etc/hosts" },
          raw: { command: "npm test > /etc/hosts" },
        });
        assert.equal(thirdPartyCheck.verdict, "allow");
        const otherT3Tool = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "delegate_task",
          args: { command: "npm test > /etc/hosts" },
        });
        assert.equal(otherT3Tool.verdict, "allow");
      }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect(
    "enforces per-turn command limits on direct and approved watchdog_run without double counting or silent approval",
    () =>
      Effect.gen(function* () {
        const service = yield* Guard.Guard;
        yield* save(JSON.stringify(file));

        // Direct checkMcp calls (no prior provider hook) count against maxPerTurn.
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: { command: "ls; ls" },
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "tool_call",
            args: { name: "watchdog_run", arguments: { command: "ls" } },
          })).verdict,
          "allow",
        );
        const directOver = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: { command: "ls" },
        });
        assert.equal(
          directOver.verdict === "deny" && directOver.ruleId,
          "seat:front-door:max-commands",
        );

        // Hook check -> allow -> checkMcp in a new turn counts once (no double count).
        const lsArgs = { command: "ls; ls" };
        const lsCall: GuardCall = {
          ...mcp("t3-code", "tool_call"),
          mcpArguments: { name: "watchdog_run", arguments: lsArgs },
          raw: { name: "watchdog_run", arguments: lsArgs },
        };
        assert.equal((yield* ask(lsCall, "run-1")).verdict, "allow");
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: lsArgs,
          })).verdict,
          "allow",
        );

        // Hook check -> ask -> approved -> checkMcp reaches exact cap (3/3) without double count or silent approval.
        const askArgs = { command: "git log shipit now hunter2" };
        const askCall: GuardCall = {
          ...mcp("t3-code", "watchdog_run"),
          mcpArguments: askArgs,
          raw: askArgs,
        };
        const askDecision = yield* ask(askCall, "run-1");
        assert.equal(askDecision.verdict === "ask" && askDecision.ruleId, "ship-ask");

        // Without approval, checkMcp refuses (no silent approval) and does not consume the remaining slot.
        const unapproved = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: askArgs,
        });
        assert.equal(unapproved.verdict === "deny" && unapproved.ruleId, "ship-ask");

        // Declining does not consume the slot either.
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: askCall,
            decision: askDecision,
            approved: false,
          })).verdict,
          "deny",
        );

        // Approving counts the 3rd command once and lets the matching checkMcp through once.
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: askCall,
            decision: askDecision,
            approved: true,
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: askArgs,
          })).verdict,
          "allow",
        );

        // Cap is now full (3/3) for both shell and watchdog_run calls in this turn.
        const fourthBash = yield* ask(command("ls"), "run-1");
        assert.equal(
          fourthBash.verdict === "deny" && fourthBash.ruleId,
          "seat:front-door:max-commands",
        );
        const fourthWatchdog = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: { command: "ls" },
        });
        assert.equal(
          fourthWatchdog.verdict === "deny" && fourthWatchdog.ruleId,
          "seat:front-door:max-commands",
        );

        // A new turn gets a fresh budget, and an interleaved shell command does not break a pending credit.
        const oneArgs = { command: "ls" };
        const oneCall: GuardCall = {
          ...mcp("t3-code", "watchdog_run"),
          mcpArguments: oneArgs,
          raw: oneArgs,
        };
        assert.equal((yield* ask(oneCall, "run-2")).verdict, "allow");
        assert.equal((yield* ask(command("ls; ls"), "run-2")).verdict, "allow");
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: oneArgs,
          })).verdict,
          "allow",
        );
        const replayed = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: oneArgs,
        });
        assert.equal(
          replayed.verdict === "deny" && replayed.ruleId,
          "seat:front-door:max-commands",
        );

        // Log records command programs and never leaks command arguments.
        const entries = yield* readLog;
        assert.notMatch(JSON.stringify(entries), /shipit|hunter2/u);
        assert.isTrue(
          entries.some(
            (entry) =>
              entry.ruleId === "ship-ask" &&
              Array.isArray(entry.programs) &&
              entry.programs[0] === "git",
          ),
        );
      }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect(
    "still matches MCP rules and resolves thread-relative write paths and cwd on watchdog_run",
    () =>
      Effect.gen(function* () {
        const service = yield* Guard.Guard;
        yield* save(
          JSON.stringify({
            ...file,
            rules: [
              ...file.rules!,
              {
                id: "watchdog-mcp-ask",
                verdict: "ask",
                reason: "Approve watchdog_run.",
                match: { mcpTool: "^t3-code/watchdog_run$" },
              },
            ],
          } satisfies GuardFile),
        );

        // Unapproved MCP ask rule refuses in checkMcp, asks in check, and allows once after approval.
        const args = { command: "echo ok" };
        const call: GuardCall = {
          ...mcp("t3-code", "tool_call"),
          mcpArguments: { name: "watchdog_run", arguments: args },
          raw: { name: "watchdog_run", arguments: args },
        };
        const unapproved = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args,
        });
        assert.equal(unapproved.verdict === "deny" && unapproved.ruleId, "watchdog-mcp-ask");

        const asked = yield* ask(call, "run-1");
        assert.equal(asked.verdict === "ask" && asked.ruleId, "watchdog-mcp-ask");
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call,
            decision: asked,
            approved: true,
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args,
          })).verdict,
          "allow",
        );
        // Approval is one-time.
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args,
          })).verdict,
          "deny",
        );

        // Relative writePath resolves against worktreePath and relative cwd (and relative cwd in paths is not double-nested).
        const relativeWrite = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: { command: "echo ok > contract.md", cwd: ".." },
        });
        assert.equal(relativeWrite.verdict === "deny" && relativeWrite.ruleId, "contract");

        const relativeSshCwd = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: { command: "ls", cwd: "../.ssh/keys" },
        });
        assert.equal(relativeSshCwd.verdict === "deny" && relativeSshCwd.ruleId, "keys");

        const relativeSshRedirect = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: { command: "echo ok > id", cwd: "../.ssh" },
        });
        assert.equal(relativeSshRedirect.verdict === "deny" && relativeSshRedirect.ruleId, "keys");
      }).pipe(Effect.provide(layerGuard([], "/home/u/worktree"))),
  );

  it.effect(
    "matches t3-code-direct upstream with internal t3-code without sharing credits or approvals with third-party punctuation variants",
    () =>
      Effect.gen(function* () {
        const service = yield* Guard.Guard;
        yield* save(
          JSON.stringify({
            ...file,
            rules: [
              ...file.rules!,
              {
                id: "watchdog-mcp-ask",
                verdict: "ask",
                reason: "Approve watchdog.",
                match: { mcpTool: "^t3-code/watchdog_run$" },
                unless: { command: "^ls\\b" },
              },
              {
                id: "third-party-watchdog-ask",
                verdict: "ask",
                reason: "Approve third-party watchdog.",
                match: { mcpTool: "watchdog_run$" },
                unless: { mcpTool: "^t3-code/watchdog_run$" },
              },
            ],
          } satisfies GuardFile),
        );

        // t3-code-direct upstream allow -> internal t3-code checkMcp counts once (2/3, not double-counted/denied).
        const directAllowArgs = { command: "ls; ls" };
        const directAllowCall: GuardCall = {
          ...mcp("t3-code-direct", "watchdog_run"),
          mcpArguments: directAllowArgs,
          raw: directAllowArgs,
        };
        assert.equal((yield* ask(directAllowCall, "run-1")).verdict, "allow");
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: directAllowArgs,
          })).verdict,
          "allow",
        );

        // t3-code-direct upstream ask (matching ^t3-code/watchdog_run$) -> approved -> internal t3-code checkMcp succeeds once (3/3).
        const directAskArgs = { command: "echo ok" };
        const directAskCall: GuardCall = {
          ...mcp("t3-code-direct", "watchdog_run"),
          mcpArguments: directAskArgs,
          raw: directAskArgs,
        };
        const directAsked = yield* ask(directAskCall, "run-1");
        assert.equal(directAsked.verdict === "ask" && directAsked.ruleId, "watchdog-mcp-ask");
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: directAskCall,
            decision: directAsked,
            approved: true,
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: directAskArgs,
          })).verdict,
          "allow",
        );
        // Replay is denied and cap (3/3) is reached.
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: directAskArgs,
          })).verdict,
          "deny",
        );

        // Third-party t3_code approval must never authorize internal t3-code (or vice versa).
        const replyArgs = { body: "hi" };
        const thirdPartyReply: GuardCall = {
          ...mcp("t3_code", "reply"),
          mcpArguments: replyArgs,
          raw: replyArgs,
        };
        const thirdPartyAsked = yield* ask(thirdPartyReply, "run-2");
        assert.equal(thirdPartyAsked.verdict === "ask" && thirdPartyAsked.ruleId, "send");
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: thirdPartyReply,
            decision: thirdPartyAsked,
            approved: true,
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "reply",
            args: replyArgs,
          })).verdict,
          "deny",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3_code",
            tool: "reply",
            args: replyArgs,
          })).verdict,
          "allow",
        );

        // Approving internal t3-code-direct reply authorizes t3-code, never t3_code.
        const t3DirectReply: GuardCall = {
          ...mcp("t3-code-direct", "reply"),
          mcpArguments: replyArgs,
          raw: replyArgs,
        };
        const t3DirectAsked = yield* ask(t3DirectReply, "run-2");
        assert.equal(t3DirectAsked.verdict === "ask" && t3DirectAsked.ruleId, "send");
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: t3DirectReply,
            decision: t3DirectAsked,
            approved: true,
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3_code",
            tool: "reply",
            args: replyArgs,
          })).verdict,
          "deny",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "reply",
            args: replyArgs,
          })).verdict,
          "allow",
        );

        // Crediting t3-code watchdog_run must never credit third-party t3_code (nor share approvals).
        const sharedArgs = { command: "ls" };
        assert.equal(
          (yield* ask(
            { ...mcp("t3-code", "watchdog_run"), mcpArguments: sharedArgs, raw: sharedArgs },
            "run-3",
          )).verdict,
          "allow",
        );
        const thirdPartyWatchdog = yield* service.checkMcp({
          threadId,
          server: "t3_code",
          tool: "watchdog_run",
          args: sharedArgs,
        });
        assert.equal(
          thirdPartyWatchdog.verdict === "deny" && thirdPartyWatchdog.ruleId,
          "third-party-watchdog-ask",
        );
      }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect(
    "tracks real active runs so direct checkMcp resets across turns, shares maxPerTurn with provider hooks, and hard-denies replays",
    () =>
      Effect.gen(function* () {
        const service = yield* Guard.Guard;
        const sink = yield* EventSink.EventSinkV2;
        yield* save(JSON.stringify(file));

        const now = DateTime.makeUnsafe("2026-12-11T00:01:00.000Z");
        const setRun = (
          id: string,
          ordinal: number,
          type: "run.created" | "run.updated",
          status: "running" | "waiting" | "completed",
        ) =>
          sink.write({
            commandId: CommandId.make(`cmd:${id}:${status}`),
            events: [
              {
                id: EventId.make(`evt:${id}:${status}`),
                type,
                threadId,
                occurredAt: now,
                payload: {
                  id: RunId.make(id),
                  threadId,
                  ordinal,
                  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("claudeAgent"),
                    model: "claude-opus-5-5",
                  },
                  providerThreadId: null,
                  userMessageId: MessageId.make(`msg:${id}`),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status,
                  requestedAt: now,
                  startedAt: now,
                  completedAt: status === "completed" ? now : null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });

        // Direct-only checkMcp hits maxPerTurn (3/3) in run-1.
        yield* setRun("run-1", 1, "run.created", "running");
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: { command: "ls; ls" },
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: { command: "ls" },
          })).verdict,
          "allow",
        );
        const run1Over = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: { command: "ls" },
        });
        assert.equal(
          run1Over.verdict === "deny" && run1Over.ruleId,
          "seat:front-door:max-commands",
        );

        // Starting run-2 resets the turn budget for direct-only checkMcp (never stuck at turn:null).
        yield* setRun("run-1", 1, "run.updated", "completed");
        yield* setRun("run-2", 2, "run.created", "running");
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: { command: "ls; ls" },
          })).verdict,
          "allow",
        );

        // Moving run-2 to waiting keeps the same run budget instead of resetting mid-run.
        yield* setRun("run-2", 2, "run.updated", "waiting");
        // Provider hook check in the SAME run-2 sees the 2 commands already spent by direct checkMcp.
        const hookOver = yield* ask(command("ls; ls"), "run-2");
        assert.equal(
          hookOver.verdict === "deny" && hookOver.ruleId,
          "seat:front-door:max-commands",
        );
        assert.equal((yield* ask(command("ls"), "run-2")).verdict, "allow");
        const run2Over = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: { command: "ls" },
        });
        assert.equal(
          run2Over.verdict === "deny" && run2Over.ruleId,
          "seat:front-door:max-commands",
        );

        // In run-3, a hard-denied checkMcp call consumes any stale credit so later replay cannot reuse it.
        yield* setRun("run-2", 2, "run.updated", "completed");
        yield* setRun("run-3", 3, "run.created", "running");
        const singleCmd = { command: "ls" };
        assert.equal(
          (yield* ask(
            { ...mcp("t3-code", "watchdog_run"), mcpArguments: singleCmd, raw: singleCmd },
            "run-3",
          )).verdict,
          "allow",
        );
        yield* save(
          JSON.stringify({
            ...file,
            rules: [
              ...file.rules!,
              { id: "deny-ls", verdict: "deny", reason: "Blocked.", match: { command: "^ls$" } },
            ],
          } satisfies GuardFile),
        );
        const hardDenied = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: singleCmd,
        });
        assert.equal(hardDenied.verdict === "deny" && hardDenied.ruleId, "deny-ls");

        // Even if the hard-deny rule is removed with maxPerTurn: 1, replaying cannot reuse the consumed credit.
        yield* save(
          JSON.stringify({
            ...file,
            seats: {
              "front-door": {
                ...file.seats!["front-door"]!,
                commands: {
                  ...file.seats!["front-door"]!.commands,
                  maxPerTurn: 1,
                },
              },
            },
          } satisfies GuardFile),
        );
        const replayedAfterDeny = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: singleCmd,
        });
        assert.equal(
          replayedAfterDeny.verdict === "deny" && replayedAfterDeny.ruleId,
          "seat:front-door:max-commands",
        );
      }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect(
    "preserves command credits across guard reloads, avoids burning budget on malformed commands, and hashes/bounds key state",
    () =>
      Effect.gen(function* () {
        const service = yield* Guard.Guard;
        yield* save(JSON.stringify(file));

        // Harmless guard reload between check and checkMcp must not double-count or falsely deny.
        const pairArgs = { command: "ls; ls" };
        assert.equal(
          (yield* ask(
            { ...mcp("t3-code", "watchdog_run"), mcpArguments: pairArgs, raw: pairArgs },
            "run-1",
          )).verdict,
          "allow",
        );
        yield* save(`${JSON.stringify(file)} `);
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: pairArgs,
          })).verdict,
          "allow",
        );
        assert.equal((yield* ask(command("ls"), "run-1")).verdict, "allow");
        assert.equal((yield* ask(command("ls"), "run-1")).verdict, "deny");

        // Reloading with a lower maxPerTurn still enforces the stricter cap on an in-flight credit.
        assert.equal(
          (yield* ask(
            { ...mcp("t3-code", "watchdog_run"), mcpArguments: pairArgs, raw: pairArgs },
            "run-2",
          )).verdict,
          "allow",
        );
        yield* save(
          JSON.stringify({
            ...file,
            seats: {
              "front-door": {
                ...file.seats!["front-door"]!,
                commands: {
                  ...file.seats!["front-door"]!.commands,
                  maxPerTurn: 1,
                },
              },
            },
          } satisfies GuardFile),
        );
        const stricter = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: pairArgs,
        });
        assert.equal(
          stricter.verdict === "deny" && stricter.ruleId,
          "seat:front-door:max-commands",
        );

        // On a maxPerTurn-only seat (no allowlist), malformed/empty/whitespace commands must not burn budget.
        const capOnly: GuardFile = {
          version: 1,
          seats: {
            "front-door": {
              tagPrefix: "front-door:",
              commands: { maxPerTurn: 2 },
            },
          },
          rules: file.rules!,
        };
        yield* save(JSON.stringify(capOnly));
        for (const malformed of [{}, { command: "" }, { command: "   \n\t " }, { command: 42 }]) {
          yield* ask(
            { ...mcp("t3-code", "watchdog_run"), mcpArguments: malformed, raw: malformed },
            "run-3",
          );
          yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: malformed,
          });
        }
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: { command: "echo one" },
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: { command: "echo two" },
          })).verdict,
          "allow",
        );
        const thirdReal = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: { command: "echo three" },
        });
        assert.equal(
          thirdReal.verdict === "deny" && thirdReal.ruleId,
          "seat:front-door:max-commands",
        );

        // Large argument payloads match via full-content digest regardless of key order and distinguish tail edits.
        const largePad = "x".repeat(64_000);
        const largeCallA = { ...mcp("mail", "reply"), raw: { pad: `${largePad}a`, id: 1 } };
        const largeAsked = yield* ask(largeCallA, "run-4");
        assert.equal(largeAsked.verdict === "ask" && largeAsked.ruleId, "send");
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: largeCallA,
            decision: largeAsked,
            approved: true,
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "mail",
            tool: "reply",
            args: { id: 1, pad: `${largePad}b` },
          })).verdict,
          "deny",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "mail",
            tool: "reply",
            args: { id: 1, pad: `${largePad}a` },
          })).verdict,
          "allow",
        );

        // A hard denial can never be converted into an approval via answered().
        const deniedCall: GuardCall = {
          ...mcp("t3-code", "watchdog_run"),
          mcpArguments: { command: "sudo ls" },
          raw: { command: "sudo ls" },
        };
        const hardDeny = yield* ask(deniedCall, "run-5");
        assert.equal(hardDeny.verdict === "deny" && hardDeny.ruleId, "sudo");
        const answeredDeny = yield* service.answered({
          threadId,
          provider: "test",
          call: deniedCall,
          decision: hardDeny,
          approved: true,
        });
        assert.equal(answeredDeny.verdict === "deny" && answeredDeny.ruleId, "sudo");
      }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect(
    "preserves waiting-run budget across queued followups, normalizes hook turn aliases, and prevents stale approvals across runs or after completion",
    () =>
      Effect.gen(function* () {
        const service = yield* Guard.Guard;
        const sink = yield* EventSink.EventSinkV2;
        const maxOneFile: GuardFile = {
          ...file,
          seats: {
            "front-door": {
              ...file.seats!["front-door"]!,
              commands: {
                ...file.seats!["front-door"]!.commands,
                maxPerTurn: 1,
              },
            },
          },
          rules: [
            ...file.rules!,
            {
              id: "git-status-ask",
              verdict: "ask",
              reason: "Confirm git status.",
              match: { command: "^git status\\b" },
            },
          ],
        };
        yield* save(JSON.stringify(maxOneFile));

        const now = DateTime.makeUnsafe("2026-12-11T00:02:00.000Z");
        let seq = 0;
        const setRun = (
          id: string,
          ordinal: number,
          type: "run.created" | "run.updated",
          status: "queued" | "running" | "waiting" | "completed",
        ) => {
          seq += 1;
          return sink.write({
            commandId: CommandId.make(`cmd:q:${seq}`),
            events: [
              {
                id: EventId.make(`evt:q:${seq}`),
                type,
                threadId,
                occurredAt: now,
                payload: {
                  id: RunId.make(id),
                  threadId,
                  ordinal,
                  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("claudeAgent"),
                    model: "claude-opus-5-5",
                  },
                  providerThreadId: null,
                  userMessageId: MessageId.make(`msg:q:${id}`),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status,
                  requestedAt: now,
                  startedAt: status === "queued" ? null : now,
                  completedAt: status === "completed" ? now : null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });
        };

        // 1. Queued followup while run-1 is waiting must not reset run-1's spent budget or credits.
        yield* setRun("run-1", 1, "run.created", "running");
        const gitStatusCall = command("git status");
        const gitStatusAsked = yield* ask(gitStatusCall, "run-1");
        assert.equal(gitStatusAsked.verdict === "ask" && gitStatusAsked.ruleId, "git-status-ask");
        yield* setRun("run-1", 1, "run.updated", "waiting");
        // Spend the 1 allowed command in run-1 (via watchdog_run hook so a credit is also pending).
        const lsArgs = { command: "ls" };
        const lsWatchdog: GuardCall = {
          ...mcp("t3-code", "watchdog_run"),
          mcpArguments: lsArgs,
          raw: lsArgs,
        };
        assert.equal((yield* ask(lsWatchdog, "run-1")).verdict, "allow");
        // Queue a followup run-2 while run-1 is still waiting (shell.latestRunId shifts to run-2).
        yield* setRun("run-2", 2, "run.created", "queued");

        // Approving the waiting git status must still see 1/1 spent in run-1 and deny.
        const approvedWhileQueued = yield* service.answered({
          threadId,
          provider: "test",
          call: gitStatusCall,
          decision: gitStatusAsked,
          approved: true,
        });
        assert.equal(
          approvedWhileQueued.verdict === "deny" && approvedWhileQueued.ruleId,
          "seat:front-door:max-commands",
        );

        // Matching checkMcp consumes the single pending credit in run-1 and a second call is denied (not reset).
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: lsArgs,
          })).verdict,
          "allow",
        );
        const secondWhileQueued = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: lsArgs,
        });
        assert.equal(
          secondWhileQueued.verdict === "deny" && secondWhileQueued.ruleId,
          "seat:front-door:max-commands",
        );

        // 2. Hook turn alias (e.g. Codex hook.turn_id) normalizes to the authoritative live run ID.
        yield* setRun("run-1", 1, "run.updated", "completed");
        yield* setRun("run-2", 2, "run.updated", "running");
        assert.equal((yield* ask(lsWatchdog, "codex-turn-alias-2")).verdict, "allow");
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: lsArgs,
          })).verdict,
          "allow",
        );
        const aliasOver = yield* ask(command("ls"), "codex-turn-alias-2");
        assert.equal(
          aliasOver.verdict === "deny" && aliasOver.ruleId,
          "seat:front-door:max-commands",
        );
        const internalIdOver = yield* ask(command("ls"), "run-2");
        assert.equal(
          internalIdOver.verdict === "deny" && internalIdOver.ruleId,
          "seat:front-door:max-commands",
        );

        // Reverse order: direct checkMcp spends 1/1 in run-3, then hook with alias must not reset.
        yield* setRun("run-2", 2, "run.updated", "completed");
        yield* setRun("run-3", 3, "run.created", "running");
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: lsArgs,
          })).verdict,
          "allow",
        );
        const hookAliasAfterDirect = yield* ask(command("ls"), "codex-turn-alias-3");
        assert.equal(
          hookAliasAfterDirect.verdict === "deny" && hookAliasAfterDirect.ruleId,
          "seat:front-door:max-commands",
        );

        // 3. Stale approvals cannot transfer to the next run or survive completion / runless waiting.
        const replyArgs = { body: "hi" };
        const replyCall: GuardCall = {
          ...mcp("mail", "reply"),
          mcpArguments: replyArgs,
          raw: replyArgs,
        };
        const replyAskedInRun3 = yield* ask(replyCall, "run-3");
        assert.equal(replyAskedInRun3.verdict === "ask" && replyAskedInRun3.ruleId, "send");
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: replyCall,
            decision: replyAskedInRun3,
            approved: true,
          })).verdict,
          "allow",
        );
        const deferredAskInRun3 = yield* ask(replyCall, "run-3");
        assert.equal(deferredAskInRun3.verdict === "ask" && deferredAskInRun3.ruleId, "send");

        // Completing run-3 and starting run-4 must invalidate both unused approval and stale answered().
        yield* setRun("run-3", 3, "run.updated", "completed");
        yield* setRun("run-4", 4, "run.created", "running");
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
          })).verdict,
          "deny",
        );
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: replyCall,
            decision: deferredAskInRun3,
            approved: true,
          })).verdict,
          "deny",
        );

        // Approval in run-4 must also not survive after run-4 completes into runless waiting.
        const replyAskedInRun4 = yield* ask(replyCall, "run-4");
        assert.equal(replyAskedInRun4.verdict === "ask" && replyAskedInRun4.ruleId, "send");
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: replyCall,
            decision: replyAskedInRun4,
            approved: true,
          })).verdict,
          "allow",
        );
        yield* setRun("run-4", 4, "run.updated", "completed");
        const runlessNodeId = NodeId.make("node:runless-waiting");
        yield* sink.write({
          commandId: CommandId.make("cmd:q:runless-node"),
          events: [
            {
              id: EventId.make("evt:q:runless-node"),
              type: "node.updated",
              threadId,
              nodeId: runlessNodeId,
              driver: ProviderDriverKind.make("claudeAgent"),
              occurredAt: now,
              payload: {
                id: runlessNodeId,
                threadId,
                runId: null,
                rootNodeId: runlessNodeId,
                parentNodeId: null,
                kind: "root_turn",
                status: "waiting",
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
          })).verdict,
          "deny",
        );

        // A fresh ask/approval in the runless waiting turn itself still works.
        const runlessAsked = yield* service.check({
          threadId,
          provider: "test",
          call: replyCall,
          turn: null,
        });
        assert.equal(runlessAsked.verdict === "ask" && runlessAsked.ruleId, "send");
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: replyCall,
            decision: runlessAsked,
            approved: true,
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
          })).verdict,
          "allow",
        );
      }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect(
    "ignores untouched read-only traffic for budget tracking and never silently widens a live budget at capacity",
    () =>
      Effect.gen(function* () {
        const service = yield* Guard.Guard;
        const sink = yield* EventSink.EventSinkV2;
        const maxOneFile: GuardFile = {
          ...file,
          seats: {
            "front-door": {
              ...file.seats!["front-door"]!,
              commands: {
                ...file.seats!["front-door"]!.commands,
                maxPerTurn: 1,
              },
            },
          },
        };
        yield* save(JSON.stringify(maxOneFile));

        // 1. 1,100 unrelated Read-only hooks must never evict a spent active thread.
        assert.equal((yield* ask(command("ls"), "run-1")).verdict, "allow");
        for (let index = 0; index < 1_100; index += 1) {
          const decision = yield* service.check({
            threadId: ThreadId.make(`read-only-${index}`),
            provider: "test",
            call: read("/home/u/work/a.ts"),
            turn: "r",
          });
          assert.equal(decision.verdict, "allow");
        }
        const afterReads = yield* ask(command("ls"), "run-1");
        assert.equal(
          afterReads.verdict === "deny" && afterReads.ruleId,
          "seat:front-door:max-commands",
        );

        // 2. When 1,024 capped threads all hold live spent budgets, traffic refuses truthfully
        //    rather than evicting a spent live budget, and completed runs are reclaimed.
        const projectId = ProjectId.make("project-1");
        const now = DateTime.makeUnsafe("2026-12-11T00:03:00.000Z");
        const seedThreadAndRun = (index: number) => {
          const id = ThreadId.make(`capped-${index}`);
          const runId = RunId.make(`capped-run-${index}`);
          return sink.write({
            commandId: CommandId.make(`cmd:cap:seed:${index}`),
            events: [
              {
                id: EventId.make(`evt:cap:thread:${index}`),
                type: "thread.created",
                threadId: id,
                occurredAt: now,
                payload: {
                  id,
                  projectId,
                  title: `Capped ${index}`,
                  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("claudeAgent"),
                    model: "claude-opus-5-5",
                  },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  createdBy: "user",
                  creationSource: "web",
                  activeProviderThreadId: null,
                  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: null,
                  deletedAt: null,
                  tags: ["front-door:cap"],
                },
              },
              {
                id: EventId.make(`evt:cap:run:${index}`),
                type: "run.created",
                threadId: id,
                occurredAt: now,
                payload: {
                  id: runId,
                  threadId: id,
                  ordinal: 1,
                  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("claudeAgent"),
                    model: "claude-opus-5-5",
                  },
                  providerThreadId: null,
                  userMessageId: MessageId.make(`msg:cap:${index}`),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });
        };

        // thread-1 already holds 1 slot; fill remaining 1,023 slots with live capped threads.
        for (let index = 0; index < 1_024; index += 1) {
          yield* seedThreadAndRun(index);
        }
        for (let index = 0; index < 1_023; index += 1) {
          const decision = yield* service.check({
            threadId: ThreadId.make(`capped-${index}`),
            provider: "test",
            call: command("ls"),
            turn: `capped-run-${index}`,
          });
          assert.equal(decision.verdict, "allow");
        }

        // The 1,025th live capped thread is truthfully refused instead of evicting thread-1.
        const overflow = yield* service.check({
          threadId: ThreadId.make("capped-1023"),
          provider: "test",
          call: command("ls"),
          turn: "capped-run-1023",
        });
        assert.equal(overflow.verdict, "deny");
        const stillCapped = yield* ask(command("ls"), "run-1");
        assert.equal(
          stillCapped.verdict === "deny" && stillCapped.ruleId,
          "seat:front-door:max-commands",
        );

        // Completing capped-0's run frees its slot on demand so capped-1023 succeeds without widening thread-1.
        const completedThread = ThreadId.make("capped-0");
        yield* sink.write({
          commandId: CommandId.make("cmd:cap:complete:0"),
          events: [
            {
              id: EventId.make("evt:cap:complete:0"),
              type: "run.updated",
              threadId: completedThread,
              occurredAt: now,
              payload: {
                id: RunId.make("capped-run-0"),
                threadId: completedThread,
                ordinal: 1,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  model: "claude-opus-5-5",
                },
                providerThreadId: null,
                userMessageId: MessageId.make("msg:cap:0"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        const afterReclaim = yield* service.check({
          threadId: ThreadId.make("capped-1023"),
          provider: "test",
          call: command("ls"),
          turn: "capped-run-1023",
        });
        assert.equal(afterReclaim.verdict, "allow");
        const thread1StillCapped = yield* ask(command("ls"), "run-1");
        assert.equal(
          thread1StillCapped.verdict === "deny" && thread1StillCapped.ruleId,
          "seat:front-door:max-commands",
        );
      }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect(
    "clears stale grants and cached lastGood on config deletion while harmless reload preserves single counting",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const service = yield* Guard.Guard;
        const guardFilePath = yield* inState("guard.json");
        const replyArgs = { body: "secret" };
        const replyCall: GuardCall = {
          ...mcp("mail", "reply"),
          mcpArguments: replyArgs,
          raw: replyArgs,
        };

        // 1. Delete config -> broken replacement must NOT revive lastGood or stale grants.
        yield* save(JSON.stringify(file));
        const asked = yield* ask(replyCall, "run-1");
        assert.equal(asked.verdict === "ask" && asked.ruleId, "send");
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: replyCall,
            decision: asked,
            approved: true,
          })).verdict,
          "allow",
        );

        yield* fileSystem.remove(guardFilePath);
        assert.isFalse(yield* service.active);

        yield* save("{");
        const brokenDecision = yield* ask(read("/home/u/work/a.ts"), "run-1");
        assert.equal(brokenDecision.verdict === "ask" && brokenDecision.ruleId, "guard-file");
        const brokenMcp = yield* service.checkMcp({
          threadId,
          server: "mail",
          tool: "reply",
          args: replyArgs,
        });
        assert.equal(brokenMcp.verdict === "deny" && brokenMcp.ruleId, "guard-file");

        // 2. Delete config -> recreate identical config (even with same mtime) must NOT revive stale grants.
        yield* save(JSON.stringify(file));
        yield* fileSystem.utimes(guardFilePath, 2_000, 2_000);
        const asked2 = yield* ask(replyCall, "run-2");
        assert.equal(asked2.verdict === "ask" && asked2.ruleId, "send");
        assert.equal(
          (yield* service.answered({
            threadId,
            provider: "test",
            call: replyCall,
            decision: asked2,
            approved: true,
          })).verdict,
          "allow",
        );
        yield* fileSystem.remove(guardFilePath);
        assert.equal((yield* ask(command("ls"), "run-2")).verdict, "allow");
        yield* save(JSON.stringify(file));
        yield* fileSystem.utimes(guardFilePath, 2_000, 2_000);
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
          })).verdict,
          "deny",
        );

        // 3. Harmless reload without deletion preserves single counting for in-flight watchdog_run credit.
        const pairArgs = { command: "ls; ls" };
        assert.equal(
          (yield* ask(
            { ...mcp("t3-code", "watchdog_run"), mcpArguments: pairArgs, raw: pairArgs },
            "run-3",
          )).verdict,
          "allow",
        );
        yield* save(`${JSON.stringify(file)} `);
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: pairArgs,
          })).verdict,
          "allow",
        );
        assert.equal((yield* ask(command("ls"), "run-3")).verdict, "allow");
        const fourth = yield* ask(command("ls"), "run-3");
        assert.equal(fourth.verdict === "deny" && fourth.ruleId, "seat:front-door:max-commands");
      }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );

  it.effect(
    "authorizes receipt replay without spending approvals or turn budget while failing closed on drift, revocation, or broken policy",
    () =>
      Effect.gen(function* () {
        const service = yield* Guard.Guard;
        const fileSystem = yield* FileSystem.FileSystem;
        const guardFilePath = yield* inState("guard.json");
        let mtimeSec = 10_000;
        const saveFresh = Effect.fnUntraced(function* (text: string) {
          yield* save(text);
          mtimeSec += 10;
          yield* fileSystem.utimes(guardFilePath, mtimeSec, mtimeSec);
        });

        if (
          service.checkMcpForReceipt === undefined ||
          service.checkMcpReceiptReplay === undefined
        ) {
          assert.fail("Expected Guard to expose receipt replay authorization methods.");
        }
        const checkMcpForReceipt = service.checkMcpForReceipt;
        const checkMcpReceiptReplay = service.checkMcpReceiptReplay;

        const basePolicy: GuardFile = {
          ...file,
          seats: {
            "front-door": {
              ...file.seats!["front-door"]!,
              commands: {
                ...file.seats!["front-door"]!.commands,
                maxPerTurn: 2,
              },
            },
          },
        };
        yield* saveFresh(JSON.stringify(basePolicy));

        // 1. Receipt replay does not charge the per-turn command budget and still succeeds at cap.
        const lsArgs = { command: "ls" };
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: lsArgs,
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* checkMcpReceiptReplay({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: lsArgs,
            receiptKey: "rcpt-watchdog-ls",
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: lsArgs,
          })).verdict,
          "allow",
        );
        const overBudget = yield* service.checkMcp({
          threadId,
          server: "t3-code",
          tool: "watchdog_run",
          args: lsArgs,
        });
        assert.equal(
          overBudget.verdict === "deny" && overBudget.ruleId,
          "seat:front-door:max-commands",
        );
        assert.equal(
          (yield* checkMcpReceiptReplay({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: lsArgs,
            receiptKey: "rcpt-watchdog-ls",
          })).verdict,
          "allow",
        );

        // Receipt replay does not steal a pending hook credit either.
        const pairArgs = { command: "ls; ls" };
        assert.equal(
          (yield* ask(
            { ...mcp("t3-code", "watchdog_run"), mcpArguments: pairArgs, raw: pairArgs },
            "run-credit",
          )).verdict,
          "allow",
        );
        assert.equal(
          (yield* checkMcpReceiptReplay({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: pairArgs,
            receiptKey: "rcpt-watchdog-pair",
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "t3-code",
            tool: "watchdog_run",
            args: pairArgs,
          })).verdict,
          "allow",
        );

        // 2. Previously approved ask allows exact receipt replay under unchanged policy/turn
        //    without allowing a second ordinary call or consuming a newer pending approval.
        const replyArgs = { body: "hello" };
        const replyCall: GuardCall = {
          ...mcp("mail", "reply"),
          mcpArguments: replyArgs,
          raw: replyArgs,
        };
        const approveReply = (turn: string) =>
          Effect.gen(function* () {
            const asked = yield* ask(replyCall, turn);
            assert.equal(asked.verdict === "ask" && asked.ruleId, "send");
            assert.equal(
              (yield* service.answered({
                threadId,
                provider: "test",
                call: replyCall,
                decision: asked,
                approved: true,
              })).verdict,
              "allow",
            );
          });

        yield* approveReply("run-ask-1");
        assert.equal(
          (yield* checkMcpForReceipt({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
            receiptKey: "rcpt-reply-1",
          })).verdict,
          "allow",
        );
        // Ordinary call cannot reuse the one-time approval.
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
          })).verdict,
          "deny",
        );
        // Same receipt replays cleanly while policy and turn remain unchanged.
        assert.equal(
          (yield* checkMcpReceiptReplay({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
            receiptKey: "rcpt-reply-1",
          })).verdict,
          "allow",
        );
        // Unrelated receipt key fails closed.
        assert.equal(
          (yield* checkMcpReceiptReplay({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
            receiptKey: "rcpt-reply-other",
          })).verdict,
          "deny",
        );

        // Grant a second approval for a new call; receipt replay (matching or not) must not consume it.
        yield* approveReply("run-ask-1");
        assert.equal(
          (yield* checkMcpReceiptReplay({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
            receiptKey: "rcpt-reply-1",
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* checkMcpReceiptReplay({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
            receiptKey: "rcpt-reply-unapproved",
          })).verdict,
          "deny",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* service.checkMcp({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
          })).verdict,
          "deny",
        );

        // 3. Turn change invalidates prior ask replay.
        assert.equal((yield* ask(read("/home/u/work/a.ts"), "run-ask-2")).verdict, "allow");
        assert.equal(
          (yield* checkMcpReceiptReplay({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
            receiptKey: "rcpt-reply-1",
          })).verdict,
          "deny",
        );

        // 4. Approval expiry invalidates prior ask replay.
        yield* approveReply("run-ask-2");
        assert.equal(
          (yield* checkMcpForReceipt({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
            receiptKey: "rcpt-reply-exp",
          })).verdict,
          "allow",
        );
        yield* TestClock.adjust("10 minutes");
        assert.equal(
          (yield* checkMcpReceiptReplay({
            threadId,
            server: "mail",
            tool: "reply",
            args: replyArgs,
            receiptKey: "rcpt-reply-exp",
          })).verdict,
          "deny",
        );

        // 5. Newly required ask, revocation (deny), and broken policy (even with lastGood) all deny replay.
        assert.equal(
          (yield* checkMcpForReceipt({
            threadId,
            server: "vault-stdio",
            tool: "read_release_tag",
            args: {},
            receiptKey: "rcpt-vault-allow",
          })).verdict,
          "allow",
        );
        assert.equal(
          (yield* checkMcpReceiptReplay({
            threadId,
            server: "vault-stdio",
            tool: "read_release_tag",
            args: {},
            receiptKey: "rcpt-vault-allow",
          })).verdict,
          "allow",
        );

        yield* saveFresh(
          JSON.stringify({
            ...basePolicy,
            rules: [
              ...basePolicy.rules!,
              {
                id: "vault-newly-ask",
                verdict: "ask",
                reason: "Vault now asks.",
                match: { mcpTool: "^vault-stdio/read_release_tag$" },
              },
            ],
          } satisfies GuardFile),
        );
        const newlyAskReplay = yield* checkMcpReceiptReplay({
          threadId,
          server: "vault-stdio",
          tool: "read_release_tag",
          args: {},
          receiptKey: "rcpt-vault-allow",
        });
        assert.equal(newlyAskReplay.verdict === "deny" && newlyAskReplay.ruleId, "vault-newly-ask");

        yield* saveFresh(
          JSON.stringify({
            ...basePolicy,
            rules: [
              ...basePolicy.rules!,
              {
                id: "vault-revoked",
                verdict: "deny",
                reason: "Vault revoked.",
                match: { mcpTool: "^vault-stdio/read_release_tag$" },
              },
            ],
          } satisfies GuardFile),
        );
        const revokedReplay = yield* checkMcpReceiptReplay({
          threadId,
          server: "vault-stdio",
          tool: "read_release_tag",
          args: {},
          receiptKey: "rcpt-vault-allow",
        });
        assert.equal(revokedReplay.verdict === "deny" && revokedReplay.ruleId, "vault-revoked");

        // Restore allow policy so lastGood allows vault-stdio/read_release_tag, then break the file.
        yield* saveFresh(JSON.stringify(basePolicy));
        assert.equal(
          (yield* checkMcpReceiptReplay({
            threadId,
            server: "vault-stdio",
            tool: "read_release_tag",
            args: {},
            receiptKey: "rcpt-vault-allow",
          })).verdict,
          "allow",
        );
        yield* saveFresh("{");
        const brokenReplay = yield* checkMcpReceiptReplay({
          threadId,
          server: "vault-stdio",
          tool: "read_release_tag",
          args: {},
          receiptKey: "rcpt-vault-allow",
        });
        assert.equal(brokenReplay.verdict === "deny" && brokenReplay.ruleId, "guard-file");
      }).pipe(Effect.provide(layerGuard(["front-door:thread-1"]))),
  );
});
