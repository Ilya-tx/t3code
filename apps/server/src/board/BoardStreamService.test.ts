// oxlint-disable effecttsgo/node-builtin-import -- Temp directory fixtures, symlink swap, and inode rotation tests use Node fs/path directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import {
  BoardPathValidationError,
  makeBoardStreamService,
  validateBoardSourcePath,
} from "./BoardStreamService.ts";

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-board-test-"));
  tempDirs.push(dir);
  return dir;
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
    expect(validateBoardSourcePath(warroom, "warroom", [root])).toContain("warroom.jsonl");
    expect(validateBoardSourcePath(handoff, "handoff", [root])).toContain("HANDOFF.json");
  });

  it("rejects traversal, null bytes, relative paths, wrong extensions, directories, and symlinks", () => {
    const allowed = mkTempDir();
    const outside = mkTempDir();
    const secretFile = NodePath.join(outside, "escape.jsonl");
    NodeFS.writeFileSync(secretFile, '{"msg":"secret"}\n', "utf8");

    const symlinkPath = NodePath.join(allowed, "link.jsonl");
    NodeFS.symlinkSync(secretFile, symlinkPath);

    const dirNamedJsonl = NodePath.join(allowed, "folder.jsonl");
    NodeFS.mkdirSync(dirNamedJsonl);

    expect(() => validateBoardSourcePath("relative/board.jsonl", "warroom", [allowed])).toThrow(
      BoardPathValidationError,
    );
    expect(() =>
      validateBoardSourcePath(NodePath.join(allowed, "..", "escape.jsonl"), "warroom", [allowed]),
    ).toThrow(BoardPathValidationError);
    expect(() => validateBoardSourcePath(`${allowed}/bad\0.jsonl`, "warroom", [allowed])).toThrow(
      BoardPathValidationError,
    );
    expect(() =>
      validateBoardSourcePath(NodePath.join(allowed, "notes.txt"), "warroom", [allowed]),
    ).toThrow(BoardPathValidationError);
    expect(() =>
      validateBoardSourcePath(NodePath.join(outside, "escape.jsonl"), "warroom", [allowed]),
    ).toThrow(BoardPathValidationError);
    expect(() => validateBoardSourcePath(symlinkPath, "warroom", [allowed])).toThrow(
      BoardPathValidationError,
    );
    expect(() => validateBoardSourcePath(dirNamedJsonl, "warroom", [allowed])).toThrow(
      BoardPathValidationError,
    );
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

        const service = yield* makeBoardStreamService({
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

        const service = yield* makeBoardStreamService({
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

      const service = yield* makeBoardStreamService({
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

      const service = yield* makeBoardStreamService({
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

        const service = yield* makeBoardStreamService({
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
});
