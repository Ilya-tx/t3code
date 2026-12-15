import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadStopHooks from "./ThreadStopHooks.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for thread stop hooks"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  ThreadStopHooks.layer,
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-stop-hooks" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

describe("ThreadStopHooks", () => {
  it.effect("registers for a scope and isolates a failing hook", () =>
    Effect.gen(function* () {
      const hooks = yield* ThreadStopHooks.ThreadStopHooks;
      const seen: Array<ThreadId> = [];
      const first = ThreadId.make("thread:stop-hook-1");
      const second = ThreadId.make("thread:stop-hook-2");

      const childScope = yield* Scope.make();
      yield* hooks
        .register((threadId) => Effect.sync(() => void seen.push(threadId)))
        .pipe(Scope.provide(childScope));
      yield* hooks.register(() => Effect.die("hook failure"));

      yield* hooks.stopped(first);
      assert.deepStrictEqual(seen, [first]);

      yield* Scope.close(childScope, Exit.void);
      yield* hooks.stopped(second);
      assert.deepStrictEqual(seen, [first]);
    }).pipe(Effect.scoped, Effect.provide(ThreadStopHooks.layer)),
  );

  it.effect("Orchestrator signals ThreadStopHooks on thread.stop once per command", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const hooks = yield* ThreadStopHooks.ThreadStopHooks;
      const threadId = ThreadId.make("thread:orchestrator-stop");
      const stopped: Array<ThreadId> = [];
      yield* hooks.register((id) => Effect.sync(() => void stopped.push(id)));

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:orchestrator-stop"),
        threadId,
        projectId: ProjectId.make("project:thread-stop-hooks"),
        title: "stop hook test",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const stopCommand = {
        type: "thread.stop" as const,
        commandId: CommandId.make("stop:orchestrator-stop"),
        threadId,
      };
      yield* orchestrator.dispatch(stopCommand);
      assert.deepStrictEqual(stopped, [threadId]);

      // Replaying the same commandId must not fire stop hooks a second time.
      yield* orchestrator.dispatch(stopCommand);
      assert.deepStrictEqual(stopped, [threadId]);

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.isDefined(projection.thread.lastStoppedAt);
      assert.isNotNull(projection.thread.lastStoppedAt);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
