import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as SessionSearch from "../../../phase2/search/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as Phase2SearchHandlers from "./handlers.ts";
import { Phase2SearchToolkit } from "./tools.ts";

const own = ProjectId.make("project-own");
const named = ProjectId.make("project-named");
const threadId = ThreadId.make("thread-caller");

const scopeFor = (inThread: boolean): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "caller",
  thread: inThread
    ? {
        threadId,
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      }
    : undefined,
  client: inThread ? undefined : { sessionId: "client", label: "Client", access: "read-only" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

it.effect("searches the named projects, else the caller's own, else all outside a thread", () => {
  const searched: Array<ReadonlyArray<ProjectId> | undefined> = [];
  const sessions = Layer.succeed(
    SessionSearch.SessionSearch,
    SessionSearch.SessionSearch.of({
      search: (input) => {
        searched.push(input.projectIds);
        return Effect.succeed({ hits: [] });
      },
      sync: Effect.void,
    }),
  );
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: own,
      title: "Caller",
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-01T10:00:00.000Z",
      payload_json: "{}",
    })}`;
    const toolkit = yield* Phase2SearchToolkit;
    const call = (inThread: boolean, input: { readonly projectIds?: ReadonlyArray<ProjectId> }) =>
      toolkit
        .handle("t3_session_search", { query: "word", ...input })
        .pipe(
          Stream.unwrap,
          Stream.runDrain,
          Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(inThread)),
        );
    yield* call(true, { projectIds: [named] });
    yield* call(true, {});
    yield* call(false, {});
    yield* sql`DELETE FROM orchestration_v2_projection_threads`;
    yield* call(true, {});
    assert.deepStrictEqual(searched, [[named], [own], undefined, []]);
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(Phase2SearchHandlers.layer).pipe(
        Layer.provideMerge(Layer.merge(SqlitePersistence.layerMemory, sessions)),
      ),
    ),
  );
});
