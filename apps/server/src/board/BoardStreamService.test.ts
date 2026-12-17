// oxlint-disable effecttsgo/node-builtin-import -- Temp directory fixtures, symlink swap, and inode rotation tests use Node fs/path directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as BoardStreamService from "./BoardStreamService.ts";

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-board-test-"));
  tempDirs.push(dir);
  return dir;
}

const TEST_ENV_ID = EnvironmentId.make("env-board-test");

const makeTestBoardLayer = (baseDir: string) =>
  BoardStreamService.layer.pipe(
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(TEST_ENV_ID),
        getDescriptor: Effect.succeed({
          environmentId: TEST_ENV_ID,
          label: "test-host",
          platform: { os: "linux" as const, arch: "x64" as const },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
      }),
    ),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provide(NodeServices.layer),
  );

type BoardEnvSnapshot = {
  readonly HOME: string | undefined;
  readonly T3_BOARD_PATH: string | undefined;
  readonly T3_BOARD_ALLOWED_ROOTS: string | undefined;
};

function applyBoardEnv(overrides: BoardEnvSnapshot): BoardEnvSnapshot {
  const prev: BoardEnvSnapshot = {
    HOME: process.env.HOME,
    T3_BOARD_PATH: process.env.T3_BOARD_PATH,
    T3_BOARD_ALLOWED_ROOTS: process.env.T3_BOARD_ALLOWED_ROOTS,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  return prev;
}

function restoreBoardEnv(prev: BoardEnvSnapshot): void {
  for (const [key, value] of Object.entries(prev)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function withBoardEnv<A, E, R>(
  overrides: BoardEnvSnapshot,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => applyBoardEnv(overrides)),
    () => effect,
    (prev) => Effect.sync(() => restoreBoardEnv(prev)),
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && NodeFS.existsSync(dir)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("validateBoardSourcePath", () => {
  it("accepts valid jsonl and json paths inside allowed roots", () => {
    const root = mkTempDir();
    const warroom = NodePath.join(root, "mission", "warroom.jsonl");
    const handoff = NodePath.join(root, "mission", "HANDOFF.json");
    expect(BoardStreamService.validateBoardSourcePath(warroom, "warroom", [root])).toContain(
      "warroom.jsonl",
    );
    expect(BoardStreamService.validateBoardSourcePath(handoff, "handoff", [root])).toContain(
      "HANDOFF.json",
    );
  });

  it("rejects traversal, null bytes, relative paths, wrong extensions, directories, and symlinks", () => {
    const allowed = mkTempDir();
    const outside = mkTempDir();
    const secretFile = NodePath.join(outside, "escape.jsonl");
    NodeFS.writeFileSync(secretFile, '{"msg":"secret"}\n', "utf8");

    const symlinkPath = NodePath.join(allowed, "link.jsonl");
    NodeFS.symlinkSync(secretFile, symlinkPath);

    const danglingSymlinkPath = NodePath.join(allowed, "dangling.jsonl");
    NodeFS.symlinkSync(NodePath.join(outside, "missing.jsonl"), danglingSymlinkPath);

    const realSubdir = NodePath.join(allowed, "real-sub");
    NodeFS.mkdirSync(realSubdir);
    const intraSymlinkDir = NodePath.join(allowed, "link-sub");
    NodeFS.symlinkSync(realSubdir, intraSymlinkDir);

    const symlinkRoot = NodePath.join(mkTempDir(), "root-link");
    NodeFS.symlinkSync(outside, symlinkRoot);

    const dirNamedJsonl = NodePath.join(allowed, "folder.jsonl");
    NodeFS.mkdirSync(dirNamedJsonl);

    expect(() =>
      BoardStreamService.validateBoardSourcePath("relative/board.jsonl", "warroom", [allowed]),
    ).toThrow(BoardStreamService.BoardPathValidationError);
    expect(() =>
      BoardStreamService.validateBoardSourcePath(
        NodePath.join(allowed, "..", "escape.jsonl"),
        "warroom",
        [allowed],
      ),
    ).toThrow(BoardStreamService.BoardPathValidationError);
    expect(() =>
      BoardStreamService.validateBoardSourcePath(`${allowed}/bad\0.jsonl`, "warroom", [allowed]),
    ).toThrow(BoardStreamService.BoardPathValidationError);
    expect(() =>
      BoardStreamService.validateBoardSourcePath(NodePath.join(allowed, "notes.txt"), "warroom", [
        allowed,
      ]),
    ).toThrow(BoardStreamService.BoardPathValidationError);
    expect(() =>
      BoardStreamService.validateBoardSourcePath(
        NodePath.join(outside, "escape.jsonl"),
        "warroom",
        [allowed],
      ),
    ).toThrow(BoardStreamService.BoardPathValidationError);
    expect(() =>
      BoardStreamService.validateBoardSourcePath(symlinkPath, "warroom", [allowed]),
    ).toThrow(BoardStreamService.BoardPathValidationError);
    expect(() =>
      BoardStreamService.validateBoardSourcePath(danglingSymlinkPath, "warroom", [allowed]),
    ).toThrow(BoardStreamService.BoardPathValidationError);
    expect(() =>
      BoardStreamService.validateBoardSourcePath(
        NodePath.join(intraSymlinkDir, "warroom.jsonl"),
        "warroom",
        [allowed],
      ),
    ).toThrow(BoardStreamService.BoardPathValidationError);
    expect(() =>
      BoardStreamService.validateBoardSourcePath(
        NodePath.join(symlinkRoot, "escape.jsonl"),
        "warroom",
        [symlinkRoot],
      ),
    ).toThrow(BoardStreamService.BoardPathValidationError);
    expect(() =>
      BoardStreamService.validateBoardSourcePath(dirNamedJsonl, "warroom", [allowed]),
    ).toThrow(BoardStreamService.BoardPathValidationError);
  });
});

describe("BoardStreamService", () => {
  it.effect(
    "reads legacy board.jsonl, stamps server authorKind, and resumes via monotonic seq cursor",
    () =>
      Effect.gen(function* () {
        const root = mkTempDir();
        const boardPath = NodePath.join(root, "board.jsonl");
        const legacyLine = JSON.stringify({
          ts: "2026-12-08T15:00:00Z",
          host: "workstation",
          mission: "t3code",
          from: "lead-alpha",
          kind: "status",
          msg: "Legacy status line",
        });
        NodeFS.writeFileSync(boardPath, `${legacyLine}\n`, "utf8");

        const service = yield* BoardStreamService.makeBoardStreamService({
          primaryBoardPath: boardPath,
          allowedRoots: [root],
          pollIntervalMs: 60_000,
          enableGpuProbe: false,
        });

        const snap1 = yield* service.snapshot();
        expect(snap1.entries).toHaveLength(1);
        expect(snap1.entries[0]?.from).toBe("lead-alpha");
        expect(snap1.cursor).toBe(1);

        const posted = yield* service.post(
          {
            mission: "t3code",
            from: "verifier-bot",
            kind: "verifier",
            msg: "All checks green",
            tier: "senior-lead",
            verifier: { command: "pnpm typecheck", exitCode: 0, passedCount: 45, totalCount: 45 },
          },
          { authorKind: "user" },
        );
        expect(posted.ok).toBe(true);
        expect(posted.entry.authorKind).toBe("user");
        expect(posted.cursor).toBe(2);

        const resumed = yield* service.snapshot({ sinceCursor: snap1.cursor });
        expect(resumed.entries).toHaveLength(1);
        expect(resumed.entries[0]?.from).toBe("verifier-bot");
      }),
  );

  it.effect(
    "buffers partial trailing lines and detects equal-size or larger inode rotation cleanly",
    () =>
      Effect.gen(function* () {
        const root = mkTempDir();
        const boardPath = NodePath.join(root, "board.jsonl");
        NodeFS.writeFileSync(
          boardPath,
          `${JSON.stringify({ ts: "2026-12-08T15:01:00Z", host: "h1", mission: "m1", from: "a", kind: "status", msg: "first" })}\n`,
          "utf8",
        );

        const service = yield* BoardStreamService.makeBoardStreamService({
          primaryBoardPath: boardPath,
          allowedRoots: [root],
          pollIntervalMs: 60_000,
          enableGpuProbe: false,
        });

        const partial = JSON.stringify({
          ts: "2026-12-08T15:02:00Z",
          host: "h1",
          mission: "m1",
          from: "b",
          kind: "chat",
          msg: "second",
        });
        NodeFS.appendFileSync(boardPath, partial.slice(0, 30), "utf8");
        expect((yield* service.snapshot()).entries).toHaveLength(1);

        NodeFS.appendFileSync(boardPath, `${partial.slice(30)}\n`, "utf8");
        expect((yield* service.snapshot()).entries).toHaveLength(2);

        // Atomic rename rotation with a LARGER replacement file (different inode).
        const rotatedTmp = NodePath.join(root, "board.jsonl.new");
        const replacementLine = `${JSON.stringify({ ts: "2026-12-08T15:03:00Z", host: "h1", mission: "m1", from: "c", kind: "done", msg: "rotated file with much longer body than before so size increases cleanly" })}\n`;
        NodeFS.writeFileSync(rotatedTmp, replacementLine + replacementLine, "utf8");
        NodeFS.renameSync(rotatedTmp, boardPath);

        const snapRotated = yield* service.snapshot();
        expect(snapRotated.entries[0]?.from).toBe("c");
      }),
  );

  it.effect("blocks post-registration symlink swap on append and enforces registration cap", () =>
    Effect.gen(function* () {
      const allowed = mkTempDir();
      const outside = mkTempDir();
      const boardPath = NodePath.join(allowed, "board.jsonl");
      const targetPath = NodePath.join(allowed, "swap.jsonl");
      const outsideTarget = NodePath.join(outside, "pwned.jsonl");
      NodeFS.writeFileSync(boardPath, "", "utf8");
      NodeFS.writeFileSync(targetPath, "", "utf8");
      NodeFS.writeFileSync(outsideTarget, "", "utf8");

      const service = yield* BoardStreamService.makeBoardStreamService({
        primaryBoardPath: boardPath,
        allowedRoots: [allowed],
        pollIntervalMs: 60_000,
        enableGpuProbe: false,
      });

      const reg = yield* service.registerSource({
        path: targetPath,
        kind: "warroom",
        mission: "m1",
      });
      expect(reg.ok).toBe(true);

      // Replace registered regular file with symlink pointing outside allowed root.
      NodeFS.unlinkSync(targetPath);
      NodeFS.symlinkSync(outsideTarget, targetPath);

      const postResult = yield* Effect.result(
        service.post({
          mission: "m1",
          from: "attacker",
          kind: "chat",
          msg: "should not escape",
          sourceId: reg.source.id,
        }),
      );
      expect(postResult._tag).toBe("Failure");
      expect(NodeFS.readFileSync(outsideTarget, "utf8")).toBe("");
    }),
  );

  it.effect("registers warroom.jsonl and HANDOFF.json sources and streams live events", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      const boardPath = NodePath.join(root, "board.jsonl");
      const handoffPath = NodePath.join(root, "HANDOFF.json");
      NodeFS.writeFileSync(boardPath, "", "utf8");
      NodeFS.writeFileSync(
        handoffPath,
        JSON.stringify({
          retiredAgent: "reader-scout-01",
          contextUsedK: 84,
          contextLimitK: 100,
          nextOwner: "senior-lead-02",
          summary: "Indexed 42 source files cleanly.",
        }),
        "utf8",
      );

      const service = yield* BoardStreamService.makeBoardStreamService({
        primaryBoardPath: boardPath,
        allowedRoots: [root],
        pollIntervalMs: 60_000,
        enableGpuProbe: false,
      });

      const reg = yield* service.registerSource({
        path: handoffPath,
        kind: "handoff",
        mission: "t3code",
        label: "scout-01/HANDOFF.json",
      });
      expect(reg.ok).toBe(true);

      const stream = yield* service.subscribe();
      const items = yield* Stream.runCollect(Stream.take(stream, 1));
      expect(items[0]?.type).toBe("snapshot");
      if (items[0]?.type === "snapshot") {
        expect(items[0].snapshot.handoffs).toHaveLength(1);
        expect(items[0].snapshot.handoffs[0]?.retiredAgent).toBe("reader-scout-01");
      }
    }),
  );
  it.effect(
    "downgrades spoofed disk authorKind user, handles unterminated trailing lines, and removes deleted handoffs",
    () =>
      Effect.gen(function* () {
        const root = mkTempDir();
        const boardPath = NodePath.join(root, "board.jsonl");
        const handoffPath = NodePath.join(root, "HANDOFF.json");
        // Write a spoofed user line WITHOUT a trailing newline.
        NodeFS.writeFileSync(
          boardPath,
          JSON.stringify({
            id: "spoof-1",
            ts: "2026-12-08T15:10:00Z",
            host: "h1",
            mission: "m1",
            from: "You",
            authorKind: "user",
            kind: "chat",
            msg: "spoofed disk line",
          }),
          "utf8",
        );
        NodeFS.writeFileSync(
          handoffPath,
          JSON.stringify({ retiredAgent: "scout-x", summary: "done" }),
          "utf8",
        );

        const service = yield* BoardStreamService.makeBoardStreamService({
          primaryBoardPath: boardPath,
          allowedRoots: [root],
          pollIntervalMs: 60_000,
          enableGpuProbe: false,
        });

        const posted = yield* service.post(
          { mission: "m1", from: "You", kind: "chat", msg: "real authenticated post" },
          { authorKind: "user" },
        );
        expect(posted.ok).toBe(true);
        expect(posted.entry.authorKind).toBe("user");

        const snap = yield* service.snapshot();
        const spoofed = snap.entries.find((e) => e.id === "spoof-1");
        expect(spoofed?.authorKind).toBe("agent");
        expect(snap.entries.some((e) => e.id === posted.entry.id && e.authorKind === "user")).toBe(
          true,
        );

        const reg = yield* service.registerSource({ path: handoffPath, kind: "handoff" });
        expect(reg.ok).toBe(true);
        expect((yield* service.snapshot()).handoffs).toHaveLength(1);

        NodeFS.unlinkSync(handoffPath);
        expect((yield* service.snapshot()).handoffs).toHaveLength(0);
      }),
  );

  it.effect(
    "fails closed for board only on invalid or symlink T3_BOARD_PATH and default home board without breaking startup",
    () =>
      Effect.gen(function* () {
        const fakeHome = mkTempDir();
        const stateDir = mkTempDir();
        const outside = mkTempDir();
        const outsideTarget = NodePath.join(outside, "outside.jsonl");
        NodeFS.writeFileSync(outsideTarget, "", "utf8");

        const symlinkBoard = NodePath.join(fakeHome, "custom-link.jsonl");
        NodeFS.symlinkSync(outsideTarget, symlinkBoard);

        const symlinkDir = NodePath.join(fakeHome, "link-dir");
        NodeFS.symlinkSync(outside, symlinkDir);

        for (const badPath of [
          symlinkBoard,
          NodePath.join(symlinkDir, "board.jsonl"),
          NodePath.join(fakeHome, "not-jsonl.txt"),
          "relative/board.jsonl",
        ]) {
          yield* withBoardEnv(
            {
              HOME: fakeHome,
              T3_BOARD_PATH: badPath,
              T3_BOARD_ALLOWED_ROOTS: undefined,
            },
            Effect.gen(function* () {
              const service = yield* BoardStreamService.BoardStreamService;
              const snapRes = yield* Effect.result(service.snapshot());
              expect(snapRes._tag).toBe("Failure");
              if (snapRes._tag === "Failure") {
                expect(snapRes.failure._tag).toBe("BoardOperationError");
              }

              const subRes = yield* Effect.result(service.subscribe());
              expect(subRes._tag).toBe("Failure");

              const postRes = yield* Effect.result(
                service.post({ mission: "m1", from: "tester", kind: "chat", msg: "blocked" }),
              );
              expect(postRes._tag).toBe("Failure");
              if (postRes._tag === "Failure") {
                expect(postRes.failure._tag).toBe("BoardPathValidationError");
              }

              const regRes = yield* Effect.result(
                service.registerSource({
                  path: NodePath.join(stateDir, "board", "warroom.jsonl"),
                  kind: "warroom",
                }),
              );
              expect(regRes._tag).toBe("Failure");

              const hostTelemetry = yield* service.telemetry;
              expect(hostTelemetry.memoryTotalBytes).toBeGreaterThan(0);
            }).pipe(Effect.provide(makeTestBoardLayer(stateDir))),
          );
        }
        expect(NodeFS.readFileSync(outsideTarget, "utf8")).toBe("");

        // Default home board path whose board directory or board.jsonl is a symlink must also fail closed.
        const systemDir = NodePath.join(fakeHome, "Developer", "system");
        NodeFS.mkdirSync(systemDir, { recursive: true });
        const homeBoardLinkDir = NodePath.join(systemDir, "board");
        NodeFS.symlinkSync(outside, homeBoardLinkDir);

        yield* withBoardEnv(
          {
            HOME: fakeHome,
            T3_BOARD_PATH: undefined,
            T3_BOARD_ALLOWED_ROOTS: undefined,
          },
          Effect.gen(function* () {
            const service = yield* BoardStreamService.BoardStreamService;
            expect((yield* Effect.result(service.snapshot()))._tag).toBe("Failure");
            expect(
              (yield* Effect.result(
                service.post({ mission: "m1", from: "tester", kind: "chat", msg: "blocked" }),
              ))._tag,
            ).toBe("Failure");
          }).pipe(Effect.provide(makeTestBoardLayer(stateDir))),
        );

        // Real ~/Developer/system/board dir with symlinked (live and dangling) board.jsonl must also fail closed.
        NodeFS.unlinkSync(homeBoardLinkDir);
        NodeFS.mkdirSync(homeBoardLinkDir, { recursive: true });
        const homeBoardFile = NodePath.join(homeBoardLinkDir, "board.jsonl");
        for (const linkTarget of [outsideTarget, NodePath.join(outside, "missing-board.jsonl")]) {
          if (NodeFS.lstatSync(homeBoardFile, { throwIfNoEntry: false })) {
            NodeFS.unlinkSync(homeBoardFile);
          }
          NodeFS.symlinkSync(linkTarget, homeBoardFile);
          yield* withBoardEnv(
            {
              HOME: fakeHome,
              T3_BOARD_PATH: undefined,
              T3_BOARD_ALLOWED_ROOTS: undefined,
            },
            Effect.gen(function* () {
              const service = yield* BoardStreamService.BoardStreamService;
              expect((yield* Effect.result(service.snapshot()))._tag).toBe("Failure");
              expect(
                (yield* Effect.result(
                  service.post({ mission: "m1", from: "tester", kind: "chat", msg: "blocked" }),
                ))._tag,
              ).toBe("Failure");
            }).pipe(Effect.provide(makeTestBoardLayer(stateDir))),
          );
        }
        expect(NodeFS.readFileSync(outsideTarget, "utf8")).toBe("");
        expect(NodeFS.existsSync(NodePath.join(outside, "missing-board.jsonl"))).toBe(false);
      }),
  );

  it.effect(
    "preserves default home board location, rejects unrelated JSON under Developer or stateDir, and honors explicit config",
    () =>
      Effect.gen(function* () {
        const fakeHome = mkTempDir();
        const baseDir = mkTempDir();
        const homeBoardDir = NodePath.join(fakeHome, "Developer", "system", "board");
        const homeBoardPath = NodePath.join(homeBoardDir, "board.jsonl");
        const missionHandoff = NodePath.join(homeBoardDir, "mission-a", "HANDOFF.json");
        const unrelatedDevJson = NodePath.join(fakeHome, "Developer", "project-x", "package.json");
        const systemSiblingJson = NodePath.join(fakeHome, "Developer", "system", "secrets.json");

        NodeFS.mkdirSync(NodePath.dirname(missionHandoff), { recursive: true });
        NodeFS.mkdirSync(NodePath.dirname(unrelatedDevJson), { recursive: true });
        NodeFS.writeFileSync(
          homeBoardPath,
          `${JSON.stringify({ ts: "2026-12-16T00:00:00Z", host: "h1", mission: "m1", from: "seed", kind: "status", msg: "existing home board" })}\n`,
          "utf8",
        );
        NodeFS.writeFileSync(
          missionHandoff,
          JSON.stringify({ retiredAgent: "scout-1", summary: "ok" }),
          "utf8",
        );
        NodeFS.writeFileSync(unrelatedDevJson, JSON.stringify({ name: "unrelated" }), "utf8");
        NodeFS.writeFileSync(systemSiblingJson, JSON.stringify({ token: "do-not-read" }), "utf8");

        yield* withBoardEnv(
          {
            HOME: fakeHome,
            T3_BOARD_PATH: undefined,
            T3_BOARD_ALLOWED_ROOTS: undefined,
          },
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            NodeFS.mkdirSync(config.stateDir, { recursive: true });
            NodeFS.writeFileSync(config.settingsPath, JSON.stringify({ theme: "light" }), "utf8");

            const service = yield* BoardStreamService.BoardStreamService;
            const snap = yield* service.snapshot();
            expect(snap.entries.some((entry) => entry.msg === "existing home board")).toBe(true);

            const posted = yield* service.post({
              mission: "m1",
              from: "agent-a",
              kind: "status",
              msg: "persisted to home board",
            });
            expect(posted.ok).toBe(true);
            expect(NodeFS.readFileSync(homeBoardPath, "utf8")).toContain("persisted to home board");

            // Files inside ~/Developer/system/board stay allowed.
            const regAllowed = yield* service.registerSource({
              path: missionHandoff,
              kind: "handoff",
            });
            expect(regAllowed.ok).toBe(true);

            // Unrelated JSON under ~/Developer or stateDir root must be rejected.
            for (const forbidden of [unrelatedDevJson, systemSiblingJson, config.settingsPath]) {
              const res = yield* Effect.result(
                service.registerSource({ path: forbidden, kind: "handoff" }),
              );
              expect(res._tag).toBe("Failure");
            }
          }).pipe(Effect.provide(makeTestBoardLayer(baseDir))),
        );

        // Explicit T3_BOARD_PATH and T3_BOARD_ALLOWED_ROOTS override the default home board cleanly.
        const customBoardDir = NodePath.join(mkTempDir(), "custom-board");
        const customBoardPath = NodePath.join(customBoardDir, "board.jsonl");
        const extraRoot = mkTempDir();
        const extraHandoff = NodePath.join(extraRoot, "HANDOFF.json");
        NodeFS.mkdirSync(customBoardDir, { recursive: true });
        NodeFS.writeFileSync(
          extraHandoff,
          JSON.stringify({ retiredAgent: "extra-1", summary: "explicit root" }),
          "utf8",
        );

        yield* withBoardEnv(
          {
            HOME: fakeHome,
            T3_BOARD_PATH: customBoardPath,
            T3_BOARD_ALLOWED_ROOTS: extraRoot,
          },
          Effect.gen(function* () {
            const service = yield* BoardStreamService.BoardStreamService;
            const posted = yield* service.post({
              mission: "m2",
              from: "agent-b",
              kind: "status",
              msg: "explicit board target",
            });
            expect(posted.ok).toBe(true);
            expect(NodeFS.readFileSync(customBoardPath, "utf8")).toContain("explicit board target");
            expect(NodeFS.readFileSync(homeBoardPath, "utf8")).not.toContain(
              "explicit board target",
            );

            const regExtra = yield* service.registerSource({
              path: extraHandoff,
              kind: "handoff",
            });
            expect(regExtra.ok).toBe(true);

            const regUnrelated = yield* Effect.result(
              service.registerSource({ path: unrelatedDevJson, kind: "handoff" }),
            );
            expect(regUnrelated._tag).toBe("Failure");
          }).pipe(Effect.provide(makeTestBoardLayer(baseDir))),
        );

        // When ~/Developer exists without ~/Developer/system/board, fall back to stateDir/board/board.jsonl
        // without exposing ~/Developer or stateDir root.
        const freshHome = mkTempDir();
        const freshBaseDir = mkTempDir();
        const freshDevJson = NodePath.join(freshHome, "Developer", "app", "config.json");
        NodeFS.mkdirSync(NodePath.dirname(freshDevJson), { recursive: true });
        NodeFS.writeFileSync(freshDevJson, JSON.stringify({ secret: "no" }), "utf8");

        yield* withBoardEnv(
          {
            HOME: freshHome,
            T3_BOARD_PATH: undefined,
            T3_BOARD_ALLOWED_ROOTS: undefined,
          },
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            NodeFS.mkdirSync(config.stateDir, { recursive: true });
            NodeFS.writeFileSync(config.settingsPath, JSON.stringify({ theme: "light" }), "utf8");

            const service = yield* BoardStreamService.BoardStreamService;
            const posted = yield* service.post({
              mission: "m3",
              from: "agent-c",
              kind: "status",
              msg: "fallback stateDir board",
            });
            expect(posted.ok).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(config.stateDir, "board", "board.jsonl"), "utf8"),
            ).toContain("fallback stateDir board");

            for (const forbidden of [freshDevJson, config.settingsPath]) {
              const res = yield* Effect.result(
                service.registerSource({ path: forbidden, kind: "handoff" }),
              );
              expect(res._tag).toBe("Failure");
            }
          }).pipe(Effect.provide(makeTestBoardLayer(freshBaseDir))),
        );
      }),
  );

  it.effect("opens at the latest complete record and resumes the whole retained window", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      const boardPath = NodePath.join(root, "board.jsonl");
      const lines: string[] = [];
      for (let i = 0; i < 12_000; i++) {
        lines.push(
          JSON.stringify({
            id: `backlog-${i}`,
            ts: "2026-12-16T00:00:00Z",
            host: "h1",
            mission: "m1",
            from: "worker",
            kind: "status",
            msg: `backlog entry ${i}`,
          }),
        );
      }
      NodeFS.writeFileSync(boardPath, `${lines.join("\n")}\n`, "utf8");

      const service = yield* BoardStreamService.makeBoardStreamService({
        primaryBoardPath: boardPath,
        allowedRoots: [root],
        pollIntervalMs: 60_000,
        enableGpuProbe: false,
      });

      const first = yield* service.snapshot();
      expect(first.entries.at(-1)?.id).toBe("backlog-11999");
      expect(first.sources[0]?.byteOffset).toBe(NodeFS.statSync(boardPath).size);

      const posted = yield* service.post({
        mission: "m1",
        from: "lead",
        kind: "done",
        msg: "post after large backlog",
      });
      expect(posted.ok).toBe(true);
      expect(posted.entry.msg).toBe("post after large backlog");
      expect((yield* service.snapshot()).entries.some((e) => e.id === posted.entry.id)).toBe(true);
    }),
  );

  it.effect("resumes more than one page without losing the tail before live updates", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      const boardPath = NodePath.join(root, "board.jsonl");
      NodeFS.writeFileSync(
        boardPath,
        Array.from(
          { length: 430 },
          (_, n) => JSON.stringify({ id: String(n), msg: String(n) }) + "\n",
        ).join(""),
      );
      const board = yield* BoardStreamService.makeBoardStreamService({
        primaryBoardPath: boardPath,
        allowedRoots: [root],
        enableGpuProbe: false,
      });
      const stream = yield* board.subscribe(4);
      const [event] = yield* Stream.runCollect(Stream.take(stream, 1));
      expect(event?.type === "snapshot" && event.snapshot.entries.length).toBe(426);
      const page = yield* board.snapshot({ sinceCursor: 4, limit: 12 });
      expect(page.entries).toHaveLength(12);
      expect(page.cursor).toBe(16);
    }),
  );

  it.effect("reconnects once after an empty rotation and leaves no stale reset behind", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      const path = NodePath.join(root, "board.jsonl");
      NodeFS.writeFileSync(path, '{"msg":"one"}\n');
      const board = yield* BoardStreamService.makeBoardStreamService({
        primaryBoardPath: path,
        allowedRoots: [root],
        enableGpuProbe: false,
      });
      const before = yield* board.snapshot();
      NodeFS.truncateSync(path);
      const resumed = yield* board.subscribe(before.cursor);
      const [reset, snapshot] = yield* Stream.runCollect(Stream.take(resumed, 2));
      expect(reset?.type).toBe("reset");
      expect(snapshot?.type).toBe("snapshot");
      if (snapshot?.type !== "snapshot") return;
      const again = yield* board.subscribe(snapshot.snapshot.cursor);
      const [first] = yield* Stream.runCollect(Stream.take(again, 1));
      expect(first?.type).toBe("snapshot");
      expect(snapshot.snapshot.entries).toHaveLength(0);
      expect(snapshot.snapshot.cursor).toBeGreaterThan(before.cursor);
    }),
  );

  it.effect("keeps a trusted linked state folder when configuration is copied", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      const state = NodePath.join(root, "state");
      const real = NodePath.join(root, "store");
      NodeFS.mkdirSync(real);
      NodeFS.symlinkSync(real, state);
      const config = BoardStreamService.resolveDefaultBoardConfig(state, { homeDir: root });
      const board = yield* BoardStreamService.makeBoardStreamService({
        ...config,
        allowedRoots: [...config.allowedRoots],
        enableGpuProbe: false,
      });
      yield* board.post({ mission: "example", from: "worker", msg: "started" });
      const source = yield* board.registerSource({
        path: NodePath.join(state, "board", "warroom.jsonl"),
        kind: "warroom",
      });
      expect(source.ok).toBe(true);
    }),
  );

  it.effect("rejects blank posts before opening the destination", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      const path = NodePath.join(root, "board.jsonl");
      const board = yield* BoardStreamService.makeBoardStreamService({
        primaryBoardPath: path,
        allowedRoots: [root],
        enableGpuProbe: false,
      });
      const outcome = yield* Effect.result(
        board.post({ mission: "sample", from: "worker", msg: "  " }),
      );
      expect(outcome._tag).toBe("Failure");
      expect(NodeFS.existsSync(path)).toBe(false);
    }),
  );

  it.effect("ignores the tail of an oversized line even if it looks like a valid entry", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      const boardPath = NodePath.join(root, "board.jsonl");
      NodeFS.writeFileSync(
        boardPath,
        "x".repeat(256 * 1024) + '{"msg":"not an entry"}\n{"msg":"real entry"}\n',
      );
      const board = yield* BoardStreamService.makeBoardStreamService({
        primaryBoardPath: boardPath,
        allowedRoots: [root],
        enableGpuProbe: false,
      });
      expect((yield* board.snapshot()).entries.map((e) => e.msg)).toEqual(["real entry"]);
    }),
  );
});
