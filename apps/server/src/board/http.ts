import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  BOARD_STREAM_PATH,
  BoardMcpReadResult,
  BoardStreamEvent,
  type BoardEntry,
  type BoardSnapshotResponse,
} from "@t3tools/contracts/agentChat";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { requestUrl } from "../requestUrl.ts";
import * as BoardStreamService from "./BoardStreamService.ts";

const encodeStreamEvent = Schema.encodeEffect(Schema.fromJsonString(BoardStreamEvent));

const MIN_SNAPSHOT_LIMIT = 1;
const DEFAULT_SNAPSHOT_LIMIT = 200;
const MAX_SNAPSHOT_LIMIT = 500;

const parseOptionalNonNegativeInt = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return parsed;
};

const clampSnapshotLimit = (raw: string | undefined): number => {
  const parsed = parseOptionalNonNegativeInt(raw);
  return Math.min(
    MAX_SNAPSHOT_LIMIT,
    Math.max(MIN_SNAPSHOT_LIMIT, parsed ?? DEFAULT_SNAPSHOT_LIMIT),
  );
};

const mergePeerEntries = (
  local: BoardSnapshotResponse,
  peerSnapshots: ReadonlyArray<BoardSnapshotResponse>,
  limit: number,
): BoardSnapshotResponse => {
  if (peerSnapshots.length === 0) return local;
  const byId = new Map<string, BoardEntry>();
  for (const entry of local.entries) byId.set(entry.id, entry);
  for (const snap of peerSnapshots) {
    for (const entry of snap.entries) {
      if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
  }
  const merged = [...byId.values()].sort((a, b) => a.ts.localeCompare(b.ts));
  const handoffs = [...local.handoffs, ...peerSnapshots.flatMap((snap) => snap.handoffs)];
  return {
    ...local,
    entries: merged.length > limit ? merged.slice(-limit) : merged,
    handoffs,
  };
};

export const boardHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "board",
  Effect.fnUntraced(function* (handlers) {
    const board = yield* BoardStreamService.BoardStreamService;
    const peerLinksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);
    const peerMcpOpt = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);

    return handlers
      .handle(
        "snapshot",
        Effect.fn("environment.board.snapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const limit = clampSnapshotLimit(args.query.limit);
          const sinceCursor = parseOptionalNonNegativeInt(args.query.sinceCursor);
          const localSnap = yield* board
            .snapshot({
              mission: args.query.mission,
              kind: args.query.kind,
              limit,
              sinceCursor,
            })
            .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));

          if (
            args.query.includePeers === "true" &&
            Option.isSome(peerLinksOpt) &&
            Option.isSome(peerMcpOpt)
          ) {
            const peerLinks = peerLinksOpt.value;
            const peerMcp = peerMcpOpt.value;
            const links = yield* peerLinks.list.pipe(Effect.orElseSucceed(() => []));
            const peerSnapshots = yield* Effect.forEach(
              links,
              (link) =>
                peerMcp
                  .call({
                    environmentId: link.environmentId,
                    tool: "t3_board_read",
                    arguments: {
                      ...(args.query.mission ? { mission: args.query.mission } : {}),
                      ...(args.query.kind ? { kind: args.query.kind } : {}),
                      limit,
                    },
                    limits: { runtimeMode: "approval-required", interactionMode: "default" },
                    success: BoardMcpReadResult,
                  })
                  .pipe(
                    Effect.timeoutOption(Duration.seconds(3)),
                    Effect.map(Option.getOrUndefined),
                    Effect.orElseSucceed(() => undefined),
                  ),
              { concurrency: 4 },
            );
            const validPeerSnaps = peerSnapshots.filter(
              (snap): snap is BoardSnapshotResponse => snap !== undefined,
            );
            return mergePeerEntries(localSnap, validPeerSnaps, limit);
          }

          return localSnap;
        }),
      )
      .handle(
        "post",
        Effect.fn("environment.board.post")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          // Authenticated browser/client posts are stamped server-side as user-authored.
          return yield* board.post(args.payload, { authorKind: "user" }).pipe(
            Effect.catchTags({
              BoardPathValidationError: () => failEnvironmentInvalidRequest("invalid_command"),
              BoardOperationError: (error) => failEnvironmentInternal("internal_error", error),
            }),
          );
        }),
      );
  }),
);

export const boardStreamRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const board = yield* BoardStreamService.BoardStreamService;
    const sessionsOpt = yield* Effect.serviceOption(SessionStore.SessionStore);

    return HttpRouter.add(
      "GET",
      BOARD_STREAM_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.result);
        if (session._tag === "Failure") {
          return HttpServerResponse.empty({ status: 401 });
        }
        if (!session.success.scopes.includes(AuthOrchestrationReadScope)) {
          return HttpServerResponse.empty({ status: 403 });
        }

        const url = Option.getOrUndefined(requestUrl(request));
        const queryCursor = url?.searchParams.get("cursor") ?? undefined;
        const headerCursor = request.headers["last-event-id"];
        const sinceCursor = parseOptionalNonNegativeInt(queryCursor ?? headerCursor);

        const rawStream = yield* board
          .subscribe(sinceCursor)
          .pipe(Effect.orElseSucceed(() => undefined));

        if (!rawStream) {
          return HttpServerResponse.empty({ status: 500 });
        }

        // Interrupt open SSE streams immediately when the session is revoked or expires.
        const principal = session.success;
        const guardedStream =
          Option.isSome(sessionsOpt) && principal.sessionId !== undefined
            ? rawStream.pipe(
                Stream.interruptWhen(
                  sessionsOpt.value
                    .awaitInvalidation(principal.sessionId, principal.proofKeyThumbprint)
                    .pipe(Effect.orElseSucceed(() => undefined)),
                ),
              )
            : rawStream;

        return eventStreamResponse(guardedStream, encodeStreamEvent);
      }),
    );
  }),
);
