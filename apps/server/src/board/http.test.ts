// oxlint-disable effecttsgo/node-builtin-import -- Temp directory fixtures seed the real BoardStreamService for HTTP tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { BoardMcpReadInput, type BoardSnapshotResponse } from "@t3tools/contracts/agentChat";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as BoardStreamService from "./BoardStreamService.ts";
import { boardHttpApiLayer } from "./http.ts";

class BoardTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.board) {}
const decodeMcpReadInput = Schema.decodeUnknownEffect(BoardMcpReadInput);

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && NodeFS.existsSync(dir)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const peerEntry = {
  id: "peer-1",
  ts: "2026-12-22T10:01:00Z",
  host: "peer",
  mission: "m1",
  from: "b",
  kind: "status" as const,
  msg: "peer message",
  seq: 1,
};

const baseTelemetry = {
  hostname: "test",
  memoryUsedBytes: 100,
  memoryTotalBytes: 1000,
  loadAvg1m: 0.1,
  sampledAt: "2026-12-22T10:00:00Z",
};

describe("board HTTP snapshot", () => {
  it.live("clamps snapshot limit to 1..500 once for local and peer reads", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-board-http-"));
      tempDirs.push(root);
      const boardPath = NodePath.join(root, "board.jsonl");
      NodeFS.writeFileSync(
        boardPath,
        `${JSON.stringify({
          id: "local-1",
          ts: "2026-12-22T10:00:00Z",
          host: "local",
          mission: "m1",
          from: "a",
          kind: "status",
          msg: "local message",
        })}\n`,
        "utf8",
      );

      const peerId = EnvironmentId.make("env-peer-1");
      const seenLocalLimits: Array<number | undefined> = [];
      const seenPeerLimits: Array<unknown> = [];

      const realBoard = yield* BoardStreamService.makeBoardStreamService({
        primaryBoardPath: boardPath,
        allowedRoots: [root],
        pollIntervalMs: 60_000,
        enableGpuProbe: false,
      });
      const boardLayer = Layer.succeed(BoardStreamService.BoardStreamService, {
        ...realBoard,
        snapshot: (opts) => {
          seenLocalLimits.push(opts?.limit);
          return realBoard.snapshot(opts);
        },
      });

      const peerLinksLayer = Layer.succeed(PeerLinks.PeerLinks, {
        list: Effect.succeed([{ environmentId: peerId, label: "peer" }] as never),
      } as unknown as PeerLinks.PeerLinks["Service"]);

      const peerMcpLayer = Layer.succeed(PeerMcpClient.PeerMcpClient, {
        call: (req: { readonly arguments: Record<string, unknown> }) => {
          seenPeerLimits.push(req.arguments.limit);
          return decodeMcpReadInput({ environmentId: peerId, ...req.arguments }).pipe(
            Effect.as({
              entries: [peerEntry],
              cursor: 1,
              sources: [],
              handoffs: [],
              telemetry: baseTelemetry,
            } satisfies BoardSnapshotResponse),
          );
        },
      } as unknown as PeerMcpClient.PeerMcpClient["Service"]);

      const authLayer = Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
        Effect.suspend(() =>
          effect.pipe(
            Effect.provideService(EnvironmentAuthenticatedPrincipal, {
              sessionId: AuthSessionId.make("test-session"),
              subject: "test",
              method: "bearer-access-token",
              scopes: new Set<AuthEnvironmentScope>(["orchestration:read"]),
            }),
          ),
        ),
      );

      const routesLayer = HttpApiBuilder.layer(BoardTestApi).pipe(
        Layer.provide(boardHttpApiLayer),
        Layer.provide(authLayer),
        Layer.provide(boardLayer),
        Layer.provide(peerLinksLayer),
        Layer.provide(peerMcpLayer),
        Layer.provideMerge(
          HttpPlatform.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            Layer.provideMerge(Etag.layerWeak),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const webHandler = HttpRouter.toWebHandler(routesLayer, { disableLogger: true });
      yield* Effect.promise(async () => {
        try {
          const overRes = await webHandler.handler(
            new Request("http://127.0.0.1/api/board/snapshot?includePeers=true&limit=1000"),
            Context.empty(),
          );
          const overBody = (await overRes.json()) as BoardSnapshotResponse;
          expect(overBody.entries.map((e) => e.id)).toEqual(["local-1", "peer-1"]);

          const zeroRes = await webHandler.handler(
            new Request("http://127.0.0.1/api/board/snapshot?includePeers=true&limit=0"),
            Context.empty(),
          );
          const zeroBody = (await zeroRes.json()) as BoardSnapshotResponse;
          expect(zeroBody.entries.map((e) => e.id)).toEqual(["peer-1"]);

          expect(seenLocalLimits).toEqual([500, 1]);
          expect(seenPeerLimits).toEqual([500, 1]);
        } finally {
          await webHandler.dispose();
        }
      });
    }).pipe(Effect.scoped),
  );
});
