// oxlint-disable effecttsgo/node-builtin-import -- Synthetic symlink, isolated HOME/TMPDIR, darwin alias, and directory-swap fixtures use Node fs/os/path directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as BoardStreamService from "./BoardStreamService.ts";

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-board-paths-test-")),
  );
  tempDirs.push(dir);
  return dir;
}

const TEST_ENV_ID = EnvironmentId.make("env-board-paths-test");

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

type EnvSnapshot = {
  readonly HOME: string | undefined;
  readonly TMPDIR: string | undefined;
  readonly T3_BOARD_PATH: string | undefined;
  readonly T3_BOARD_ALLOWED_ROOTS: string | undefined;
};

function applyEnv(overrides: Partial<EnvSnapshot>): EnvSnapshot {
  const prev: EnvSnapshot = {
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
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

function restoreEnv(prev: EnvSnapshot): void {
  for (const [key, value] of Object.entries(prev)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function withEnv<A, E, R>(
  overrides: Partial<EnvSnapshot>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => applyEnv(overrides)),
    () => effect,
    (prev) => Effect.sync(() => restoreEnv(prev)),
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

describe("BoardPaths security and symlink invariants", () => {
  it.effect(
    "disallows lexical and real HOME, tmpDir, and filesystem root for extra, auto-derived, and direct roots while preserving explicit subdirectories",
    () =>
      Effect.gen(function* () {
        const sandbox = mkTempDir();
        const realHome = NodePath.join(sandbox, "real-home");
        const linkHome = NodePath.join(sandbox, "link-home");
        const realTmp = NodePath.join(sandbox, "real-tmp");
        const linkTmp = NodePath.join(sandbox, "link-tmp");
        const stateBase = NodePath.join(sandbox, "state-base");
        NodeFS.mkdirSync(realHome, { recursive: true });
        NodeFS.mkdirSync(realTmp, { recursive: true });
        NodeFS.mkdirSync(stateBase, { recursive: true });
        NodeFS.symlinkSync(realHome, linkHome);
        NodeFS.symlinkSync(realTmp, linkTmp);

        const homeSecret = NodePath.join(realHome, "secret.json");
        const tmpSecret = NodePath.join(realTmp, "tmp-secret.json");
        NodeFS.writeFileSync(homeSecret, JSON.stringify({ secret: "home" }), "utf8");
        NodeFS.writeFileSync(tmpSecret, JSON.stringify({ secret: "tmp" }), "utf8");

        const broadRoots = [realHome, linkHome, realTmp, linkTmp, NodePath.parse(realHome).root];

        for (const badRoot of broadRoots) {
          yield* withEnv(
            {
              HOME: linkHome,
              TMPDIR: linkTmp,
              T3_BOARD_PATH: undefined,
              T3_BOARD_ALLOWED_ROOTS: badRoot,
            },
            Effect.gen(function* () {
              const service = yield* BoardStreamService.BoardStreamService;
              for (const probe of [
                homeSecret,
                NodePath.join(linkHome, "secret.json"),
                tmpSecret,
                NodePath.join(linkTmp, "tmp-secret.json"),
              ]) {
                const res = yield* Effect.result(
                  service.registerSource({ path: probe, kind: "handoff" }),
                );
                expect(res._tag).toBe("Failure");
              }
            }).pipe(Effect.provide(makeTestBoardLayer(stateBase))),
          );
        }

        // Auto-derived roots from T3_BOARD_PATH directly inside lexical/real HOME, tmpDir, or / must fail closed.
        for (const badPrimary of [
          NodePath.join(realHome, "board.jsonl"),
          NodePath.join(linkHome, "board.jsonl"),
          NodePath.join(realTmp, "board.jsonl"),
          NodePath.join(linkTmp, "board.jsonl"),
          NodePath.join(NodePath.parse(realHome).root, "board.jsonl"),
        ]) {
          yield* withEnv(
            {
              HOME: linkHome,
              TMPDIR: linkTmp,
              T3_BOARD_PATH: badPrimary,
              T3_BOARD_ALLOWED_ROOTS: undefined,
            },
            Effect.gen(function* () {
              const service = yield* BoardStreamService.BoardStreamService;
              const postRes = yield* Effect.result(
                service.post({ mission: "m1", from: "tester", kind: "status", msg: "blocked" }),
              );
              expect(postRes._tag).toBe("Failure");
            }).pipe(Effect.provide(makeTestBoardLayer(stateBase))),
          );
        }

        // Direct validateBoardSourcePath must also reject broad roots.
        yield* withEnv(
          { HOME: linkHome, TMPDIR: linkTmp },
          Effect.sync(() => {
            for (const badRoot of broadRoots) {
              expect(() =>
                BoardStreamService.validateBoardSourcePath(
                  NodePath.join(badRoot, "board.jsonl"),
                  "board",
                  [badRoot],
                ),
              ).toThrow(BoardStreamService.BoardPathValidationError);
            }
          }),
        );

        // Explicit subdirectories under lexical or real HOME/tmpDir stay allowed while keeping parent secrets blocked.
        const validSubdirs = [
          NodePath.join(linkHome, "boards-lex"),
          NodePath.join(realHome, "boards-real"),
          NodePath.join(linkTmp, "boards-tmp-lex"),
          NodePath.join(realTmp, "boards-tmp-real"),
        ];
        for (const subdir of validSubdirs) {
          const boardPath = NodePath.join(subdir, "board.jsonl");
          yield* withEnv(
            {
              HOME: linkHome,
              TMPDIR: linkTmp,
              T3_BOARD_PATH: boardPath,
              T3_BOARD_ALLOWED_ROOTS: undefined,
            },
            Effect.gen(function* () {
              const service = yield* BoardStreamService.BoardStreamService;
              const posted = yield* service.post({
                mission: "valid-sub",
                from: "agent-1",
                kind: "status",
                msg: "explicit subdir ok",
              });
              expect(posted.ok).toBe(true);
              expect(
                (yield* Effect.result(
                  service.registerSource({ path: homeSecret, kind: "handoff" }),
                ))._tag,
              ).toBe("Failure");
            }).pipe(Effect.provide(makeTestBoardLayer(stateBase))),
          );
        }
      }),
  );

  it("handles darwin /tmp and /var trusted OS aliases in explicit subdirectories only without permitting user symlinks", () => {
    const sandbox = mkTempDir();
    const fakeHome = NodePath.join(sandbox, "home");
    const fakeTmpDir = NodePath.join(sandbox, "user-tmp");
    const stateDir = NodePath.join(sandbox, "state");
    const outside = NodePath.join(sandbox, "outside");
    const privateTmp = NodePath.join(sandbox, "private", "tmp");
    const privateVar = NodePath.join(sandbox, "private", "var");
    const aliasTmp = NodePath.join(sandbox, "tmp");
    const aliasVar = NodePath.join(sandbox, "var");

    NodeFS.mkdirSync(fakeHome, { recursive: true });
    NodeFS.mkdirSync(fakeTmpDir, { recursive: true });
    NodeFS.mkdirSync(stateDir, { recursive: true });
    NodeFS.mkdirSync(outside, { recursive: true });
    NodeFS.mkdirSync(privateTmp, { recursive: true });
    NodeFS.mkdirSync(privateVar, { recursive: true });
    NodeFS.symlinkSync(privateTmp, aliasTmp);
    NodeFS.symlinkSync(privateVar, aliasVar);

    const existingTmpBoards = NodePath.join(privateTmp, "existing-boards");
    const existingVarBoards = NodePath.join(privateVar, "existing-var-boards");
    NodeFS.mkdirSync(existingTmpBoards, { recursive: true });
    NodeFS.mkdirSync(existingVarBoards, { recursive: true });

    // User symlinks beneath the OS aliases (including nested real dir behind user symlink and leaf symlink).
    const outsideNested = NodePath.join(outside, "nested");
    NodeFS.mkdirSync(outsideNested, { recursive: true });
    const outsideFile = NodePath.join(outside, "escape.jsonl");
    NodeFS.writeFileSync(outsideFile, "", "utf8");
    NodeFS.symlinkSync(outside, NodePath.join(privateTmp, "user-link"));
    NodeFS.symlinkSync(outside, NodePath.join(privateVar, "user-link"));
    NodeFS.symlinkSync(outsideFile, NodePath.join(existingTmpBoards, "leaf-link.jsonl"));

    const darwinEnv: BoardStreamService.BoardPathEnvironment = {
      platform: "darwin",
      homeDir: fakeHome,
      tmpDir: fakeTmpDir,
      darwinAliases: [
        [aliasTmp, privateTmp],
        [aliasVar, privateVar],
      ],
    };
    const linuxEnv: BoardStreamService.BoardPathEnvironment = {
      ...darwinEnv,
      platform: "linux",
    };

    const prev = applyEnv({
      HOME: fakeHome,
      TMPDIR: fakeTmpDir,
      T3_BOARD_PATH: undefined,
      T3_BOARD_ALLOWED_ROOTS: undefined,
    });
    try {
      // Explicit subdirectories (existing and missing) under darwin /tmp and /var aliases are accepted on darwin.
      for (const explicitRoot of [
        NodePath.join(aliasTmp, "existing-boards"),
        NodePath.join(aliasTmp, "missing-boards"),
        NodePath.join(aliasVar, "existing-var-boards"),
        NodePath.join(aliasVar, "missing-var-boards"),
      ]) {
        process.env.T3_BOARD_ALLOWED_ROOTS = explicitRoot;
        process.env.T3_BOARD_PATH = NodePath.join(explicitRoot, "board.jsonl");
        const cfgDarwin = BoardStreamService.resolveDefaultBoardConfig(stateDir, darwinEnv);
        expect(cfgDarwin.allowedRoots).toContain(explicitRoot);
        const validated = BoardStreamService.validateBoardSourcePath(
          NodePath.join(explicitRoot, "board.jsonl"),
          "board",
          cfgDarwin.allowedRoots,
          undefined,
          darwinEnv,
        );
        expect(validated.startsWith(NodePath.join(sandbox, "private"))).toBe(true);

        // Same synthetic OS aliases MUST be rejected on non-darwin platforms.
        const cfgLinux = BoardStreamService.resolveDefaultBoardConfig(stateDir, linuxEnv);
        expect(cfgLinux.allowedRoots).not.toContain(explicitRoot);
        expect(() =>
          BoardStreamService.validateBoardSourcePath(
            NodePath.join(explicitRoot, "board.jsonl"),
            "board",
            [explicitRoot],
            undefined,
            linuxEnv,
          ),
        ).toThrow(BoardStreamService.BoardPathValidationError);
      }

      // Bare aliases (/tmp, /var) and their /private targets must be disallowed even on darwin.
      for (const broadAlias of [aliasTmp, privateTmp, aliasVar, privateVar]) {
        process.env.T3_BOARD_ALLOWED_ROOTS = broadAlias;
        process.env.T3_BOARD_PATH = NodePath.join(broadAlias, "board.jsonl");
        const cfg = BoardStreamService.resolveDefaultBoardConfig(stateDir, darwinEnv);
        expect(cfg.allowedRoots).not.toContain(broadAlias);
        expect(() =>
          BoardStreamService.validateBoardSourcePath(
            NodePath.join(broadAlias, "board.jsonl"),
            "board",
            [broadAlias],
            undefined,
            darwinEnv,
          ),
        ).toThrow(BoardStreamService.BoardPathValidationError);
      }

      // User symlinks beneath darwin aliases (direct, intermediate with real nested dir, or leaf file) must be rejected.
      for (const badSubRoot of [
        NodePath.join(aliasTmp, "user-link"),
        NodePath.join(aliasTmp, "user-link", "nested"),
        NodePath.join(aliasVar, "user-link"),
        NodePath.join(aliasVar, "user-link", "nested"),
      ]) {
        process.env.T3_BOARD_ALLOWED_ROOTS = badSubRoot;
        process.env.T3_BOARD_PATH = NodePath.join(badSubRoot, "board.jsonl");
        const cfg = BoardStreamService.resolveDefaultBoardConfig(stateDir, darwinEnv);
        expect(cfg.allowedRoots).not.toContain(badSubRoot);
        expect(() =>
          BoardStreamService.validateBoardSourcePath(
            NodePath.join(badSubRoot, "board.jsonl"),
            "board",
            [badSubRoot],
            undefined,
            darwinEnv,
          ),
        ).toThrow(BoardStreamService.BoardPathValidationError);
      }

      // Symlink leaf inside valid darwin alias subdir must also be rejected.
      process.env.T3_BOARD_ALLOWED_ROOTS = undefined;
      process.env.T3_BOARD_PATH = NodePath.join(aliasTmp, "existing-boards", "leaf-link.jsonl");
      const leafCfg = BoardStreamService.resolveDefaultBoardConfig(stateDir, darwinEnv);
      expect(leafCfg.allowedRoots).not.toContain(NodePath.join(aliasTmp, "existing-boards"));
      expect(() =>
        BoardStreamService.validateBoardSourcePath(
          NodePath.join(aliasTmp, "existing-boards", "leaf-link.jsonl"),
          "board",
          [NodePath.join(aliasTmp, "existing-boards")],
          undefined,
          darwinEnv,
        ),
      ).toThrow(BoardStreamService.BoardPathValidationError);

      // Hijacked alias pointing somewhere other than expected target must be rejected even on darwin.
      const hijackedAlias = NodePath.join(sandbox, "hijacked-tmp");
      NodeFS.symlinkSync(outside, hijackedAlias);
      const hijackedEnv: BoardStreamService.BoardPathEnvironment = {
        ...darwinEnv,
        darwinAliases: [[hijackedAlias, privateTmp]],
      };
      expect(() =>
        BoardStreamService.validateBoardSourcePath(
          NodePath.join(hijackedAlias, "nested", "board.jsonl"),
          "board",
          [NodePath.join(hijackedAlias, "nested")],
          undefined,
          hijackedEnv,
        ),
      ).toThrow(BoardStreamService.BoardPathValidationError);
    } finally {
      restoreEnv(prev);
    }
  });

  it.effect(
    "supports trusted base symlinks for stateDir (fresh and existing) and HOME while rejecting user symlink descendants including leaf",
    () =>
      Effect.gen(function* () {
        const sandbox = mkTempDir();
        const realHome = NodePath.join(sandbox, "real-home");
        const linkHome = NodePath.join(sandbox, "link-home");
        const outside = NodePath.join(sandbox, "outside");
        const outsideNested = NodePath.join(outside, "nested");
        const outsideFile = NodePath.join(outside, "outside.jsonl");
        NodeFS.mkdirSync(realHome, { recursive: true });
        NodeFS.mkdirSync(outsideNested, { recursive: true });
        NodeFS.writeFileSync(outsideFile, "", "utf8");
        NodeFS.symlinkSync(realHome, linkHome);

        // Case A: config.stateDir ITSELF is a symlink (baseDir/userdata -> realState) on a fresh install (board dir absent).
        const baseDirDirect = NodePath.join(sandbox, "base-direct");
        const realStateDirect = NodePath.join(sandbox, "real-state-direct");
        const linkStateDirect = NodePath.join(baseDirDirect, "userdata");
        NodeFS.mkdirSync(baseDirDirect, { recursive: true });
        NodeFS.mkdirSync(realStateDirect, { recursive: true });
        NodeFS.symlinkSync(realStateDirect, linkStateDirect);
        expect(NodeFS.existsSync(NodePath.join(realStateDirect, "board"))).toBe(false);

        yield* withEnv(
          {
            HOME: linkHome,
            T3_BOARD_PATH: undefined,
            T3_BOARD_ALLOWED_ROOTS: undefined,
          },
          Effect.gen(function* () {
            const service = yield* BoardStreamService.BoardStreamService;
            expect((yield* service.snapshot()).entries).toHaveLength(0);

            const posted = yield* service.post({
              mission: "fresh-direct",
              from: "agent-1",
              kind: "status",
              msg: "fresh symlinked stateDir works",
            });
            expect(posted.ok).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(realStateDirect, "board", "board.jsonl"), "utf8"),
            ).toContain("fresh symlinked stateDir works");
            expect(
              NodeFS.readFileSync(NodePath.join(linkStateDirect, "board", "board.jsonl"), "utf8"),
            ).toContain("fresh symlinked stateDir works");

            // Both lexical stateDir path and canonical path work for sibling warroom sources inside board/.
            const lexicalWarroom = NodePath.join(linkStateDirect, "board", "warroom-lex.jsonl");
            const realWarroom = NodePath.join(realStateDirect, "board", "warroom-real.jsonl");
            NodeFS.writeFileSync(lexicalWarroom, "", "utf8");
            NodeFS.writeFileSync(realWarroom, "", "utf8");

            expect(
              (yield* service.registerSource({ path: lexicalWarroom, kind: "warroom" })).ok,
            ).toBe(true);
            expect((yield* service.registerSource({ path: realWarroom, kind: "warroom" })).ok).toBe(
              true,
            );

            // User symlink descendant beneath symlinked stateDir/board must be rejected.
            NodeFS.symlinkSync(outside, NodePath.join(realStateDirect, "board", "escape-link"));
            expect(
              (yield* Effect.result(
                service.registerSource({
                  path: NodePath.join(linkStateDirect, "board", "escape-link", "warroom.jsonl"),
                  kind: "warroom",
                }),
              ))._tag,
            ).toBe("Failure");
          }).pipe(Effect.provide(makeTestBoardLayer(baseDirDirect))),
        );

        // Case B: Restarting on the now-existing realStateDirect/board works identically.
        yield* withEnv(
          {
            HOME: linkHome,
            T3_BOARD_PATH: undefined,
            T3_BOARD_ALLOWED_ROOTS: undefined,
          },
          Effect.gen(function* () {
            const service = yield* BoardStreamService.BoardStreamService;
            const snap = yield* service.snapshot();
            expect(snap.entries.some((e) => e.msg === "fresh symlinked stateDir works")).toBe(true);
          }).pipe(Effect.provide(makeTestBoardLayer(baseDirDirect))),
        );

        // Case C: Symlink leaf for stateDir/board (both live and dangling) must fail closed.
        for (const [label, target] of [
          ["live", outside],
          ["dangling", NodePath.join(outside, "does-not-exist")],
        ] as const) {
          const baseBad = NodePath.join(sandbox, `base-bad-board-${label}`);
          const realBad = NodePath.join(sandbox, `real-bad-board-${label}`);
          NodeFS.mkdirSync(baseBad, { recursive: true });
          NodeFS.mkdirSync(realBad, { recursive: true });
          NodeFS.symlinkSync(realBad, NodePath.join(baseBad, "userdata"));
          NodeFS.symlinkSync(target, NodePath.join(realBad, "board"));

          yield* withEnv(
            {
              HOME: linkHome,
              T3_BOARD_PATH: undefined,
              T3_BOARD_ALLOWED_ROOTS: undefined,
            },
            Effect.gen(function* () {
              const service = yield* BoardStreamService.BoardStreamService;
              expect(
                (yield* Effect.result(
                  service.post({ mission: "m", from: "a", kind: "status", msg: "blocked" }),
                ))._tag,
              ).toBe("Failure");
            }).pipe(Effect.provide(makeTestBoardLayer(baseBad))),
          );
        }

        // Case D: Symlink leaf for stateDir/board/board.jsonl (live and dangling) must fail closed.
        for (const [label, target] of [
          ["live", outsideFile],
          ["dangling", NodePath.join(outside, "missing-leaf.jsonl")],
        ] as const) {
          const baseLeaf = NodePath.join(sandbox, `base-bad-leaf-${label}`);
          const realLeaf = NodePath.join(sandbox, `real-bad-leaf-${label}`);
          NodeFS.mkdirSync(baseLeaf, { recursive: true });
          NodeFS.mkdirSync(NodePath.join(realLeaf, "board"), { recursive: true });
          NodeFS.symlinkSync(realLeaf, NodePath.join(baseLeaf, "userdata"));
          NodeFS.symlinkSync(target, NodePath.join(realLeaf, "board", "board.jsonl"));

          yield* withEnv(
            {
              HOME: linkHome,
              T3_BOARD_PATH: undefined,
              T3_BOARD_ALLOWED_ROOTS: undefined,
            },
            Effect.gen(function* () {
              const service = yield* BoardStreamService.BoardStreamService;
              expect(
                (yield* Effect.result(
                  service.post({ mission: "m", from: "a", kind: "status", msg: "blocked" }),
                ))._tag,
              ).toBe("Failure");
            }).pipe(Effect.provide(makeTestBoardLayer(baseLeaf))),
          );
        }

        // Case E: Symlinked HOME works for default ~/Developer/system/board, while rejecting user symlink descendants.
        const realHomeBoardDir = NodePath.join(realHome, "Developer", "system", "board");
        NodeFS.mkdirSync(realHomeBoardDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(realHomeBoardDir, "board.jsonl"),
          `${JSON.stringify({ ts: "2026-12-16T00:00:00Z", host: "h1", mission: "m1", from: "seed", kind: "status", msg: "symlinked home board" })}\n`,
          "utf8",
        );
        NodeFS.symlinkSync(outside, NodePath.join(realHome, "user-link"));

        yield* withEnv(
          {
            HOME: linkHome,
            T3_BOARD_PATH: undefined,
            T3_BOARD_ALLOWED_ROOTS: NodePath.join(linkHome, "user-link", "nested"),
          },
          Effect.gen(function* () {
            const service = yield* BoardStreamService.BoardStreamService;
            const snap = yield* service.snapshot();
            expect(snap.entries.some((e) => e.msg === "symlinked home board")).toBe(true);

            // Both lexical HOME and real HOME paths inside ~/Developer/system/board work.
            const lexHandoff = NodePath.join(linkHome, "Developer", "system", "board", "H1.json");
            const realHandoff = NodePath.join(realHome, "Developer", "system", "board", "H2.json");
            NodeFS.writeFileSync(
              lexHandoff,
              JSON.stringify({ retiredAgent: "a", summary: "ok" }),
              "utf8",
            );
            NodeFS.writeFileSync(
              realHandoff,
              JSON.stringify({ retiredAgent: "b", summary: "ok" }),
              "utf8",
            );
            expect((yield* service.registerSource({ path: lexHandoff, kind: "handoff" })).ok).toBe(
              true,
            );
            expect((yield* service.registerSource({ path: realHandoff, kind: "handoff" })).ok).toBe(
              true,
            );

            // Real nested dir behind a user symlink inside symlinked HOME must be rejected even in T3_BOARD_ALLOWED_ROOTS.
            const escapedViaUserLink = NodePath.join(
              linkHome,
              "user-link",
              "nested",
              "HANDOFF.json",
            );
            NodeFS.writeFileSync(
              NodePath.join(outsideNested, "HANDOFF.json"),
              JSON.stringify({ retiredAgent: "x", summary: "escape" }),
              "utf8",
            );
            expect(
              (yield* Effect.result(
                service.registerSource({ path: escapedViaUserLink, kind: "handoff" }),
              ))._tag,
            ).toBe("Failure");
          }).pipe(Effect.provide(makeTestBoardLayer(baseDirDirect))),
        );

        // Symlinked HOME with symlinked Developer ancestor must fail closed.
        const realHomeBad = NodePath.join(sandbox, "real-home-bad");
        const linkHomeBad = NodePath.join(sandbox, "link-home-bad");
        NodeFS.mkdirSync(realHomeBad, { recursive: true });
        NodeFS.mkdirSync(NodePath.join(outside, "system", "board"), { recursive: true });
        NodeFS.symlinkSync(realHomeBad, linkHomeBad);
        NodeFS.symlinkSync(outside, NodePath.join(realHomeBad, "Developer"));

        yield* withEnv(
          {
            HOME: linkHomeBad,
            T3_BOARD_PATH: undefined,
            T3_BOARD_ALLOWED_ROOTS: undefined,
          },
          Effect.gen(function* () {
            const service = yield* BoardStreamService.BoardStreamService;
            expect(
              (yield* Effect.result(
                service.post({ mission: "m", from: "a", kind: "status", msg: "blocked" }),
              ))._tag,
            ).toBe("Failure");
          }).pipe(Effect.provide(makeTestBoardLayer(baseDirDirect))),
        );

        expect(NodeFS.readFileSync(outsideFile, "utf8")).toBe("");
      }),
  );

  it.effect(
    "pins dev/ino after a missing root is created and rejects subsequent swaps and pre-creation symlink races",
    () =>
      Effect.gen(function* () {
        const sandbox = mkTempDir();
        const outside = NodePath.join(sandbox, "outside");
        NodeFS.mkdirSync(outside, { recursive: true });

        // 1) Missing root created by post() gets dev/ino pinned; subsequent real-dir swap is rejected.
        const missingRoot = NodePath.join(sandbox, "nested", "missing-board-root");
        const boardPath = NodePath.join(missingRoot, "board.jsonl");
        const swappedBackup = NodePath.join(sandbox, "nested", "swapped-old");

        expect(NodeFS.existsSync(missingRoot)).toBe(false);
        const service = yield* BoardStreamService.makeBoardStreamService({
          primaryBoardPath: boardPath,
          allowedRoots: [missingRoot],
          pollIntervalMs: 60_000,
          enableGpuProbe: false,
        });

        const firstPost = yield* service.post({
          mission: "pin-test",
          from: "lead",
          kind: "status",
          msg: "created missing root",
        });
        expect(firstPost.ok).toBe(true);
        expect(NodeFS.existsSync(boardPath)).toBe(true);

        // Swap the created root with a brand-new real directory (different inode, NOT a symlink).
        NodeFS.renameSync(missingRoot, swappedBackup);
        NodeFS.mkdirSync(missingRoot, { mode: 0o700 });

        const postAfterSwap = yield* Effect.result(
          service.post({
            mission: "pin-test",
            from: "attacker",
            kind: "status",
            msg: "should be rejected after root swap",
          }),
        );
        expect(postAfterSwap._tag).toBe("Failure");
        if (postAfterSwap._tag === "Failure") {
          expect(postAfterSwap.failure._tag).toBe("BoardPathValidationError");
        }

        const regAfterSwap = yield* Effect.result(
          service.registerSource({
            path: NodePath.join(missingRoot, "warroom.jsonl"),
            kind: "warroom",
          }),
        );
        expect(regAfterSwap._tag).toBe("Failure");
        if (regAfterSwap._tag === "Failure") {
          expect(regAfterSwap.failure._tag).toBe("BoardPathValidationError");
        }

        // Swap the created root with a symlink pointing outside -> also rejected.
        NodeFS.rmSync(missingRoot, { recursive: true, force: true });
        NodeFS.symlinkSync(outside, missingRoot);
        expect(
          (yield* Effect.result(
            service.post({
              mission: "pin-test",
              from: "attacker",
              kind: "status",
              msg: "should be rejected after symlink swap",
            }),
          ))._tag,
        ).toBe("Failure");
        expect(NodeFS.existsSync(NodePath.join(outside, "board.jsonl"))).toBe(false);

        // 2) Pre-creation intermediate symlink race on multi-level missing root is rejected without creating outside dirs.
        const racedBase = NodePath.join(sandbox, "raced-base");
        NodeFS.mkdirSync(racedBase, { recursive: true });
        const racedRoot = NodePath.join(racedBase, "mid", "deep", "board-root");
        const racedService = yield* BoardStreamService.makeBoardStreamService({
          primaryBoardPath: NodePath.join(racedRoot, "board.jsonl"),
          allowedRoots: [racedRoot],
          pollIntervalMs: 60_000,
          enableGpuProbe: false,
        });

        NodeFS.symlinkSync(outside, NodePath.join(racedBase, "mid"));
        const racedPost = yield* Effect.result(
          racedService.post({
            mission: "race",
            from: "attacker",
            kind: "status",
            msg: "must not escape via mid symlink",
          }),
        );
        expect(racedPost._tag).toBe("Failure");
        expect(NodeFS.existsSync(NodePath.join(outside, "deep"))).toBe(false);

        // 3) Missing root created externally gets pinned on first validation; subsequent swap is rejected.
        const extRoot = NodePath.join(sandbox, "ext-missing-root");
        const extService = yield* BoardStreamService.makeBoardStreamService({
          primaryBoardPath: NodePath.join(extRoot, "board.jsonl"),
          allowedRoots: [extRoot],
          pollIntervalMs: 60_000,
          enableGpuProbe: false,
        });
        NodeFS.mkdirSync(extRoot, { mode: 0o700 });
        const extWarroom = NodePath.join(extRoot, "warroom.jsonl");
        NodeFS.writeFileSync(extWarroom, "", "utf8");
        expect((yield* extService.registerSource({ path: extWarroom, kind: "warroom" })).ok).toBe(
          true,
        );

        NodeFS.renameSync(extRoot, NodePath.join(sandbox, "ext-missing-root-old"));
        NodeFS.mkdirSync(extRoot, { mode: 0o700 });
        expect(
          (yield* Effect.result(
            extService.post({
              mission: "ext",
              from: "attacker",
              kind: "status",
              msg: "rejected after external root swap",
            }),
          ))._tag,
        ).toBe("Failure");
      }),
  );
});
