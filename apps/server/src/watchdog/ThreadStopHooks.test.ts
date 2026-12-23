import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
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

  it.effect(
    "Orchestrator signals ThreadStopHooks on thread.stop, departing handoff, thread.archive and thread.delete; run.interrupt and replay do not",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const hooks = yield* ThreadStopHooks.ThreadStopHooks;
        const stopped: Array<ThreadId> = [];
        yield* hooks.register((id) => Effect.sync(() => void stopped.push(id)));

        const createThread = (threadId: ThreadId) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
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

        const threadId = ThreadId.make("thread:orchestrator-stop");
        yield* createThread(threadId);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:orchestrator-stop"),
          threadId,
          messageId: MessageId.make("message:orchestrator-stop"),
          text: "first",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("interrupt:orchestrator-stop"),
          threadId,
          runId: run.id,
        });
        // A run interrupt (steer) must leave background watchdog commands alone.
        assert.deepStrictEqual(stopped, []);
        assert.isUndefined(
          (yield* orchestrator.getThreadProjection(threadId)).thread.lastStoppedAt,
        );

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

        const movedThreadId = ThreadId.make("thread:orchestrator-departing");
        yield* createThread(movedThreadId);
        const departingCommand = {
          type: "thread.handoff.update" as const,
          commandId: CommandId.make("departing:orchestrator-stop"),
          threadId: movedThreadId,
          expected: null,
          handoff: {
            state: "departing" as const,
            handoffId: "stop-hooks-move",
            environmentId: EnvironmentId.make("box"),
            label: "Box",
            projectId: ProjectId.make("project:thread-stop-hooks"),
          },
        };
        yield* orchestrator.dispatch(departingCommand);
        assert.deepStrictEqual(stopped, [threadId, movedThreadId]);

        // Replaying the departing commandId must not fire stop hooks a second time.
        yield* orchestrator.dispatch(departingCommand);
        assert.deepStrictEqual(stopped, [threadId, movedThreadId]);

        const departed = yield* orchestrator.getThreadProjection(movedThreadId);
        assert.isDefined(departed.thread.lastStoppedAt);
        assert.isNotNull(departed.thread.lastStoppedAt);

        // If the move is then refused (failed) and later cleared, the departure stop time stays
        // persisted so already-cancelled background work does not reappear.
        yield* orchestrator.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("refused:orchestrator-stop"),
          threadId: movedThreadId,
          expected: "departing",
          handoff: {
            state: "failed",
            handoffId: "stop-hooks-move",
            environmentId: EnvironmentId.make("box"),
            label: "Box",
            lastError: "Move refused.",
          },
        });
        const afterFailedMove = yield* orchestrator.getThreadProjection(movedThreadId);
        assert.strictEqual(afterFailedMove.thread.handoff?.state, "failed");
        assert.deepStrictEqual(afterFailedMove.thread.lastStoppedAt, departed.thread.lastStoppedAt);

        yield* orchestrator.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("cleared:orchestrator-stop"),
          threadId: movedThreadId,
          expected: "failed",
          handoff: null,
        });
        const afterClearedMove = yield* orchestrator.getThreadProjection(movedThreadId);
        assert.isUndefined(afterClearedMove.thread.handoff);
        assert.deepStrictEqual(
          afterClearedMove.thread.lastStoppedAt,
          departed.thread.lastStoppedAt,
        );

        const archivedThreadId = ThreadId.make("thread:orchestrator-archived");
        yield* createThread(archivedThreadId);
        const archiveCommand = {
          type: "thread.archive" as const,
          commandId: CommandId.make("archive:orchestrator-stop"),
          threadId: archivedThreadId,
        };
        yield* orchestrator.dispatch(archiveCommand);
        yield* orchestrator.dispatch(archiveCommand);
        assert.deepStrictEqual(stopped, [threadId, movedThreadId, archivedThreadId]);

        const deleteCommand = {
          type: "thread.delete" as const,
          commandId: CommandId.make("delete:orchestrator-stop"),
          threadId,
        };
        yield* orchestrator.dispatch(deleteCommand);
        yield* orchestrator.dispatch(deleteCommand);
        assert.deepStrictEqual(stopped, [threadId, movedThreadId, archivedThreadId, threadId]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
