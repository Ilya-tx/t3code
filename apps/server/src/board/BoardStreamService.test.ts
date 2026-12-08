// @effect-diagnostics nodeBuiltinImport:off - Temp directory fixtures and symlink escape tests use Node fs/path directly.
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

  it("rejects traversal, null bytes, relative paths, wrong extensions, and symlink escapes", () => {
    const allowed = mkTempDir();
    const outside = mkTempDir();
    const secretFile = NodePath.join(outside, "escape.jsonl");
    NodeFS.writeFileSync(secretFile, '{"msg":"secret"}\n', "utf8");

    const symlinkPath = NodePath.join(allowed, "link.jsonl");
    NodeFS.symlinkSync(secretFile, symlinkPath);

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
  });
});

describe("BoardStreamService", () => {
  it.effect(
    "reads legacy board.jsonl, appends structured entries, and supports cursor resume",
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
        expect(snap1.entries[0]?.msg).toBe("Legacy status line");
        const cursorAfterFirst = snap1.cursor;
        expect(cursorAfterFirst).toBeGreaterThan(0);

        const posted = yield* service.post({
          mission: "t3code",
          from: "verifier-bot",
          kind: "verifier",
          msg: "All checks green",
          tier: "senior-lead",
          verifier: { command: "pnpm typecheck", exitCode: 0, passedCount: 45, totalCount: 45 },
        });
        expect(posted.ok).toBe(true);
        expect(posted.entry.verifier?.exitCode).toBe(0);
        expect(posted.cursor).toBeGreaterThan(cursorAfterFirst);

        const resumed = yield* service.snapshot({ sinceCursor: cursorAfterFirst });
        expect(resumed.entries).toHaveLength(1);
        expect(resumed.entries[0]?.from).toBe("verifier-bot");
      }),
  );

  it.effect(
    "buffers partial trailing lines until newline arrives and resets on file truncation",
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
        const snapPartial = yield* service.snapshot();
        expect(snapPartial.entries).toHaveLength(1);

        NodeFS.appendFileSync(boardPath, `${partial.slice(30)}\n`, "utf8");
        const snapComplete = yield* service.snapshot();
        expect(snapComplete.entries).toHaveLength(2);
        expect(snapComplete.entries[1]?.msg).toBe("second");

        NodeFS.writeFileSync(
          boardPath,
          `${JSON.stringify({ ts: "2026-12-08T15:03:00Z", host: "h1", mission: "m1", from: "c", kind: "done", msg: "fresh" })}\n`,
          "utf8",
        );
        const snapTruncated = yield* service.snapshot();
        expect(snapTruncated.entries).toHaveLength(1);
        expect(snapTruncated.entries[0]?.msg).toBe("fresh");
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
});
