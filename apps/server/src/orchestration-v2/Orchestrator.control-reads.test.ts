import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  MessageId,
  EventId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
type Tail<T extends ReadonlyArray<unknown>> = T extends readonly [unknown, ...infer Rest]
  ? Rest
  : never;
const makeTestLayerWith = (
  options: { readonly continuationRequests?: Layer.Layer<never> },
  wrapProjectionStore?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape,
  testAdapter = adapter,
  ...otherAdapters: ReadonlyArray<typeof adapter>
) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "control-reads" },
      ProviderAdapterRegistry.layerFromAdapters([testAdapter, ...otherAdapters]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        ...(wrapProjectionStore ? { wrapProjectionStore } : {}),
        ...(options.continuationRequests
          ? { continuationRequests: options.continuationRequests }
          : {}),
      },
    ),
  );
const makeTestLayer = (...args: Tail<Parameters<typeof makeTestLayerWith>>) =>
  makeTestLayerWith({}, ...args);
const layerTest = makeTestLayer();
const liveSessionAdapter: typeof adapter = {
  ...adapter,
  openSession: ({ providerSessionId, runtimePolicy }) =>
    Effect.map(
      DateTime.now,
      (now) =>
        ({
          instanceId,
          driver: adapter.driver,
          providerSessionId,
          providerSession: {
            id: providerSessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: runtimePolicy.cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
        }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
    ),
};
const layerLiveSessionTest = makeTestLayer(undefined, liveSessionAdapter);

it.effect.each(
  (["provider.switch", "thread.model-selection.set"] as const).flatMap((type) =>
    [
      { active: true, selectionChange: "instance" },
      { active: false, selectionChange: "instance" },
      { active: true, selectionChange: "next-turn" },
      { active: true, selectionChange: "restart" },
    ].map((scenario) => ({ type, ...scenario })),
  ),
)("$type $selectionChange ($active)", ({ type, active, selectionChange }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:instance-switch");
    const now = yield* DateTime.now;
    const sessionId = ProviderSessionId.make("session:instance-switch");
    const providerThreadId = ProviderThreadId.make("provider-thread:instance-switch");
    const runId = RunId.make("run:instance-switch");
    const nodeId = NodeId.make("node:instance-switch");
    const attemptId = RunAttemptId.make("attempt:instance-switch");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-instance-switch"),
      threadId,
      projectId: ProjectId.make("project:instance-switch"),
      title: "Instance switch",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("instance-switch:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("instance-switch:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: adapter.driver,
          nativeId: "native:instance-switch",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    if (active) {
      yield* projections.apply({
        id: EventId.make("instance-switch:run"),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:instance-switch"),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("instance-switch:turn"),
        type: "provider-turn.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:instance-switch"),
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver: adapter.driver, nativeId: "native:turn", strength: "strong" },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
    }
    const before = yield* projections.getThreadProjection(threadId);
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    const commandId = CommandId.make("switch-instance");
    const target = {
      instanceId:
        selectionChange === "instance" ? ProviderInstanceId.make("codex-other") : instanceId,
      model: selectionChange === "instance" ? modelSelection.model : "gpt-6",
    };
    const outcome = yield* orchestrator
      .dispatch({
        type,
        commandId,
        threadId,
        modelSelection: target,
      })
      .pipe(Effect.result);
    const after = yield* projections.getThreadProjection(threadId);
    if (active && selectionChange !== "next-turn") {
      assert.deepEqual(
        after,
        before,
        "a refused switch must preserve the turn, session and selection",
      );
      assert.deepEqual(
        yield* outbox.listByCommandId(commandId),
        [],
        "a refused switch must not release the provider session",
      );
      assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
      assert.ok(Result.isFailure(outcome));
      assert.instanceOf(outcome.failure, Orchestrator.OrchestratorProviderSelectionBusyError);
    } else {
      assert.ok(Result.isSuccess(outcome));
      assert.deepEqual(after.thread.modelSelection, target);
      assert.equal(after.thread.providerInstanceId, target.instanceId);
      assert.deepEqual(after.runs, before.runs);
      assert.deepEqual(after.providerTurns, before.providerTurns);
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "instance-switch" },
          ProviderAdapterRegistry.layerFromAdapters([
            {
              ...adapter,
              planSelectionTransition: () =>
                Effect.succeed(
                  selectionChange === "restart"
                    ? { type: "restart_session" as const }
                    : { type: "apply_on_next_turn" as const },
                ),
            },
            { ...adapter, instanceId: ProviderInstanceId.make("codex-other") },
          ]),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ),
    ),
  ),
);

it.effect(
  "records approval feedback and targets only its runtime request without dispatching a parent turn",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:approval-feedback");
      const sessionId = ProviderSessionId.make("session:approval-feedback");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-approval-feedback"),
        threadId,
        projectId: ProjectId.make("project:approval-feedback"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* projections.apply({
        id: EventId.make("session:approval-feedback"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      for (const name of ["child", "other"]) {
        yield* projections.apply({
          id: EventId.make(`request:${name}`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make(name),
            nodeId: NodeId.make(`node:${name}`),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: sessionId,
              supportsFeedback: name === "child",
            },
            createdAt: now,
            resolvedAt: null,
          },
        });
      }
      yield* projections.apply({
        id: EventId.make("item:project-approval"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("item:project-approval"),
          threadId,
          runId: null,
          nodeId: NodeId.make("node:child"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          title: null,
          status: "waiting",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "approval_request",
          requestId: RuntimeRequestId.make("child"),
          requestKind: "mcp-elicitation",
          options: [
            { decision: "acceptAlways", label: "Always allow in this project", scope: "project" },
          ],
        },
      });
      const commandId = CommandId.make("respond:approval-feedback");
      const feedback = "Run it in a safer manner.";
      for (const [index, invalid] of [
        { requestId: RuntimeRequestId.make("other"), decision: "decline" as const, feedback },
        { requestId: RuntimeRequestId.make("child"), decision: "accept" as const, feedback },
        { requestId: RuntimeRequestId.make("child"), decision: "decline" as const, feedback: "  " },
      ].entries()) {
        const rejectedId = CommandId.make(`invalid-feedback:${index}`);
        const rejected = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: rejectedId,
            threadId,
            ...invalid,
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(rejected));
        assert.deepEqual(yield* outbox.listByCommandId(rejectedId), []);
      }
      const unauthorized = CommandId.make("respond:remember-without-settings-scope");
      const rememberResult = yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: unauthorized,
          threadId,
          requestId: RuntimeRequestId.make("child"),
          decision: "acceptAlways",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(rememberResult));
      assert.deepEqual(yield* outbox.listByCommandId(unauthorized), []);
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId: RuntimeRequestId.make("child"),
        decision: "decline",
        feedback,
      });
      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(
        projection.runtimeRequests.find((request) => request.id === "child")?.feedback,
        feedback,
      );
      assert.equal(
        projection.runtimeRequests.find((request) => request.id === "other")?.status,
        "pending",
      );
      assert.equal(projection.messages.at(-1)?.text, feedback);
      const feedbackMessageId = MessageId.make("approval-feedback:child");
      assert.ok(
        projection.visibleTurnItems.some(
          ({ item }) =>
            item.type === "user_message" &&
            item.messageId === feedbackMessageId &&
            item.text === feedback,
        ),
      );
      const history = yield* projections.getTimelinePage(threadId, { limit: 20, view: "messages" });
      assert.ok(
        history.items.some(
          ({ item }) =>
            item.type === "user_message" &&
            item.messageId === feedbackMessageId &&
            item.text === feedback,
        ),
      );
      assert.equal(projection.runs.length, 0);
      assert.deepEqual(
        (yield* outbox.listByCommandId(commandId)).map((effect) => effect.request),
        [
          {
            type: "runtime-request.respond",
            providerSessionId: sessionId,
            requestId: RuntimeRequestId.make("child"),
            decision: "decline",
            feedback,
          },
        ],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a change to a thread's tool overrides waits for its work and replaces its session", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:tool-overrides");
    const sessionId = ProviderSessionId.make("session:tool-overrides");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-tool-overrides"),
      threadId,
      projectId: ProjectId.make("project:tool-overrides"),
      title: "Tools",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("session:tool-overrides"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const request = (status: "pending" | "resolved") =>
      projections.apply({
        id: EventId.make(`request:tool-overrides:${status}`),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("tool-overrides"),
          nodeId: NodeId.make("node:tool-overrides"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status,
          responseCapability: {
            type: "live",
            providerSessionId: sessionId,
            supportsFeedback: false,
          },
          createdAt: now,
          resolvedAt: status === "resolved" ? now : null,
        },
      });
    const setOverrides = (commandId: CommandId) =>
      orchestrator.dispatch({
        type: "thread.tool-overrides.set",
        commandId,
        threadId,
        toolOverrides: { mcpServers: { github: true } },
      });

    yield* request("pending");
    const busy = CommandId.make("tool-overrides:busy");
    assert.isTrue(Result.isFailure(yield* setOverrides(busy).pipe(Effect.result)));
    assert.deepEqual(yield* outbox.listByCommandId(busy), []);

    yield* request("resolved");
    const changed = CommandId.make("tool-overrides:changed");
    yield* setOverrides(changed);
    assert.deepEqual((yield* projections.getThreadProjection(threadId)).thread.toolOverrides, {
      mcpServers: { github: true },
    });
    assert.deepEqual(
      (yield* outbox.listByCommandId(changed)).map((effect) => effect.request),
      [{ type: "provider-session.detach", providerSessionId: sessionId, detail: "Tools changed." }],
    );
    // The same switches again leave the session alone.
    const unchanged = CommandId.make("tool-overrides:unchanged");
    yield* setOverrides(unchanged);
    assert.deepEqual(yield* outbox.listByCommandId(unchanged), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("marks a never-visited thread's first completion unread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:completion-watermark");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-completion-watermark"),
      threadId,
      projectId: ProjectId.make("project:completion-watermark"),
      title: "Background task",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    assert.isNull((yield* projections.getThreadShell(threadId))?.lastVisitedAt);
    const dispatch = (id: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        text: "Run in the background",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "agent",
        creationSource: "mcp",
      });
    yield* TestClock.adjust("1 second");
    const dispatchedAt = yield* DateTime.now;
    yield* dispatch("first-completion-watermark");
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt-completion-watermark"),
      threadId,
      runId: (yield* projections.getThreadProjection(threadId)).runs[0]!.id,
    });
    // The run ends in the dispatch's millisecond and must still be unread.
    const ended = yield* projections.getThreadShell(threadId);
    assert.ok(ended?.lastVisitedAt && ended.latestRunCompletedAt);
    assert.equal(
      DateTime.toEpochMillis(ended.lastVisitedAt),
      DateTime.toEpochMillis(dispatchedAt) - 1,
    );
    assert.isAbove(
      DateTime.toEpochMillis(ended.latestRunCompletedAt),
      DateTime.toEpochMillis(ended.lastVisitedAt),
    );

    yield* TestClock.adjust("1 second");
    yield* dispatch("second-completion-watermark");
    assert.deepEqual(
      (yield* projections.getThreadShell(threadId))?.lastVisitedAt,
      ended.lastVisitedAt,
    );
  }).pipe(Effect.provide(layerTest)),
);

const completeAndSnoozeThread = Effect.fn("test.completeAndSnoozeThread")(function* (
  name: string,
  snoozeMinutes: number,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-${name}`),
    threadId,
    projectId: ProjectId.make(`project:${name}`),
    title: "Snoozed completion",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`dispatch-${name}`),
    threadId,
    messageId: MessageId.make(`dispatch-${name}`),
    text: "Run in the background",
    attachments: [],
    dispatchMode: { type: "defer_start" },
    createdBy: "agent",
    creationSource: "mcp",
  });
  yield* orchestrator.dispatch({
    type: "run.interrupt",
    commandId: CommandId.make(`interrupt-${name}`),
    threadId,
    runId: (yield* projections.getThreadProjection(threadId)).runs[0]!.id,
  });
  const completedAt = (yield* projections.getThreadProjection(threadId)).runs.at(-1)?.completedAt;
  assert.ok(completedAt);
  yield* TestClock.adjust("1 second");
  const snoozedUntil = DateTime.add(yield* DateTime.now, { minutes: snoozeMinutes });
  yield* orchestrator.dispatch({
    type: "thread.snooze",
    commandId: CommandId.make(`snooze-${name}`),
    threadId,
    snoozedUntil: DateTime.formatIso(snoozedUntil),
  });
  return { threadId, completedAt, snoozedUntil };
});

it.effect("mark unread leaves a future snooze untouched", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, completedAt } = yield* completeAndSnoozeThread(
      "mark-unread-future-snooze",
      60,
    );
    yield* TestClock.adjust("1 minute");
    yield* orchestrator.dispatch({
      type: "thread.visit",
      commandId: CommandId.make("visit-snoozed"),
      threadId,
      visitedAt: DateTime.formatIso(yield* DateTime.now),
    });
    const visited = yield* projections.getThread(threadId);
    assert.isNotNull(visited.snoozedUntil);

    yield* orchestrator.dispatch({
      type: "thread.mark-unread",
      commandId: CommandId.make("mark-unread-future-snooze"),
      threadId,
    });
    assert.deepEqual(yield* projections.getThread(threadId), {
      ...visited,
      lastVisitedAt: DateTime.subtract(completedAt, { milliseconds: 1 }),
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "dispatches metadata, queue resume and request controls without hydrating unrelated history",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:control-dispatch");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-control"),
        threadId,
        projectId: ProjectId.make("project:control-dispatch"),
        title: "Before",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      for (const enabled of [false, true]) {
        yield* orchestrator.dispatch({
          type: "thread.auto-settle.set",
          commandId: CommandId.make(`auto-settle-${enabled}`),
          threadId,
          enabled,
        });
        const updated = yield* projections.getThreadProjection(threadId);
        assert.equal(updated.thread.autoSettleDisabledAt == null, enabled);
        const shell = yield* projections.getThreadShell(threadId);
        assert.ok(shell);
        assert.equal(shell.autoSettleDisabledAt == null, enabled);
      }
      yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('obsolete', ${threadId}, NULL, NULL, 'assistant', 0, ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      assert.equal((yield* Effect.exit(projections.getThreadProjection(threadId)))._tag, "Failure");
      yield* sql`UPDATE orchestration_v2_projection_messages SET role = 'user' WHERE message_id = 'obsolete'`;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-empty-queue"),
        threadId,
      });
      yield* sql`UPDATE orchestration_v2_projection_messages SET role = 'assistant' WHERE message_id = 'obsolete'`;
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename-control"),
        threadId,
        title: "After",
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("mode-control"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("model-control"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-6" },
      });
      const sessionId = ProviderSessionId.make("session:control-dispatch");
      yield* projections.apply({
        id: EventId.make("attach-control"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: "gpt-6",
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      for (const mode of ["live", "message"] as const) {
        const requestId = RuntimeRequestId.make(`request:${mode}`);
        yield* projections.apply({
          id: EventId.make(`request:${mode}`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: NodeId.make(`node:${mode}`),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability:
              mode === "live"
                ? { type: "live", providerSessionId: sessionId }
                : { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
        const nodeId = NodeId.make(`node:${mode}`);
        yield* projections.apply({
          id: EventId.make(`node:${mode}`),
          type: "node.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        });
        yield* projections.apply({
          id: EventId.make(`item:${mode}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:${mode}`),
            threadId,
            runId: null,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: mode === "live" ? 1 : 2,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request",
            requestId,
            // "invalid" keeps the value checks below from failing on the key instead.
            questions: ["text", "list", "codex", "invalid"].map((id) => ({
              id,
              header: id,
              question: id,
              options: [],
            })),
          },
        });
        const answers = { text: "Blue", list: ["Red"], codex: { answers: ["Green"] } };
        const normalizedAnswers = { ...answers, codex: ["Green"] };
        if (mode === "live") {
          const pending = yield* projections.getRuntimeResponseContext(threadId, requestId);
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          for (const [index, value] of [
            null,
            42,
            { choice: "Blue" },
            ["Blue", 42],
            { answers: [42] },
          ].entries()) {
            const commandId = CommandId.make(`invalid-answer:${index}`);
            const result = yield* orchestrator
              .dispatch({
                type: "runtime-request.respond",
                commandId,
                threadId,
                requestId,
                answers: { ...answers, invalid: value },
              })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(result));
            assert.deepEqual(
              yield* projections.getRuntimeResponseContext(threadId, requestId),
              pending,
            );
            assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
            assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
          }
        }
        if (mode === "live") {
          yield* orchestrator.dispatch({
            type: "thread.snooze",
            commandId: CommandId.make("snooze-live-control"),
            threadId,
            snoozedUntil: "2099-07-25T09:00:00.000Z",
          });
        }
        yield* orchestrator.dispatch(
          mode === "live"
            ? {
                type: "runtime-request.respond",
                commandId: CommandId.make(`respond:${mode}`),
                threadId,
                requestId,
                answers,
              }
            : {
                type: "thread.user-input.dismiss",
                commandId: CommandId.make(`respond:${mode}`),
                threadId,
                requestId,
              },
        );
        assert.equal(
          (yield* projections.getRuntimeRequest(threadId, requestId))?.status,
          "resolved",
        );
        const response = yield* projections.getRuntimeResponseContext(threadId, requestId);
        assert.equal(response.node?.status, mode === "live" ? "completed" : "cancelled");
        assert.equal(response.item?.status, mode === "live" ? "completed" : "cancelled");
        if (mode === "live") {
          assert.isNull((yield* projections.getThread(threadId)).snoozedUntil);
          assert.isNull((yield* projections.getThread(threadId)).snoozedAt);
          assert.deepEqual(response.request?.answers, normalizedAnswers);
          assert.equal(response.item?.type, "user_input_request");
          if (response.item?.type === "user_input_request") {
            assert.deepEqual(response.item.questionAnswer?.answers, normalizedAnswers);
          }
          const effects = yield* outbox.listByCommandId(CommandId.make(`respond:${mode}`));
          assert.deepEqual(
            effects.map((effect) => effect.request),
            [
              {
                type: "runtime-request.respond",
                providerSessionId: sessionId,
                requestId,
                answers: normalizedAnswers,
              },
            ],
          );
        }
      }
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("workspace-control"),
        threadId,
        worktreePath: "/new-repo",
      });
      const thread = yield* projections.getThread(threadId);
      assert.equal(thread.title, "After");
      assert.equal(thread.modelSelection.model, "gpt-6");
      assert.equal(thread.runtimeMode, "approval-required");
      assert.deepEqual(
        (yield* projections.getThreadProviderContext(threadId)).providerSessions,
        [],
      );
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          type, status, ordinal, updated_at, payload_json)
        VALUES ('obsolete-output', ${threadId}, NULL, NULL, NULL, NULL,
          'command_execution', 'completed', 900, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_plans
        (plan_id, thread_id, run_id, node_id, kind, status, payload_json)
        VALUES ('obsolete-plan', ${threadId}, NULL, 'old-node', 'proposed', 'completed', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_handoffs
        (context_handoff_id, thread_id, target_run_id, to_provider_thread_id, strategy, status, updated_at, payload_json)
        VALUES ('obsolete-handoff', ${threadId}, 'old-run', 'old-provider-thread', 'full_thread_summary', 'ready', ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      for (const status of [
        "resolved_native",
        "resolved_portable",
        "failed",
        "consumed",
        "superseded",
      ]) {
        yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
          (context_transfer_id, source_thread_id, target_thread_id, target_run_id,
            type, status, updated_at, payload_json)
          VALUES (${`obsolete-transfer:${status}`}, 'old-source', ${threadId}, NULL,
            'merge_back', ${status}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      }
      assert.equal(
        (yield* Effect.exit(projections.getThreadRecords(threadId, ["contextTransfers"])))._tag,
        "Failure",
      );
      // A delegated task that ended and handed its result over.
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
          child_thread_id, origin, status, updated_at, payload_json, completion_delivery_state)
        VALUES ('obsolete-task', ${threadId}, 'old-run', 'old-node', 'codex', 'obsolete-task-thread',
          'old-child', 'app_owned', 'completed', ${DateTime.formatIso(now)}, '{"obsolete":true}',
          'delivered')`;
      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
        VALUES ('obsolete-task', ${threadId}, 'old-run', 'old-node', 'subagent', 'completed',
          '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES ('obsolete-task-thread', 'old-child', 'codex', 'idle', ${DateTime.formatIso(now)},
          '{"obsolete":true}')`;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("dispatch-with-old-history"),
        threadId,
        messageId: MessageId.make("fresh-input"),
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const fresh = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["user_message"],
      });
      assert.isAbove(fresh.turnItems.at(-1)!.ordinal, 900);
      // Archive and deletion read transfer history to find side chats.
      yield* sql`DELETE FROM orchestration_v2_projection_context_transfers
        WHERE target_thread_id = ${threadId}`;
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-with-old-history"),
        threadId,
      });
      // Deletion still reads the thread's tasks.
      yield* sql`DELETE FROM orchestration_v2_projection_subagents
        WHERE subagent_id = 'obsolete-task'`;
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-with-old-history"),
        threadId,
      });
      assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("implements a proposed plan that the command projection leaves out", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:implement-plan");
    const planId = PlanId.make("plan:implement-plan");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-implement-plan"),
      threadId,
      projectId: ProjectId.make("project:implement-plan"),
      title: "Plan",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "plan",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("plan:implement-plan"),
      type: "plan.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: planId,
        threadId,
        runId: null,
        nodeId: NodeId.make("node:implement-plan"),
        kind: "proposed_plan",
        status: "active",
        markdown: "# Plan\n\n1. Do the thing.",
      },
    });

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("implement-plan"),
      threadId,
      messageId: MessageId.make("implement-plan-input"),
      text: "Implement the plan.",
      attachments: [],
      sourcePlanRef: { threadId, planId },
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });

    assert.equal((yield* projections.getPlan(threadId, planId))?.status, "completed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("settles only the stopped run's background work, once", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:settle-binding");
    const providerThreadId = ProviderThreadId.make("provider-thread:settle-binding");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-settle-binding"),
      threadId,
      projectId: ProjectId.make("project:settle-binding"),
      title: "Settle binding",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("settle-binding:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 2,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    const commandItem = (ordinal: number) => TurnItemId.make(`turn-item:settle-binding:${ordinal}`);
    for (const ordinal of [1, 2]) {
      const runId = RunId.make(`run:settle-binding:${ordinal}`);
      const attemptId = RunAttemptId.make(`attempt:settle-binding:${ordinal}`);
      const nodeId = NodeId.make(`node:settle-binding:${ordinal}`);
      const providerTurnId = ProviderTurnId.make(`provider-turn:settle-binding:${ordinal}`);
      yield* projections.apply({
        id: EventId.make(`settle-binding:run:${ordinal}`),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make(`message:settle-binding:${ordinal}`),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:attempt:${ordinal}`),
        type: "run-attempt.created",
        threadId,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:turn:${ordinal}`),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:item:${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: commandItem(ordinal),
          threadId,
          runId,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinal * 10,
          status: "running",
          title: `Background command ${ordinal}`,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "command_execution",
          input: `sleep ${ordinal}`,
        },
      });
    }
    const itemStatuses = Effect.map(projections.getThreadProjection(threadId), (projection) =>
      projection.turnItems
        .flatMap((item) => (item.type === "command_execution" ? [`${item.id}:${item.status}`] : []))
        .toSorted(),
    );
    const settle = {
      type: "thread.background-work.settle",
      commandId: CommandId.make("stop-run-1:background-work-settled"),
      threadId,
      providerThreadId,
      providerTurnId: ProviderTurnId.make("provider-turn:settle-binding:1"),
    } as const;
    yield* orchestrator.dispatch(settle);
    assert.deepEqual(yield* itemStatuses, [
      `${commandItem(1)}:interrupted`,
      `${commandItem(2)}:running`,
    ]);

    const emptySettle = {
      ...settle,
      commandId: CommandId.make("stop-run-1-again:background-work-settled"),
    };
    const first = yield* orchestrator.dispatch(emptySettle);
    assert.lengthOf(first.storedEvents, 0);
    yield* projections.apply({
      id: EventId.make("settle-binding:item:late"),
      type: "turn-item.updated",
      threadId,
      runId: RunId.make("run:settle-binding:1"),
      occurredAt: now,
      payload: {
        id: commandItem(3),
        threadId,
        runId: RunId.make("run:settle-binding:1"),
        nodeId: NodeId.make("node:settle-binding:1"),
        providerThreadId,
        providerTurnId: ProviderTurnId.make("provider-turn:settle-binding:1"),
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 30,
        status: "running",
        title: "Late background command",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "command_execution",
        input: "sleep 3",
      },
    });
    const replayed = yield* orchestrator.dispatch(emptySettle);
    assert.lengthOf(replayed.storedEvents, 0);
    assert.deepEqual(yield* itemStatuses, [
      `${commandItem(1)}:interrupted`,
      `${commandItem(2)}:running`,
      `${commandItem(3)}:running`,
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop ends a stuck native subagent that shares the parent's live session", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const threadId = ThreadId.make("thread:stuck-native");
    const childThreadId = ThreadId.make("thread:stuck-native-child");
    const sessionId = ProviderSessionId.make("session:stuck-native");
    const providerThreadId = ProviderThreadId.make("provider-thread:stuck-native");
    const childProviderThreadId = ProviderThreadId.make("provider-thread:stuck-native-child");
    const providerTurnId = ProviderTurnId.make("provider-turn:stuck-native");
    const runId = RunId.make("run:stuck-native");
    const attemptId = RunAttemptId.make("attempt:stuck-native");
    const nodeId = NodeId.make("node:stuck-native");
    const subagentId = NodeId.make("node:stuck-native-subagent");
    const now = yield* DateTime.now;
    const providerInstanceId = instanceId;
    const { driver } = adapter;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-stuck-native"),
      threadId,
      projectId: ProjectId.make("project:stuck-native"),
      title: "Stuck native subagent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* providerSessions.open({
      threadId,
      providerSessionId: sessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
    const base = { threadId, occurredAt: now };
    for (const [id, appThreadId] of [
      [providerThreadId, threadId],
      [childProviderThreadId, childThreadId],
    ] as const) {
      yield* projections.apply({
        ...base,
        id: EventId.make(`stuck-native:${id}`),
        type: "provider-thread.updated",
        payload: {
          id,
          driver,
          providerInstanceId,
          providerSessionId: sessionId,
          appThreadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:run"),
      type: "run.created",
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make("message:stuck-native"),
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:attempt"),
      type: "run-attempt.created",
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:turn"),
      type: "provider-turn.updated",
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    const subagent = {
      threadId,
      runId,
      origin: "provider_native",
      driver,
      providerInstanceId,
      providerThreadId: childProviderThreadId,
      childThreadId,
      prompt: "",
      title: "worker",
      model: null,
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    } as const;
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:subagent"),
      type: "subagent.updated",
      payload: {
        ...subagent,
        id: subagentId,
        parentNodeId: nodeId,
        createdBy: "agent",
        nativeTaskRef: null,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:item"),
      type: "turn-item.updated",
      runId,
      payload: {
        ...subagent,
        id: TurnItemId.make("turn-item:stuck-native"),
        type: "subagent",
        subagentId,
        nodeId: subagentId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 10,
      },
    });
    yield* orchestrator.dispatch({
      type: "thread.background-work.settle",
      commandId: CommandId.make("stop-stuck-native"),
      threadId,
      providerThreadId,
      providerTurnId,
    });
    const { turnItems } = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      turnItems.flatMap((item) => (item.type === "subagent" ? [item.status] : [])),
      ["interrupted"],
    );
  }).pipe(Effect.provide(layerLiveSessionTest)),
);

it.effect("wakes the parent once when its delegated task asks a question", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const parentThreadId = ThreadId.make("thread:question-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-question-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:question"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-question-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:question-parent"),
      text: "Delegate the research",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-question-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    const requestEvent = (
      eventId: string,
      requestId: string,
      responseCapability: "live" | "message" = "message",
      kind: "user_input" | "command" = "user_input",
      run = childRun,
    ) =>
      ({
        id: EventId.make(eventId),
        type: "runtime-request.updated",
        threadId: task.childThreadId!,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(requestId),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status: "pending",
          responseCapability:
            responseCapability === "live"
              ? { type: "live", providerSessionId: ProviderSessionId.make("session:question") }
              : { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      }) satisfies OrchestrationV2DomainEvent;
    const question = requestEvent("event:question", "request:question", "live");
    const asyncQuestion = requestEvent("event:async-question", "request:async-question");
    const answered = requestEvent("event:answered", "request:answered", "live");
    const approval = requestEvent("event:approval", "request:approval", "message", "command");
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      events: [question, asyncQuestion, answered, approval],
    });

    yield* reactor.handle(question);
    assert.isFalse(
      (yield* projections.getThreadProjection(parentThreadId)).messages.some(
        (message) => message.notification !== undefined,
      ),
    );
    yield* reactor.handle(asyncQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      1,
    );
    yield* reactor.handle(asyncQuestion);
    yield* reactor.handle(answered);
    yield* eventSink.write({
      events: [
        {
          ...answered,
          id: EventId.make("event:answered-resolved"),
          payload: { ...answered.payload, status: "resolved", resolvedAt: now },
        },
      ],
    });
    yield* reactor.handle(answered);
    yield* reactor.handle(approval);

    const wakes = (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
      (message) => message.notification !== undefined,
    );
    assert.include(wakes[0]?.text, "asked a question and is still working");
    assert.deepEqual(
      wakes.map((message) => message.notification),
      [
        {
          source: {
            kind: "delegated_task",
            taskIds: [task.id],
            childThreadId: task.childThreadId!,
          },
          outcome: "updated",
          summary: 'Delegated task "Research the sources" has a question',
        },
      ],
    );

    const wakeRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
      (run) => run.userMessageId === wakes[0]!.id,
    )!;
    assert.equal(wakeRun.status, "queued");
    const resolved = {
      ...asyncQuestion,
      id: EventId.make("event:question-resolved"),
      payload: { ...asyncQuestion.payload, status: "resolved" as const, resolvedAt: now },
    };
    yield* eventSink.write({ events: [resolved] });
    yield* reactor.handle(resolved);
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.id === wakeRun.id,
      )?.status,
      "cancelled",
    );
    const parentCompleted = {
      id: EventId.make("event:question-parent-completed"),
      type: "run.updated",
      threadId: parentThreadId,
      runId: parentRun.id,
      occurredAt: now,
      payload: { ...parentRun, status: "completed", completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    for (const status of [
      "preparing",
      "starting",
      "running",
      "queued",
      "cancelled",
      "rolled_back",
      "interrupted",
    ] as const) {
      yield* reactor.handle({ ...parentCompleted, payload: { ...parentRun, status } });
    }
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["messages"])).messages.length,
      2,
    );
    yield* eventSink.write({ events: [parentCompleted] });
    for (const state of ["disposed", "pending"] as const) {
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:question-task-${state}`),
            type: "subagent.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: {
              ...task,
              // The child's question can reach the store before the task leaves idle.
              status: "idle",
              completionDelivery: { state, observedByRunId: null },
            },
          },
        ],
      });
      yield* reactor.handle(parentCompleted);
      if (state === "disposed") {
        assert.equal(
          (yield* projections.getThreadRecords(parentThreadId, ["messages"])).messages.length,
          2,
        );
      }
    }
    yield* reactor.handle(parentCompleted);
    const caughtUp = (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
      (message) => message.notification !== undefined,
    );
    assert.equal(caughtUp.length, 2);
    assert.equal(
      caughtUp.filter((message) => message.text.includes(`requestId ${question.payload.id}.`))
        .length,
      1,
    );
    assert.include(caughtUp[1]?.text, "is blocked on a question");
    assert.isFalse(
      caughtUp.some((message) => message.text.includes(`requestId ${answered.payload.id}.`)),
    );
    yield* reactor.handle(question);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      2,
    );
    const terminalQuestion = requestEvent(
      "event:terminal-question",
      "request:terminal-question",
      "live",
    );
    yield* eventSink.write({ events: [terminalQuestion] });
    yield* reactor.handle(terminalQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      3,
    );
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:question-parent-running-again"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: { ...parentRun, status: "running", completedAt: null },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "delegated_task.wake-policy",
      commandId: CommandId.make("terminal-question-wait-ended"),
      parentThreadId,
      taskId: task.id,
      completionWake: "always",
    });
    const upgradedQuestion = requestEvent(
      "event:upgraded-question",
      "request:upgraded-question",
      "live",
    );
    yield* eventSink.write({ events: [upgradedQuestion] });
    yield* reactor.handle(upgradedQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      4,
    );
    const waitDelivered = requestEvent("event:wait-delivered", "request:wait-delivered", "live");
    const waitDeliveredParentCompleted = {
      ...parentCompleted,
      id: EventId.make("event:wait-delivered-parent-completed"),
    };
    yield* eventSink.write({ events: [waitDelivered, waitDeliveredParentCompleted] });
    yield* reactor.handle(waitDeliveredParentCompleted);
    assert.isFalse(
      (yield* projections.getThreadProjection(parentThreadId)).messages.some((message) =>
        message.text.includes(`requestId ${waitDelivered.payload.id}.`),
      ),
    );
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:question-followup"),
      events: [
        {
          id: EventId.make("event:question-child-completed"),
          type: "run.updated",
          threadId: task.childThreadId!,
          occurredAt: now,
          payload: { ...childRun, status: "completed", completedAt: now },
        },
        {
          id: EventId.make("event:question-task-completed"),
          type: "subagent.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...task,
            status: "completed",
            result: "Sources researched.",
            completedAt: now,
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("question-followup"),
      threadId: task.childThreadId!,
      messageId: MessageId.make("message:question-followup"),
      text: "Check the sources again",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const followup = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs.find(
      (run) => run.userMessageId === "message:question-followup",
    )!;
    assert.isDefined(followup.delegatedTaskId);
    assert.notEqual(followup.delegatedTaskId, task.id);
    const followupQuestion = requestEvent(
      "event:followup-question",
      "request:followup-question",
      "live",
      "user_input",
      followup,
    );
    yield* eventSink.write({ events: [followupQuestion] });
    yield* reactor.handle(followupQuestion);
    const followupWake = (yield* projections.getThreadRecords(parentThreadId, [
      "messages",
    ])).messages.find((message) =>
      message.text.includes(`requestId ${followupQuestion.payload.id}`),
    )!;
    assert.deepEqual(followupWake.notification?.source, {
      kind: "delegated_task",
      taskIds: [followup.delegatedTaskId],
      childThreadId: task.childThreadId!,
    });
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect("an interrupted task dismisses only its own question, without reading old records", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:interrupted-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-interrupted-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:interrupted"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-interrupted-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:interrupted-parent"),
      text: "Delegate the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-interrupted-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Do the work",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const { subagents } = yield* projections.getThreadRecords(parentThreadId, ["subagents"]);
    const threadId = subagents[0]!.childThreadId!;
    const child = yield* projections.getThreadRecords(threadId, ["runs", "nodes"]);
    const run = child.runs[0]!;
    const rootNode = child.nodes.find((node) => node.id === run.rootNodeId)!;
    const earlierRunId = RunId.make("run:earlier");
    const earlierNodeId = NodeId.make("node:earlier");
    const now = yield* DateTime.now;
    const later = DateTime.add(now, { seconds: 1 });
    const question = (id: string, nodeId: NodeId) => ({
      id: RuntimeRequestId.make(id),
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: { type: "message" as const },
      createdAt: now,
      resolvedAt: null,
    });
    const event = { threadId, occurredAt: now };
    // The run listener skips reconcile commands, so the recovery below finishes the task.
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:interrupted"),
      events: [
        {
          ...event,
          id: EventId.make("event:earlier-node"),
          type: "node.updated",
          runId: earlierRunId,
          nodeId: earlierNodeId,
          payload: {
            ...rootNode,
            id: earlierNodeId,
            rootNodeId: earlierNodeId,
            runId: earlierRunId,
            status: "completed",
            completedAt: now,
          },
        },
        {
          ...event,
          id: EventId.make("event:own-question"),
          type: "runtime-request.updated",
          runId: run.id,
          payload: question("request:own", rootNode.id),
        },
        {
          ...event,
          id: EventId.make("event:earlier-question"),
          type: "runtime-request.updated",
          runId: earlierRunId,
          payload: question("request:earlier", earlierNodeId),
        },
        {
          ...event,
          id: EventId.make("event:interrupted"),
          type: "run.updated",
          runId: run.id,
          occurredAt: later,
          payload: { ...run, status: "interrupted", startedAt: now, completedAt: later },
        },
      ],
    });
    // Reading either of these rows fails.
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json)
      VALUES ('request:obsolete', ${threadId}, ${rootNode.id}, 'command', 'resolved',
        '1969-01-01T00:00:00.000Z', '1969-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_nodes
      (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
      VALUES ('node:obsolete', ${threadId}, ${run.id}, ${rootNode.id}, 'tool_call', 'completed',
        '{"obsolete":true}')`;

    yield* orchestrator.recoverDelegatedTasks;
    const task = yield* projections.getThreadRecords(parentThreadId, ["subagents"]);
    assert.equal(task.subagents[0]?.status, "interrupted");
    const status = (id: string) =>
      projections
        .getRuntimeRequest(threadId, RuntimeRequestId.make(id))
        .pipe(Effect.map((request) => request?.status));
    assert.equal(yield* status("request:own"), "resolved");
    assert.equal(yield* status("request:earlier"), "pending");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("drops a stale question wake", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make("thread:stale-question-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-stale-question-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:stale-question"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-stale-question-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:stale-question-parent"),
      text: "Delegate the proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-stale-question-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Capture the proof",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    const question = {
      id: EventId.make("event:stale-question"),
      type: "runtime-request.updated",
      threadId: task.childThreadId!,
      runId: childRun.id,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:stale-question"),
        nodeId: childRun.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({ events: [question] });
    yield* reactor.handle(question);
    const wake = (yield* projections.getThreadRecords(parentThreadId, ["messages"])).messages.find(
      (message) => message.notification !== undefined,
    )!;
    const wakeRun = () =>
      projections
        .getThreadRecords(parentThreadId, ["runs"])
        .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === wake.id)));
    assert.equal((yield* wakeRun())?.status, "queued");

    // The child finishes without ever resolving its message-capability question.
    const childCompleted = {
      id: EventId.make("event:stale-question-child-completed"),
      type: "run.updated",
      threadId: task.childThreadId!,
      runId: childRun.id,
      occurredAt: now,
      payload: { ...childRun, status: "completed", completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    const taskCompleted = {
      id: EventId.make("event:stale-question-task-completed"),
      type: "subagent.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Proof captured.", completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:stale-question"),
      events: [childCompleted, taskCompleted],
    });
    yield* reactor.handle(childCompleted);
    yield* reactor.handle(taskCompleted);
    assert.equal((yield* wakeRun())?.status, "cancelled");

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("stale-question-followup"),
      threadId: task.childThreadId!,
      messageId: MessageId.make("message:stale-question-followup"),
      text: "Capture another proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const followup = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs.find(
      (run) => run.userMessageId === "message:stale-question-followup",
    )!;
    const followupQuestion = {
      ...question,
      id: EventId.make("event:stale-question-followup"),
      runId: followup.id,
      payload: {
        ...question.payload,
        id: RuntimeRequestId.make("request:stale-question-followup"),
        nodeId: followup.rootNodeId!,
      },
    };
    yield* eventSink.write({ events: [followupQuestion] });
    yield* reactor.handle(followupQuestion);
    const followupWake = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
      (run) =>
        run.userMessageId ===
        `message:delegated-task-question:${parentThreadId}:${followupQuestion.payload.id}`,
    )!;
    assert.equal(followupWake.status, "queued");
    yield* reactor.handle(taskCompleted);
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.id === followupWake.id,
      )?.status,
      "queued",
    );
    yield* projections.apply({
      id: EventId.make("event:followup-question-parent-finished"),
      type: "run.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: { ...parentRun, status: "completed", completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("resume-followup-question"),
      threadId: parentThreadId,
    });
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.id === followupWake.id,
      )?.status,
      "starting",
    );
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect("coalesces 65 queued command wakes into one consolidated turn", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:coalesce-command-wakes");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-coalesce-command-wakes"),
      threadId,
      projectId: ProjectId.make("project:coalesce-command-wakes"),
      title: "Coalesce command wakes",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-coalesce-command-wakes"),
      threadId,
      messageId: MessageId.make("message:coalesce-command-wakes:active"),
      text: "Run background jobs",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const activeRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
    assert.equal(activeRun.status, "starting");

    const labels = Array.from(
      { length: 65 },
      (_, index) => `build-step-${String(index + 1).padStart(3, "0")}`,
    );
    for (const [index, label] of labels.entries()) {
      const failed = index % 10 === 9;
      const summary = failed ? `${label}: failed with exit code 1` : `${label}: finished in 1.0s`;
      const text = `Watchdog watchdog:burst-${index} (${label}) exited with code ${failed ? 1 : 0} after 1.0s.\nCommand: echo ${label}`;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:watchdog:burst-${index}`),
        messageId: MessageId.make(`message:watchdog:burst-${index}`),
        threadId,
        text,
        notification: {
          source: { kind: "command" },
          outcome: failed ? "failed" : "completed",
          summary,
          detail: text,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }

    yield* projections.apply({
      id: EventId.make("event:coalesce-command-wakes:active-completed"),
      type: "run.updated",
      threadId,
      runId: activeRun.id,
      occurredAt: now,
      payload: { ...activeRun, status: "completed", completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("resume-coalesce-command-wakes"),
      threadId,
    });

    const { runs, messages } = yield* projections.getThreadRecords(threadId, ["runs", "messages"]);
    const wakeRuns = runs.filter((run) => run.id !== activeRun.id);
    const startedWakes = wakeRuns.filter((run) => run.status === "starting");
    const cancelledWakes = wakeRuns.filter((run) => run.status === "cancelled");
    const queuedWakes = wakeRuns.filter((run) => run.status === "queued");
    assert.equal(startedWakes.length, 1);
    assert.equal(cancelledWakes.length, 64);
    assert.equal(queuedWakes.length, 0);

    const consolidated = messages.find((message) => message.id === startedWakes[0]!.userMessageId);
    assert.isDefined(consolidated);
    assert.equal(consolidated.notification?.source.kind, "command");
    const combinedSummary = `${consolidated.notification?.summary ?? ""}\n${consolidated.text}`;
    const mentionedLabels = labels.filter((label) => combinedSummary.includes(label));
    assert.isTrue(
      mentionedLabels.length >= 2 || /\b65\b/.test(combinedSummary),
      "expected consolidated command wake to summarize the coalesced command completions",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "collapses queued delegatedCompletion wakes from distinct parent runs into one turn",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const parentThreadId = ThreadId.make("thread:coalesce-delegated-parent");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-coalesce-delegated-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:coalesce-delegated"),
        title: "Coalesce delegated wakes",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const parentRunIds: Array<RunId> = [];
      const spawnedTasks: Array<{ readonly taskId: NodeId; readonly childThreadId: ThreadId }> = [];
      for (const index of [0, 1, 2, 3]) {
        const messageId = MessageId.make(`message:coalesce-delegated:parent-${index}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`start-coalesce-delegated-parent-${index}`),
          threadId: parentThreadId,
          messageId,
          text: `Delegate batch ${index}`,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
        parentRunIds.push(parentRun.id);
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`delegate-coalesce-task-${index}`),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          title: `Worker ${index}`,
          task: `Complete slice ${index}`,
          completionWake: "always",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const task = (yield* projections.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((candidate) => candidate.runId === parentRun.id)!;
        spawnedTasks.push({ taskId: task.id, childThreadId: task.childThreadId! });
        const updatedParentRun = (yield* projections.getThreadRecords(parentThreadId, [
          "runs",
        ])).runs.find((run) => run.id === parentRun.id)!;
        yield* projections.apply({
          id: EventId.make(`event:coalesce-delegated:parent-completed-${index}`),
          type: "run.updated",
          threadId: parentThreadId,
          runId: updatedParentRun.id,
          occurredAt: now,
          payload: { ...updatedParentRun, status: "completed", completedAt: now },
        });
      }

      const activeMessageId = MessageId.make("message:coalesce-delegated:active");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-coalesce-delegated-active"),
        threadId: parentThreadId,
        messageId: activeMessageId,
        text: "Keep working while delegates finish",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === activeMessageId,
      )!;

      for (const [index, { childThreadId }] of spawnedTasks.entries()) {
        const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;
        yield* eventSink.write({
          commandId: CommandId.make(`command:runtime-reconcile:coalesce-delegated-${index}`),
          events: [
            {
              id: EventId.make(`event:coalesce-delegated:child-completed-${index}`),
              type: "run.updated",
              threadId: childThreadId,
              runId: childRun.id,
              occurredAt: now,
              payload: { ...childRun, status: "completed", completedAt: now },
            },
          ],
        });
      }
      yield* orchestrator.recoverDelegatedTasks;

      const withDeliveries = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
      for (const [index, parentRunId] of parentRunIds.entries()) {
        const parentRun = withDeliveries.runs.find((run) => run.id === parentRunId)!;
        const delivery = parentRun.delegatedCompletion?.delivery;
        assert.isDefined(delivery);
        assert.isNotNull(delivery);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`deliver-coalesce-delegated-${index}`),
          threadId: parentThreadId,
          messageId: delivery.messageId,
          text: "",
          attachments: [],
          delegatedCompletion: {
            parentRunId: parentRun.id,
            generation: delivery.generation,
            taskIds: delivery.taskIds,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }

      yield* projections.apply({
        id: EventId.make("event:coalesce-delegated:active-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: activeRun.id,
        occurredAt: now,
        payload: { ...activeRun, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-coalesce-delegated"),
        threadId: parentThreadId,
      });

      const after = yield* projections.getThreadRecords(parentThreadId, ["runs", "messages"]);
      const setupRunIds = new Set<RunId>([...parentRunIds, activeRun.id]);
      const wakeRuns = after.runs.filter((run) => !setupRunIds.has(run.id));
      const startedWakes = wakeRuns.filter((run) => run.status === "starting");
      const cancelledWakes = wakeRuns.filter((run) => run.status === "cancelled");
      const queuedWakes = wakeRuns.filter((run) => run.status === "queued");
      assert.equal(startedWakes.length, 1);
      assert.equal(cancelledWakes.length, spawnedTasks.length - 1);
      assert.equal(queuedWakes.length, 0);

      const consolidated = after.messages.find(
        (message) => message.id === startedWakes[0]!.userMessageId,
      );
      assert.isDefined(consolidated);
      for (const index of spawnedTasks.keys()) {
        assert.include(consolidated.text, `"Worker ${index}" [completed]`);
      }
    }).pipe(
      Effect.provide(
        makeTestLayerWith({
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            { offer: () => Effect.void, take: Effect.never },
          ),
        }),
      ),
    ),
);

it.effect("a delegated question reads neither the parent's nor the task's old records", () => {
  const parentThreadId = ThreadId.make("thread:answered-question-parent");
  const decodedParentRuns: Array<OrchestrationV2Run["status"]> = [];
  const layer = makeTestLayer((store) => ({
    ...store,
    getThreadRecords: (threadId, parts, filter) =>
      store.getThreadRecords(threadId, parts, filter).pipe(
        Effect.tap((records) =>
          Effect.sync(() => {
            if (threadId === parentThreadId && "runs" in records) {
              const { runs } = records as ProjectionStore.ProjectionRecords<"runs">;
              decodedParentRuns.push(...runs.map((run) => run.status));
            }
          }),
        ),
      ),
  }));
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-answered-question-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:answered-question"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-answered-question-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:answered-question-parent"),
      text: "Delegate the proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-answered-question-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Capture the proof",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    const question = {
      id: EventId.make("event:answered-question"),
      type: "runtime-request.updated",
      threadId: task.childThreadId!,
      runId: childRun.id,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:answered-question"),
        nodeId: childRun.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    } satisfies OrchestrationV2DomainEvent;
    // An older task of the parent and an older step of the child; reading either fails.
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at,
        completion_delivery_state, payload_json)
      VALUES ('obsolete-task', ${parentThreadId}, 'old-run', 'old-node', 'codex', 'app_owned',
        'completed', '2026-01-01T00:00:00.000Z', 'delivered', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_nodes
      (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
      VALUES ('obsolete-step', ${task.childThreadId!}, 'old-run', 'old-node', 'tool_call',
        'completed', '{"obsolete":true}')`;
    const wakeStatus = projections
      .getThreadRecords(parentThreadId, ["runs"])
      .pipe(
        Effect.map(
          ({ runs }) =>
            runs.find((run) => run.userMessageId.startsWith("message:delegated-task-question:"))
              ?.status,
        ),
      );
    yield* eventSink.write({ events: [question] });
    yield* reactor.handle(question);
    assert.equal(yield* wakeStatus, "queued");
    // A question answered before it ever woke the parent has nothing queued to cancel.
    const resolved = {
      ...question,
      id: EventId.make("event:answered-question-resolved"),
      payload: {
        ...question.payload,
        id: RuntimeRequestId.make("request:answered-before-wake"),
        status: "resolved" as const,
        resolvedAt: now,
      },
    };
    yield* eventSink.write({ events: [resolved] });

    decodedParentRuns.length = 0;
    yield* reactor.handle(resolved);
    assert.deepEqual(
      decodedParentRuns.filter((status) => status !== "queued"),
      [],
    );

    // Cancelling the wake reads the parent's tasks itself.
    yield* sql`DELETE FROM orchestration_v2_projection_subagents
      WHERE subagent_id = 'obsolete-task'`;
    const settled = {
      id: EventId.make("event:answered-question-settled"),
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: parentRun.id,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Proof", completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({ events: [settled] });
    yield* reactor.handle(settled);
    assert.equal(yield* wakeStatus, "cancelled");
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layer))));
});

it.effect("ending a wait on or stopping a subagent does not read old records", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:ended-wait-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-ended-wait-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:ended-wait"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-ended-wait-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:ended-wait-parent"),
      text: "Delegate the proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-ended-wait-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Capture the proof",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    // A message of a long-finished run; reading it fails, so a bounded upgrade never does.
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('obsolete-message', ${parentThreadId}, 'old-run', 'assistant', 0,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    const childThreadId = (yield* projections.getThreadRecords(parentThreadId, ["subagents"]))
      .subagents[0]!.childThreadId!;
    const addOldRun = (threadId: ThreadId) =>
      sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES (${`old-run:${threadId}`}, ${threadId}, 0, 'codex', 'completed',
          '1969-01-01T00:00:00.000Z', '1969-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    const removeOldRuns = sql`DELETE FROM orchestration_v2_projection_runs
      WHERE run_id LIKE 'old-run:%'`;
    const stop = (id: string, subagentId: NodeId) =>
      orchestrator
        .dispatch({
          type: "subagent.stop",
          commandId: CommandId.make(id),
          threadId: parentThreadId,
          runId: parentRun.id,
          subagentId,
        })
        .pipe(
          Effect.map(({ storedEvents }) =>
            storedEvents.flatMap(({ event }) =>
              event.type === "subagent.updated" ? [event.payload.status] : [],
            ),
          ),
        );
    const readTask = projections
      .getThreadRecords(parentThreadId, ["subagents"])
      .pipe(Effect.map(({ subagents }) => subagents[0]!));
    const endWait = (id: string) =>
      Effect.gen(function* () {
        yield* orchestrator.dispatch({
          type: "delegated_task.wake-policy",
          commandId: CommandId.make(id),
          parentThreadId,
          taskId: (yield* readTask).id,
          completionWake: "always",
        });
        return yield* readTask;
      });
    const running = yield* endWait("end-wait-running-task");
    assert.equal(running.completionWake, "always");
    // The child started for this task, so stopping the child ends it.
    yield* addOldRun(parentThreadId);
    yield* addOldRun(childThreadId);
    assert.deepEqual(yield* stop("stop-running-task", running.id), []);
    yield* removeOldRuns;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:ended-wait-task-completed"),
          type: "subagent.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: {
            ...running,
            completionWake: "settled_only",
            status: "completed",
            result: "Proof",
            completedAt: now,
          },
        },
      ],
    });
    const finished = yield* endWait("end-wait-finished-task");
    assert.equal(finished.completionDelivery?.state, "claimed");
    yield* addOldRun(parentThreadId);
    yield* addOldRun(childThreadId);
    assert.deepEqual(yield* stop("stop-finished-task", finished.id), ["completed"]);
    yield* removeOldRuns;

    // A follow-up's task is ended by its own run, until the child loses that run's binding.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("follow-up-ended-wait"),
      threadId: childThreadId,
      messageId: MessageId.make("message:ended-wait-follow-up"),
      text: "One more thing",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const followUp = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs.find(
      (run) => run.userMessageId === "message:ended-wait-follow-up",
    )!;
    yield* addOldRun(parentThreadId);
    assert.deepEqual(yield* stop("stop-follow-up", followUp.delegatedTaskId!), []);
    const { delegatedTaskId, ...unboundRun } = followUp;
    const event = { threadId: parentThreadId, runId: parentRun.id, occurredAt: now };
    yield* projections.apply({
      ...event,
      id: EventId.make("event:ended-wait-unbound"),
      type: "run.updated",
      threadId: childThreadId,
      runId: followUp.id,
      payload: unboundRun,
    });
    assert.deepEqual(yield* stop("stop-orphaned-follow-up", delegatedTaskId!), ["cancelled"]);

    // A native stop goes to the latest turn of the provider thread its run used.
    const driver = ProviderDriverKind.make("claudeAgent");
    const providerThreadId = ProviderThreadId.make("provider-thread:native-stop:1");
    const sessionId = ProviderSessionId.make("session:native-stop");
    yield* projections.apply({
      ...event,
      id: EventId.make("event:native-stop:run"),
      type: "run.updated",
      payload: { ...parentRun, providerThreadId },
    });
    for (const id of [providerThreadId, ProviderThreadId.make("provider-thread:native-stop:2")]) {
      yield* projections.apply({
        ...event,
        id: EventId.make(`event:${id}`),
        type: "provider-thread.updated",
        payload: {
          id,
          driver,
          providerInstanceId: instanceId,
          providerSessionId: sessionId,
          appThreadId: parentThreadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      for (const ordinal of id === providerThreadId ? [1, 2] : [3]) {
        yield* projections.apply({
          ...event,
          id: EventId.make(`event:${id}:turn:${ordinal}`),
          type: "provider-turn.updated",
          payload: {
            id: ProviderTurnId.make(`${id}:turn:${ordinal}`),
            providerThreadId: id,
            nodeId: parentRun.rootNodeId!,
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        });
      }
    }
    yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json = '{"obsolete":true}'
      WHERE provider_turn_id = ${`${providerThreadId}:turn:1`}`;
    const nativeId = NodeId.make("node:native-stop");
    yield* projections.apply({
      ...event,
      id: EventId.make("event:native-stop:subagent"),
      type: "subagent.updated",
      payload: {
        ...running,
        id: nativeId,
        origin: "provider_native",
        driver,
        childThreadId: null,
        nativeTaskRef: { driver, nativeId: "native-task", strength: "strong" },
      },
    });
    assert.deepEqual(yield* stop("stop-native", nativeId), ["running"]);
    assert.deepEqual(
      (yield* outbox.listByCommandId(CommandId.make("stop-native"))).map(({ request }) => request),
      [
        {
          type: "provider-turn.interrupt",
          providerSessionId: sessionId,
          providerThreadId,
          providerTurnId: ProviderTurnId.make(`${providerThreadId}:turn:2`),
          subagent: { id: nativeId, nativeTaskId: "native-task" },
        },
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "preserves distinct provider-thread records when importing the same native session after deletion",
  () =>
    Effect.gen(function* () {
      const original = ThreadId.make("thread:native-import-original");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const replacement = ThreadId.make("thread:native-import-replacement");
        const ref = {
          driver: adapter.driver,
          nativeId: "native-reimport",
          strength: "strong",
        } as const;
        const create = (threadId: ThreadId) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId: ProjectId.make("project:native-reimport"),
            title: "Imported session",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
            importedNativeThread: { ref },
          });

        yield* create(original);
        const beforeDeletion = yield* projections.getThreadRecords(original, ["providerThreads"]);
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:native-import-original"),
          threadId: original,
        });
        yield* create(replacement);

        const retained = yield* projections.getThreadRecords(original, ["providerThreads"]);
        const imported = yield* projections.getThreadRecords(replacement, ["providerThreads"]);
        assert.lengthOf(retained.providerThreads, 1);
        assert.lengthOf(imported.providerThreads, 1);
        assert.equal(retained.providerThreads[0]?.id, beforeDeletion.providerThreads[0]?.id);
        assert.equal(retained.thread.activeProviderThreadId, retained.providerThreads[0]?.id);
        assert.notEqual(imported.providerThreads[0]?.id, retained.providerThreads[0]?.id);
        assert.equal(imported.thread.activeProviderThreadId, imported.providerThreads[0]?.id);
        assert.deepEqual(imported.providerThreads[0]?.nativeThreadRef, ref);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect("rejects thread.create for an existing id", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:duplicate-create");
    const create = {
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:duplicate-create"),
      title: "Original",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      importedNativeThread: {
        ref: { driver: adapter.driver, nativeId: "native-original", strength: "strong" },
      },
    } as const;
    const failedSpans: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (Exit.isFailure(exit)) failedSpans.push(span.name);
        };
        return span;
      },
    });
    yield* orchestrator.dispatch(create).pipe(Effect.withTracer(tracer));
    // The id check expects a miss; a failed span there reads as an error in Tempo.
    assert.deepEqual(failedSpans, []);
    const before = yield* projections.getThread(threadId);
    assert.isNotNull(before.activeProviderThreadId);
    assert.isNull(before.deletedAt);
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    yield* TestClock.adjust("1 second");
    const duplicate = {
      ...create,
      commandId: CommandId.make(`duplicate:${threadId}`),
      title: "Replacement",
      importedNativeThread: undefined,
    };
    const outcome = yield* orchestrator.dispatch(duplicate).pipe(Effect.result);
    assert.ok(Result.isFailure(outcome), "duplicate create must be rejected");
    const refused = outcome.failure;
    assert.equal(refused._tag, "OrchestratorThreadAlreadyExistsError");
    assert.equal(refused.message, `Thread ${threadId} already exists. Use a new thread id.`);
    assert.deepEqual(yield* projections.getThread(threadId), before);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
    const retried = yield* orchestrator.dispatch(duplicate).pipe(Effect.flip);
    assert.equal(retried._tag, "OrchestratorCommandPreviouslyRejectedError");
    assert.include(retried.message, refused.message);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records a new thread and delegates work without reading the parent's history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:long-parent");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-long-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:long-parent"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-long-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:long-parent"),
      text: "Delegate the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parent = yield* projections.getThreadRecords(parentThreadId, [
      "runs",
      "attempts",
      "providerThreads",
    ]);
    const parentRun = parent.runs[0]!;
    const providerTurnId = ProviderTurnId.make("provider-turn:long-parent");
    const nativeRef = (nativeId: string) => ({
      driver: adapter.driver,
      nativeId,
      strength: "strong" as const,
    });
    for (const event of [
      {
        type: "provider-thread.updated",
        payload: { ...parent.providerThreads[0]!, nativeThreadRef: nativeRef("native:parent") },
      },
      // A steered run: its attempt points at a provider turn that another attempt started.
      {
        type: "provider-turn.updated",
        payload: {
          id: providerTurnId,
          providerThreadId: parentRun.providerThreadId!,
          nodeId: parentRun.rootNodeId!,
          runAttemptId: null,
          nativeTurnRef: nativeRef("native:parent:turn"),
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
      { type: "run-attempt.updated", payload: { ...parent.attempts[0]!, providerTurnId } },
    ] as const) {
      yield* projections.apply({
        ...event,
        id: EventId.make(`event:long-parent:${event.type}`),
        threadId: parentThreadId,
        runId: parentRun.id,
        occurredAt: now,
      });
    }

    // Exclude the recovery work around these operations.
    const measuredSpans = [
      "orchestrationV2.dispatch.delegatedTaskRequest",
      "orchestrationV2.dispatch.createdThreadRecord",
      "Orchestrator.finalizeAppOwnedSubagent",
      "test.followUp",
    ];
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const recordStatements = Effect.provideService(
      Statement.CurrentTransformer,
      (statement, _make, _fiber, span) => {
        for (
          let parent = Option.some<Tracer.AnySpan>(span);
          Option.isSome(parent) && parent.value._tag === "Span";
          parent = parent.value.parent
        ) {
          if (measuredSpans.includes(parent.value.name)) {
            statements.push(statement.compile());
            break;
          }
        }
        return Effect.succeed(statement);
      },
    );
    yield* orchestrator
      .dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-long-parent"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Do the work",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(recordStatements);
    const started = yield* projections.getThreadRecords(parentThreadId, ["subagents", "turnItems"]);
    const task = started.subagents[0]!;
    const childThreadId = task.childThreadId!;
    assert.equal(
      started.turnItems.find((item) => item.type === "subagent")?.providerTurnId,
      providerTurnId,
    );
    const child = yield* projections.getThreadRecords(childThreadId, ["runs", "contextTransfers"]);
    const spawnPoint = child.contextTransfers[0]?.sourcePoint;
    assert.deepEqual(
      [spawnPoint?.providerThreadRef, spawnPoint?.providerTurnRef],
      [nativeRef("native:parent"), nativeRef("native:parent:turn")],
    );
    const recorded = yield* orchestrator
      .dispatch({
        type: "thread.created.record",
        commandId: CommandId.make("record-created-thread"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        targetThreadId: childThreadId,
        targetRunId: child.runs[0]!.id,
      })
      .pipe(recordStatements);
    assert.deepInclude(recorded.storedEvents[0]?.event.payload, {
      type: "thread_created",
      providerTurnId,
      targetRunId: child.runs[0]!.id,
    });

    // The run listener skips reconcile commands, so the recovery below finishes the task here.
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:long-parent"),
      events: [
        {
          id: EventId.make("event:long-parent:child-completed"),
          type: "run.updated",
          threadId: childThreadId,
          runId: child.runs[0]!.id,
          occurredAt: now,
          payload: { ...child.runs[0]!, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks.pipe(recordStatements);
    const finished = yield* projections.getThreadRecords(parentThreadId, [
      "subagents",
      "nodes",
      "turnItems",
      "runs",
    ]);
    assert.deepEqual(
      [
        finished.subagents[0]?.status,
        finished.subagents[0]?.completionDelivery?.state,
        finished.nodes.find((node) => node.id === task.id)?.status,
        finished.turnItems.find((item) => item.type === "subagent")?.status,
        finished.runs[0]?.delegatedCompletion?.delivery?.taskIds,
      ],
      ["completed", "claimed", "completed", "completed", [task.id]],
    );

    // A person's follow-up to the finished child binds a new task to the parent's running run.
    yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("follow-up-long-parent"),
        threadId: childThreadId,
        messageId: MessageId.make("message:long-parent:follow-up"),
        text: "One more thing",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.withSpan("test.followUp"), recordStatements);
    const followedUp = yield* projections.getThreadRecords(parentThreadId, [
      "subagents",
      "turnItems",
    ]);
    const followUp = followedUp.subagents.find((candidate) => candidate.id !== task.id);
    assert.deepEqual(
      [
        followUp?.runId,
        followedUp.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === followUp?.id,
        )?.providerTurnId,
      ],
      [parentRun.id, providerTurnId],
    );

    // SQLite VM steps must stay flat as parent history grows. Exclude the counts that number
    // the task and its wake, which walk one index.
    const copyPath = "file:/delegated-task-reads?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(copyPath);
    yield* sql`VACUUM INTO ${copyPath}`;
    const reads = statements.filter(
      ([query]) => /^\s*(SELECT|WITH)\b/.test(query) && !query.includes("COUNT(*)"),
    );
    const readSteps = () =>
      reads.reduce((steps, [query, params]) => {
        const statement = copy.prepare(query);
        statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
        return steps + statement.stat("vmStep");
      }, 0);
    const shortSteps = readSteps();
    assert.isAbove(shortSteps, 0);
    const addHistory = (table: string, key: string, renamed: ReadonlyArray<string> = []) => {
      const name = `orchestration_v2_projection_${table}`;
      const columns = copy
        .prepare(`SELECT name FROM pragma_table_info('${name}')`)
        .all()
        .map((column) => String(column.name));
      const values = columns.map((column) =>
        column === key || renamed.includes(column)
          ? `CASE WHEN ${column} = '${parentThreadId}' THEN ${column} ELSE ${column} || ':history:' || history.n END`
          : column === "ordinal"
            ? "ordinal + history.n"
            : column,
      );
      copy.exec(`WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 300)
        INSERT INTO ${name} (${columns.join(", ")})
        SELECT ${values.join(", ")} FROM ${name}, history
        WHERE '${parentThreadId}' IN (${columns.filter((column) => column.endsWith("thread_id")).join(", ")})`);
    };
    addHistory("nodes", "node_id");
    addHistory("turn_items", "turn_item_id", ["node_id"]);
    addHistory("subagents", "subagent_id", ["child_thread_id"]);
    addHistory("context_transfers", "context_transfer_id", [
      "source_thread_id",
      "target_thread_id",
    ]);
    addHistory("runs", "run_id");
    // The history's runs have ended; only the parent's own run is still going.
    copy.exec(`UPDATE orchestration_v2_projection_runs
      SET status = 'completed', completed_at = requested_at WHERE run_id LIKE '%:history:%'`);
    addHistory("run_attempts", "attempt_id", ["run_id"]);
    addHistory("messages", "message_id");
    addHistory("provider_turns", "provider_turn_id", ["run_attempt_id"]);
    assert.isAtMost(readSteps(), shortSteps * 1.1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("replays a thread.create receipt without changing the thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:create-receipt-replay");
    const create = {
      type: "thread.create",
      commandId: CommandId.make("create:receipt-replay"),
      threadId,
      projectId: ProjectId.make("project:duplicate-create"),
      title: "Original",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    } as const;
    const original = yield* orchestrator.dispatch(create);
    const before = yield* projections.getThread(threadId);
    const replayed = yield* orchestrator.dispatch(create);
    assert.equal(replayed.sequence, original.sequence);
    // Marked so client analytics do not count the retry again.
    assert.deepEqual(replayed, { ...original, replayed: true });
    assert.deepEqual(yield* projections.getThread(threadId), before);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), original.sequence);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("explicit settle clears snooze atomically and stays idempotent after re-snoozing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("thread:settle-snoozed");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-settle-snoozed"),
      threadId,
      projectId: ProjectId.make("project:settle-snoozed"),
      title: "Snoozed thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const now = yield* DateTime.now;
    const settledAt = DateTime.add(now, { seconds: 1 });
    const snoozedUntil = DateTime.add(now, { hours: 1 });
    for (const round of [1, 2]) {
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`snooze-before-settle-${round}`),
        threadId,
        snoozedUntil: DateTime.formatIso(snoozedUntil),
      });
      assert.deepInclude(yield* projections.getThread(threadId), {
        snoozedUntil,
        snoozedAt: yield* DateTime.now,
      });
      yield* TestClock.adjust("1 second");
      const commandId = CommandId.make(`settle-snoozed-${round}`);
      yield* orchestrator.dispatch({ type: "thread.settle", commandId, threadId });
      const expected = {
        settledOverride: "settled",
        settledAt,
        snoozedUntil: null,
        snoozedAt: null,
        updatedAt: yield* DateTime.now,
      } as const;
      const committed = yield* events.readByCommandId({ commandId }).pipe(Stream.runCollect);
      assert.lengthOf(committed, 1);
      assert.equal(committed[0]?.event.type, "thread.settled");
      assert.deepInclude(committed[0]?.event.payload, expected);
      const settled = yield* projections.getThreadShell(threadId);
      assert.deepInclude(settled, expected);
      assert.deepInclude((yield* projections.getThreadProjection(threadId)).thread, expected);

      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`settle-again-${round}`),
        threadId,
      });
      assert.deepEqual(yield* projections.getThreadShell(threadId), settled);
    }
    yield* orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make("unsettle-after-snooze"),
      threadId,
      reason: "user",
    });
    const active = {
      settledOverride: "active",
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
    } as const;
    assert.deepInclude(yield* projections.getThreadShell(threadId), active);
    assert.deepInclude((yield* projections.getThreadProjection(threadId)).thread, active);

    // Settling keeps the prior unsettledAt so a settled group origin still holds its Active place,
    // while Undo still restores either the previous anchor or null explicitly.
    for (const restoreUnsettledAt of [DateTime.formatIso(now), null]) {
      const priorUnsettledAt = (yield* projections.getThreadShell(threadId))?.unsettledAt ?? null;
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`settle-before-undo-${restoreUnsettledAt}`),
        threadId,
      });
      assert.deepEqual(
        (yield* projections.getThreadShell(threadId))?.unsettledAt ?? null,
        priorUnsettledAt,
      );
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make(`undo-settle-${restoreUnsettledAt}`),
        threadId,
        reason: "user",
        restoreUnsettledAt,
      });
      assert.deepInclude(yield* projections.getThreadShell(threadId), {
        ...active,
        unsettledAt: restoreUnsettledAt === null ? null : now,
      });
    }

    // A drag after the reopen places the thread, so settling drops the superseded reopen time.
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-before-reopen"),
      threadId,
    });
    yield* orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make("reopen-before-drag"),
      threadId,
      reason: "user",
      restoreUnsettledAt: DateTime.formatIso(now),
    });
    yield* orchestrator.dispatch({
      type: "thread.active.reorder",
      commandId: CommandId.make("drag-before-settle"),
      threadId,
      orderKey: "a0",
    });
    assert.deepInclude(yield* projections.getThreadShell(threadId), {
      unsettledAt: now,
      activeOrderKey: "a0",
    });
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-after-drag"),
      threadId,
    });
    assert.deepInclude(yield* projections.getThreadShell(threadId), {
      unsettledAt: null,
      activeOrderKey: null,
    });
  }).pipe(Effect.provide(layerTest)),
);

const finishedThreadToSettle = Effect.fn(function* (threadId: ThreadId, queueWake: boolean) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:settle-long-history"),
    title: "Long history",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const send = (name: string, createdBy: "user" | "agent") =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${name}:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${name}:${threadId}`),
      text: name,
      attachments: [],
      dispatchMode: { type: createdBy === "user" ? "start_immediately" : "queue_after_active" },
      createdBy,
      creationSource: "server",
    });
  yield* send("work", "user");
  if (queueWake) yield* send("wake", "agent");
  const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
  const completedAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  yield* projections.apply({
    id: EventId.make(`event:finish:${threadId}`),
    type: "run.updated",
    threadId,
    runId: run.id,
    occurredAt: completedAt,
    payload: { ...run, status: "completed", startedAt: completedAt, completedAt },
  });
  // Older than the run above; reading either row fails.
  yield* sql`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '2025-01-01T00:00:00.000Z',
      '2025-01-01T00:00:00.000Z', '{"obsolete":true}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
    (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
    VALUES ('obsolete-request', ${threadId}, 'old-node', 'command', 'resolved',
      '2025-01-01T00:00:00.000Z', '{"obsolete":true}')`;
  return run;
});

it.effect.each(["thread.settle", "thread.auto-settle"] as const)(
  "%s does not read finished runs or answered requests",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:settle-long-history");
      yield* finishedThreadToSettle(threadId, false);
      const base = { commandId: CommandId.make("settle-long-history"), threadId };
      yield* orchestrator.dispatch(
        type === "thread.settle"
          ? { type, ...base }
          : { type, ...base, snapshotAt: (yield* projections.getThread(threadId)).updatedAt },
      );
      assert.equal((yield* projections.getThread(threadId)).settledOverride, "settled");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("background work blocks settling when an automatic message is queued after it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:settle-under-queue");
    const run = yield* finishedThreadToSettle(threadId, true);
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:settle-under-queue"),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:settle-under-queue"),
        threadId,
        runId: run.id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1000,
        status: "running",
        title: "Background task",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "task",
        input: {},
      },
    });
    const blocked = yield* orchestrator
      .dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-under-queue"),
        threadId,
      })
      .pipe(Effect.flip);
    assert.include(String(blocked.cause), "still running background agents or commands");
    assert.isNull((yield* projections.getThread(threadId)).settledOverride);
  }).pipe(Effect.provide(layerTest)),
);

const checkQueueAndStopReads = (type: "thread.stop" | "run.interrupt") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:long-history-reads");
    const driver = ProviderDriverKind.make("codex");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-long-history-reads"),
      threadId,
      projectId: ProjectId.make("project:long-history-reads"),
      title: "Long history",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const providerThreadId = ProviderThreadId.make("provider-thread:long-history-reads");
    yield* projections.apply({
      id: EventId.make("event:long-history-reads:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 4,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
    const dispatch = (name: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`dispatch:long-history-reads:${name}`),
        threadId,
        messageId: MessageId.make(`message:long-history-reads:${name}`),
        // A compacting target lets promote skip it without a live provider session.
        text: name === "active" ? "/compact" : `Request ${name}`,
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
    const nextOrdinal = Effect.gen(function* () {
      const [row] = yield* sql<{ readonly ordinal: number }>`
        SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
      return row!.ordinal;
    });
    // Settled history: each run leaves completed leaf nodes, tool output and a reply.
    for (const name of ["1", "2", "3", "active"]) {
      yield* dispatch(name);
      const run = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
      const active = name === "active";
      yield* projections.apply({
        id: EventId.make(`event:long-history-reads:${name}:run`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          providerThreadId,
          status: active ? "running" : "completed",
          queuePosition: null,
          startedAt: now,
          completedAt: active ? null : now,
        },
      });
      if (active) continue;
      for (const kind of ["tool_call", "assistant_message"] as const) {
        const nodeId = NodeId.make(`node:long-history-reads:${name}:${kind}`);
        yield* projections.apply({
          id: EventId.make(`event:${nodeId}`),
          type: "node.updated",
          threadId,
          runId: run.id,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId: run.id,
            rootNodeId: run.rootNodeId!,
            parentNodeId: run.rootNodeId,
            kind,
            status: "completed",
            countsForRun: false,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: now,
          },
        });
      }
      const replyId = MessageId.make(`message:long-history-reads:${name}:reply`);
      yield* projections.apply({
        id: EventId.make(`event:${replyId}`),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: replyId,
          threadId,
          runId: run.id,
          nodeId: NodeId.make(`node:long-history-reads:${name}:assistant_message`),
          createdBy: "agent",
          creationSource: "server",
          role: "assistant",
          text: `Reply ${name}`,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      const itemBase = {
        threadId,
        runId: run.id,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      for (const item of [
        {
          ...itemBase,
          id: TurnItemId.make(`item:long-history-reads:${name}:command`),
          nodeId: NodeId.make(`node:long-history-reads:${name}:tool_call`),
          ordinal: yield* nextOrdinal,
          title: "command",
          type: "command_execution" as const,
          input: "cat build.log",
        },
        {
          ...itemBase,
          id: TurnItemId.make(`item:long-history-reads:${name}:reply`),
          nodeId: NodeId.make(`node:long-history-reads:${name}:assistant_message`),
          ordinal: yield* nextOrdinal,
          title: null,
          type: "assistant_message" as const,
          messageId: replyId,
          text: `Reply ${name}`,
          streaming: false,
        },
      ]) {
        yield* projections.apply({
          id: EventId.make(`event:${item.id}`),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          nodeId: item.nodeId,
          driver,
          occurredAt: now,
          payload: item,
        });
      }
    }
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const oldRun = runs[0]!;
    // Stop disposes the active run's open delegated cohort.
    const activeRun = {
      ...runs.at(-1)!,
      delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null },
    } satisfies OrchestrationV2Run;
    yield* projections.apply({
      id: EventId.make("event:long-history-reads:open-cohort"),
      type: "run.updated",
      threadId,
      runId: activeRun.id,
      occurredAt: now,
      payload: activeRun,
    });
    // Stop needs a live provider turn to interrupt.
    yield* projections.apply({
      id: EventId.make("event:long-history-reads:active-turn"),
      type: "provider-turn.updated",
      threadId,
      runId: activeRun.id,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make("provider-turn:long-history-reads"),
        providerThreadId,
        nodeId: activeRun.rootNodeId!,
        runAttemptId: activeRun.activeAttemptId!,
        nativeTurnRef: { driver, nativeId: "native:long-history-reads", strength: "strong" },
        ordinal: 4,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const stopReads: typeof statements = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      // Row reads and the message-ordering pass; a MAX(ordinal) probe reads one index entry.
      if (/_(nodes|turn_items)\b/.test(compiled[0]) && /payload_json|GROUP BY/.test(compiled[0])) {
        statements.push(compiled);
      }
      if (
        /^\s*SELECT payload_json\s+FROM orchestration_v2_projection_(runs|messages)\b/.test(
          compiled[0],
        )
      ) {
        stopReads.push(compiled);
      }
      return Effect.succeed(statement);
    };
    const historyWalks = Effect.fnUntraced(function* (commandType: string) {
      const walks: Array<string> = [];
      for (const [query, params] of statements.splice(0)) {
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
        for (const { detail } of plan) {
          // A history-sized read: an ordering pass over every message item for a narrowed
          // message read, or a node/turn-item row search bounded by nothing but the thread.
          // Walking only a covering index's ids reads no payloads.
          if (
            (detail.includes("TEMP B-TREE FOR GROUP BY") && query.includes("json_each")) ||
            (/^SEARCH .*(node|turn_item).* \(thread_id=\?\)$/.test(detail) &&
              !detail.includes("USING COVERING INDEX") &&
              // Partial index holding only failed errors, or the full message-ordering pass.
              !detail.includes("failed_error_idx") &&
              !(detail.includes("message_ordinal_idx") && !query.includes("json_each"))) ||
            // Every active run in the environment, not only this thread's.
            /^SEARCH .*runs.* \(status=\?\)$/.test(detail) ||
            // A status-filtered read that fetches every typed row to check its status.
            (/^SEARCH .*turn_items USING INDEX .* \(thread_id=\? AND type=\?\)$/.test(detail) &&
              query.includes("status IN"))
          ) {
            walks.push(`${commandType}: ${detail}\n  in: ${query.replace(/\s+/g, " ").trim()}`);
          }
        }
      }
      return walks;
    });
    const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(Statement.CurrentTransformer, observe));

    yield* observed(dispatch("queued"));
    const walks = yield* historyWalks("message.dispatch");
    const queuedRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    assert.equal(queuedRun.status, "queued");
    yield* observed(
      orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("edit:long-history-reads"),
        threadId,
        runId: queuedRun.id,
        text: "Request queued, edited",
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.edit")));
    stopReads.length = 0;
    yield* observed(
      orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote:long-history-reads"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: activeRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("queued-message.promote-to-steer")));
    const unboundedSteerReads: Array<string> = [];
    for (const [query, params] of stopReads) {
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      if (plan.some(({ detail }) => /^SEARCH .*(runs|messages) .*\(thread_id=\?\)$/.test(detail))) {
        unboundedSteerReads.push(query.replace(/\s+/g, " ").trim());
      }
    }
    assert.deepEqual(unboundedSteerReads, [], "steering read every run or user message");
    yield* dispatch("cancelled");
    const cancelledRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    assert.equal(cancelledRun.status, "queued");
    statements.splice(0);
    yield* observed(
      orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel:long-history-reads"),
        threadId,
        runId: cancelledRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.cancel")));
    stopReads.length = 0;
    const commandId = CommandId.make(`${type}:long-history-reads`);
    const result = yield* observed(
      type === "thread.stop"
        ? orchestrator.dispatch({ type, commandId, threadId })
        : orchestrator
            .interruptRunFollowingRestart({
              type,
              commandId,
              threadId,
              runId: activeRun.id,
              holdQueue: true,
            })
            .pipe(Effect.map(({ dispatch }) => dispatch!)),
    );
    assert.isTrue(
      result.storedEvents.some(
        ({ event }) =>
          event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request",
      ),
    );
    for (const [query, params] of stopReads) {
      const rows = yield* sql.unsafe<{ payload_json: string }>(query, params);
      for (const row of rows) {
        const payload = JSON.parse(row.payload_json);
        assert.notInclude([oldRun.id, oldRun.userMessageId], payload.id, type);
      }
    }
    walks.push(...(yield* historyWalks(type)));

    const after = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      after.messages.filter((message) => message.role === "user").map((message) => message.text),
      [
        "Request 1",
        "Request 2",
        "Request 3",
        "/compact",
        "Request cancelled",
        "Request queued, edited",
      ],
    );
    assert.deepEqual(
      after.providerThreads.map((providerThread) => providerThread.id),
      [providerThreadId],
    );
    assert.deepEqual(walks, [], walks.join("\n"));
  }).pipe(Effect.provide(layerTest));

it.effect.each(["run.interrupt"] as const)(
  "queue commands and %s do not walk a long thread's history",
  checkQueueAndStopReads,
);

it.effect(
  "binding a worktree while a run is active does not detach the run's provider session",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:bind-active");
      const now = yield* DateTime.now;
      const sessionId = ProviderSessionId.make("session:bind-active");
      const providerThreadId = ProviderThreadId.make("provider-thread:bind-active");
      const runId = RunId.make("run:bind-active");
      const nodeId = NodeId.make("node:bind-active");
      const attemptId = RunAttemptId.make("attempt:bind-active");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-bind-active"),
        threadId,
        projectId: ProjectId.make("project:bind-active"),
        title: "Bind active",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* projections.apply({
        id: EventId.make("bind-active:session"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("bind-active:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          providerSessionId: sessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: adapter.driver,
            nativeId: "native:bind-active",
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("bind-active:run"),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:bind-active"),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("bind-active:turn"),
        type: "provider-turn.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:bind-active"),
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver: adapter.driver, nativeId: "native:turn", strength: "strong" },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });

      // Launch-time worktree preparation binds the worktree after a message already started run 1.
      const commandId = CommandId.make("bind-active:workspace");
      yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId,
          threadId,
          worktreePath: "/repo-worktrees/t3-bind-active",
        })
        .pipe(Effect.result);

      const detaches = (yield* outbox.listByCommandId(commandId)).filter(
        (effect) => effect.request.type === "provider-session.detach",
      );
      assert.deepEqual(
        detaches.map((effect) => effect.request),
        [],
        "the running turn's session must not be unloaded mid-turn; its completion would never arrive",
      );
      const run = (yield* projections.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.id === runId,
      );
      assert.equal(run?.status, "running");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a message waits for the worktree a launch is still preparing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const threadId = ThreadId.make("thread:send-before-bind");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-send-before-bind"),
      threadId,
      projectId: ProjectId.make("project:send-before-bind"),
      title: "Send before bind",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "agent",
      creationSource: "mcp",
    });
    const release = yield* tracker.holdWorkspace(threadId);

    const sent = yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-before-bind"),
        threadId,
        messageId: MessageId.make("message:send-before-bind"),
        text: "Run pwd",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.deepEqual((yield* projections.getThreadProjection(threadId)).runs, []);

    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("send-before-bind:workspace"),
      threadId,
      worktreePath: "/repo-worktrees/t3-send-before-bind",
    });
    yield* release;
    yield* Fiber.join(sent);

    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(projection.thread.worktreePath, "/repo-worktrees/t3-send-before-bind");
    assert.lengthOf(projection.runs, 1);
  }).pipe(Effect.provide(Layer.mergeAll(layerTest, WorktreeSetupTracker.layer))),
);

it.effect("queues a send behind a run whose instance was removed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:removed-instance");
    const providerThreadId = ProviderThreadId.make("provider-thread:removed-instance");
    const removed = ProviderInstanceId.make("removedSeat");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-removed-instance"),
      threadId,
      projectId: ProjectId.make("project:removed-instance"),
      title: "Removed instance",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("removed-instance:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    for (const [ordinal, status, selection] of [
      [1, "running", modelSelection],
      [2, "queued", { instanceId: removed, model: modelSelection.model }],
    ] as const) {
      yield* projections.apply({
        id: EventId.make(`removed-instance:run:${ordinal}`),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: RunId.make(`run:removed-instance:${ordinal}`),
          threadId,
          ordinal,
          providerInstanceId: selection.instanceId,
          modelSelection: selection,
          providerThreadId,
          userMessageId: MessageId.make(`message:removed-instance:${ordinal}`),
          rootNodeId: NodeId.make(`node:removed-instance:${ordinal}`),
          activeAttemptId: RunAttemptId.make(`attempt:removed-instance:${ordinal}`),
          status,
          queuePosition: status === "queued" ? 1 : null,
          requestedAt: now,
          startedAt: status === "running" ? now : null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    }

    const messageId = MessageId.make("message:removed-instance:send");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send-removed-instance"),
      threadId,
      messageId,
      text: "Report back",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
      createdBy: "agent",
      creationSource: "mcp",
    });

    const sent = (yield* projections.getThreadProjection(threadId)).runs.find(
      (run) => run.userMessageId === messageId,
    );
    assert.equal(sent?.status, "queued");
    assert.equal(sent?.modelSelection.instanceId, instanceId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a live question answer keyed by an unknown question id", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:unknown-answer-key");
    const sessionId = ProviderSessionId.make("session:unknown-answer-key");
    const requestId = RuntimeRequestId.make("request:unknown-answer-key");
    const nodeId = NodeId.make("node:unknown-answer-key");
    const questionId = "To test the fix live, I need to restart Helium. Should I restart Helium?";
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-unknown-answer-key"),
      threadId,
      projectId: ProjectId.make("project:unknown-answer-key"),
      title: "Unknown answer key",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:request"),
      type: "runtime-request.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: sessionId },
        createdAt: now,
        resolvedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:node"),
      type: "node.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: nodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:unknown-answer-key"),
        threadId,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId,
        questions: [
          {
            id: questionId,
            header: "Helium",
            question: questionId,
            options: [
              { label: "Continue", description: "Continue" },
              { label: "Stop", description: "Stop" },
            ],
            multiSelect: false,
          },
        ],
      },
    });
    const commandId = CommandId.make("respond-unknown-answer-key");
    const result = yield* orchestrator
      .dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId,
        answers: { [`"${questionId}"`]: "Continue" },
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(result));
    assert.equal((yield* projections.getRuntimeRequest(threadId, requestId))?.status, "pending");
    assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a live question's answer after the provider reports it resolved", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("thread:live-answer-kept");
    const sessionId = ProviderSessionId.make("session:live-answer-kept");
    const requestId = RuntimeRequestId.make("request:live-answer-kept");
    const nodeId = NodeId.make("node:live-answer-kept");
    const itemId = TurnItemId.make("item:live-answer-kept");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-live-answer-kept"),
      threadId,
      projectId: ProjectId.make("project:live-answer-kept"),
      title: "Live answer kept",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("live-answer-kept:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const pendingRequest = {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: { type: "live" as const, providerSessionId: sessionId },
      createdAt: now,
      resolvedAt: null,
    };
    const pendingItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting" as const,
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request" as const,
      requestId,
      questions: [
        {
          id: "colour",
          header: "Colour",
          question: "Which colour should the button be?",
          options: [
            { label: "Red", description: "Red" },
            { label: "Green", description: "Green" },
          ],
          multiSelect: false,
        },
      ],
    };
    yield* projections.apply({
      id: EventId.make("live-answer-kept:request"),
      type: "runtime-request.updated",
      threadId,
      occurredAt: now,
      payload: pendingRequest,
    });
    yield* projections.apply({
      id: EventId.make("live-answer-kept:node"),
      type: "node.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: nodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("live-answer-kept:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: pendingItem,
    });
    const answers = { colour: "Green" };
    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("respond-live-answer-kept"),
      threadId,
      requestId,
      answers,
      createdBy: "user",
      creationSource: "web",
    });

    // A live adapter (Pi) reports the resolution from its own copy of the request and item.
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("live-answer-kept:provider-request-resolved"),
          type: "runtime-request.updated",
          threadId,
          nodeId,
          occurredAt: now,
          payload: { ...pendingRequest, status: "resolved", resolvedAt: now },
        },
        {
          id: EventId.make("live-answer-kept:provider-item-completed"),
          type: "turn-item.updated",
          threadId,
          nodeId,
          occurredAt: now,
          payload: { ...pendingItem, status: "completed", completedAt: now, updatedAt: now },
        },
      ],
    });

    assert.deepEqual((yield* projections.getRuntimeRequest(threadId, requestId))?.answers, answers);
    const projection = yield* projections.getThreadProjection(threadId);
    const reply = projection.messages.find((message) => message.role === "user");
    assert.equal(reply?.text, "Which colour should the button be?\nGreen");
    assert.equal(reply?.createdBy, "user");
    assert.equal(reply?.creationSource, "web");
    assert.isTrue(
      projection.turnItems.some(
        (candidate) =>
          candidate.type === "user_message" &&
          candidate.messageId === reply?.id &&
          candidate.createdBy === "user",
      ),
    );
    const item = projection.turnItems.find((candidate) => candidate.id === itemId);
    assert.equal(item?.type, "user_input_request");
    if (item?.type === "user_input_request") {
      assert.deepEqual(item.questionAnswer?.answers, answers);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("deletes a thread without reading its finished runs' history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:delete-long-history");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-delete-long-history"),
      threadId,
      projectId: ProjectId.make("project:delete-long-history"),
      title: "Long history",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // Rows of a long-finished run; reading them fails, so a bounded delete never does.
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json)
      VALUES ('obsolete-attempt', ${threadId}, 'old-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'completed', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_nodes
      (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
      VALUES ('obsolete-tool-call', ${threadId}, 'old-run', 'old-node', 'tool_call', 'completed',
        '{"obsolete":true}')`;
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-long-history"),
      threadId,
    });
    assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("snoozes a thread without reading its finished runs or answered requests", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:snooze-long-history");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-snooze-long-history"),
      threadId,
      projectId: ProjectId.make("project:snooze-long-history"),
      title: "Long history",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-snooze-long-history"),
      threadId,
      messageId: MessageId.make("message:snooze-long-history"),
      text: "Work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    // Older than the run above; reading either row fails.
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('obsolete-request', ${threadId}, 'old-node', 'command', 'resolved',
        '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    yield* orchestrator.dispatch({
      type: "thread.snooze",
      commandId: CommandId.make("snooze-long-history"),
      threadId,
      snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
    });
    assert.isNotNull((yield* projections.getThread(threadId)).snoozedUntil);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("control and workspace commands do not read finished runs or answered requests", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const sourceProjectId = ProjectId.make("project:control-guards-source");
    const targetProjectId = ProjectId.make("project:control-guards-target");
    const otherInstanceId = ProviderInstanceId.make("codex-other");
    const threadId = ThreadId.make("thread:control-guards-history");
    const workspaceRoot = process.cwd();

    for (const projectId of [sourceProjectId, targetProjectId]) {
      yield* sql`INSERT INTO projection_projects (
          project_id, title, has_custom_title, workspace_root, default_model_selection_json,
          default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json,
          tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at
        ) VALUES (
          ${projectId}, ${projectId}, 0, ${workspaceRoot}, NULL,
          'local', 0, NULL, NULL, '[]',
          '[]', NULL, NULL, ${nowIso}, ${nowIso}, NULL
        )`;
    }

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-control-guards-history"),
      threadId,
      projectId: sourceProjectId,
      title: "Control guards",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("control-guards-session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderSessionId.make("session:control-guards"),
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: workspaceRoot,
        model: modelSelection.model,
        capabilities: {
          ...CodexProviderCapabilities,
          sessions: {
            ...CodexProviderCapabilities.sessions,
            supportsRuntimeModeSwitchInSession: false,
          },
        },
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    // Unfiltered reads decode these rows and fail.
    yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('obsolete-request', ${threadId}, 'old-node', 'command', 'resolved',
          '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;

    yield* orchestrator.dispatch({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make("runtime-mode-control-guards"),
      threadId,
      runtimeMode: "approval-required",
    });
    yield* orchestrator.dispatch({
      type: "thread.tool-overrides.set",
      commandId: CommandId.make("tool-overrides-control-guards"),
      threadId,
      toolOverrides: { mcpServers: { github: true } },
    });
    assert.deepEqual((yield* projections.getThread(threadId)).toolOverrides, {
      mcpServers: { github: true },
    });
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("model-switch-control-guards"),
      threadId,
      modelSelection: { instanceId: otherInstanceId, model: modelSelection.model },
    });
    yield* orchestrator.dispatch({
      type: "thread.workspace.move",
      commandId: CommandId.make("workspace-move-control-guards"),
      threadId,
      projectId: targetProjectId,
      worktreePath: null,
      expectedProjectId: sourceProjectId,
      expectedWorktreePath: null,
    });
    yield* orchestrator.dispatch({
      type: "thread.project.adopt-folder",
      commandId: CommandId.make("adopt-folder-control-guards"),
      threadId,
      projectId: sourceProjectId,
    });

    yield* orchestrator.dispatch({
      type: "thread.handoff.update",
      commandId: CommandId.make("handoff-control-guards"),
      threadId,
      expected: null,
      handoff: {
        state: "departing",
        handoffId: "handoff-control-guards",
        environmentId: EnvironmentId.make("environment:control-guards"),
        label: "Laptop",
      },
    });

    const updated = yield* projections.getThread(threadId);
    assert.equal(updated.runtimeMode, "approval-required");
    assert.equal(updated.handoff?.state, "departing");
    assert.equal(updated.providerInstanceId, otherInstanceId);
    assert.equal(updated.projectId, sourceProjectId);
  }).pipe(
    Effect.provide(
      makeTestLayer(undefined, adapter, {
        ...adapter,
        instanceId: ProviderInstanceId.make("codex-other"),
      }),
    ),
  ),
);

it.effect("a send to a thread with an unused fork does not read its finished runs' history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:unused-fork-source");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-unused-fork-source"),
      threadId,
      projectId: ProjectId.make("project:unused-fork"),
      title: "Fork source",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const send = (name: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send-${name}`),
        threadId,
        messageId: MessageId.make(`message:${name}`),
        text: name,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    yield* send("before-fork");
    const run = (yield* projections.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("unused-fork-source:completed"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: now, completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork-unused"),
      sourceThreadId: threadId,
      targetThreadId: ThreadId.make("thread:unused-fork"),
      sourcePoint: { type: "run", runId: run.id },
      createdBy: "user",
      creationSource: "web",
    });
    // An attempt of a long-finished run; reading it fails, so a bounded send never does.
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json)
      VALUES ('obsolete-attempt', ${threadId}, 'old-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'completed', '{"obsolete":true}')`;
    const exit = yield* Effect.exit(send("after-fork"));
    assert.isTrue(Exit.isSuccess(exit), String(exit));
  }).pipe(Effect.provide(layerTest)),
);

/** A thread whose stable run sits below 25 failed ones. */
const forkSourceThread = Effect.fn(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const threadId = ThreadId.make("thread:fork-source");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-fork-source"),
    threadId,
    projectId: ProjectId.make("project:fork-source"),
    title: "Fork source",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("send-fork-source"),
    threadId,
    messageId: MessageId.make("message:fork-source"),
    text: "Work",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  const { runs, attempts, providerThreads } = yield* projections.getThreadRecords(threadId, [
    "runs",
    "attempts",
    "providerThreads",
  ]);
  const now = yield* DateTime.now;
  const run = {
    ...runs[0]!,
    status: "completed" as const,
    checkpointId: CheckpointId.make("checkpoint:fork-source"),
    startedAt: now,
    completedAt: now,
  };
  const attempt = attempts[0]!;
  const turnId = ProviderTurnId.make("provider-turn:fork-source");
  yield* projections.apply({
    id: EventId.make("fork-source:run"),
    type: "run.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: run,
  });
  yield* projections.apply({
    id: EventId.make("fork-source:attempt"),
    type: "run-attempt.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: { ...attempt, providerTurnId: turnId },
  });
  yield* projections.apply({
    id: EventId.make("fork-source:provider-thread"),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      ...providerThreads[0]!,
      nativeThreadRef: { driver: adapter.driver, nativeId: "native:fork", strength: "strong" },
    },
  });
  yield* projections.apply({
    id: EventId.make("fork-source:turn"),
    type: "provider-turn.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: {
      id: turnId,
      providerThreadId: attempt.providerThreadId,
      nodeId: attempt.rootNodeId,
      runAttemptId: attempt.id,
      nativeTurnRef: { driver: adapter.driver, nativeId: "native:fork-turn", strength: "strong" },
      ordinal: 3,
      status: "completed",
      startedAt: now,
      completedAt: now,
      tokenUsage: { usedTokens: 1234, updatedAt: DateTime.formatIso(now) },
    },
  });
  yield* projections.apply({
    id: EventId.make("fork-source:checkpoint"),
    type: "checkpoint.captured",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: {
      id: run.checkpointId,
      threadId,
      scopeId: CheckpointScopeId.make("checkpoint-scope:fork-source"),
      runId: run.id,
      nodeId: attempt.rootNodeId,
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: run.ordinal,
      ref: CheckpointRef.make("refs/t3/fork-source"),
      status: "ready",
      files: [],
      capturedAt: now,
    },
  });
  yield* sql`WITH RECURSIVE copies(i) AS (
      SELECT 1 UNION ALL SELECT i + 1 FROM copies WHERE i < 25
    )
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    SELECT 'failed-' || i, thread_id, ordinal + i, provider, 'failed', requested_at, completed_at,
      json_set(payload_json, '$.id', 'failed-' || i, '$.ordinal', ordinal + i, '$.status', 'failed')
    FROM copies, orchestration_v2_projection_runs WHERE run_id = ${run.id}`;
  return { threadId, run };
});

it.effect.each<{
  readonly from: "run" | "checkpoint" | "latest_stable";
  readonly sideChat?: boolean;
}>([{ from: "run" }, { from: "checkpoint" }, { from: "latest_stable", sideChat: true }])(
  "forks a long thread from its source run: %j",
  (scenario) => {
    const providerCalls: Array<unknown> = [];
    const layer = makeTestLayer(undefined, {
      ...liveSessionAdapter,
      openSession: (input) =>
        liveSessionAdapter.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            forkThread: (fork) =>
              Effect.sync(() => {
                providerCalls.push({
                  forkedFromTurnId: fork.providerTurnId,
                  sourceTurnIds: fork.sourceProviderTurns?.map((turn) => turn.id),
                });
                return {
                  ...fork.sourceProviderThread,
                  id: ProviderThreadId.make("provider-thread:forked"),
                  appThreadId: fork.targetThreadId,
                  providerSessionId: input.providerSessionId,
                  nativeThreadRef: {
                    driver: adapter.driver,
                    nativeId: "native:forked",
                    strength: "strong" as const,
                  },
                };
              }),
            startTurn: (turn) =>
              Effect.sync(() => {
                providerCalls.push({
                  startedText: turn.message.text.split("\n").at(-1),
                  nativeThreadId: turn.providerThread.nativeThreadRef?.nativeId,
                });
              }),
          })),
        ),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { threadId, run } = yield* forkSourceThread();
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
      SELECT 'before-source', thread_id, provider_thread_id, node_id, 1, status,
        json_set(payload_json, '$.id', 'before-source', '$.ordinal', 1, '$.runAttemptId', NULL)
      FROM orchestration_v2_projection_provider_turns WHERE thread_id = ${threadId}`;
      // Older than every run a fork needs, or rolled back; reading any of these fails.
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '1969-01-01T00:00:00.000Z',
        '1969-01-01T00:00:00.000Z', '{"obsolete":true}'),
        ('rolled-back-run', ${threadId}, -1, 'codex', 'rolled_back', '1969-01-01T00:00:00.000Z',
        '1969-01-01T00:00:00.000Z', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json)
      VALUES ('obsolete-attempt', ${threadId}, 'obsolete-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'completed', '{"obsolete":true}'),
        ('rolled-back-attempt', ${threadId}, 'rolled-back-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'rolled_back', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
        payload_json)
      VALUES ('obsolete-turn', ${threadId}, ${run.providerThreadId}, 'old-node',
        'obsolete-attempt', 0, 'completed', '{"obsolete":true}'),
        ('rolled-back-turn', ${threadId}, ${run.providerThreadId}, 'old-node',
        'rolled-back-attempt', 2, 'completed', '{"obsolete":true}')`;
      const targetThreadId = ThreadId.make("thread:fork-target");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("fork-long-thread"),
        sourceThreadId: threadId,
        targetThreadId,
        sourcePoint:
          scenario.from === "run"
            ? { type: "run", runId: run.id }
            : scenario.from === "checkpoint"
              ? { type: "checkpoint", checkpointId: run.checkpointId }
              : { type: "latest_stable" },
        ...(scenario.sideChat ? { sideChat: true } : {}),
        createdBy: "user",
        creationSource: "web",
      });
      const { contextTransfers } = yield* projections.getThreadRecords(targetThreadId, [
        "contextTransfers",
      ]);
      assert.lengthOf(contextTransfers, 1);
      assert.deepInclude(contextTransfers[0]?.sourcePoint, {
        threadId,
        runId: run.id,
        checkpointId: run.checkpointId,
        providerTurnRef: {
          driver: adapter.driver,
          nativeId: "native:fork-turn",
          strength: "strong",
        },
      });
      assert.equal(contextTransfers[0]?.sourceTokenUsage?.usedTokens, 1234);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-long-fork"),
        threadId: targetThreadId,
        messageId: MessageId.make("message:long-fork"),
        text: "What changed?",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      // The source's own start is still queued; only the fork's first turn is under test.
      yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}`;
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.deepEqual(providerCalls, [
        {
          forkedFromTurnId: "provider-turn:fork-source",
          sourceTurnIds: ["before-source", "provider-turn:fork-source"],
        },
        { startedText: "What changed?", nativeThreadId: "native:forked" },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("starts an agent pull request watch without reading runs Stop cannot have reached", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:agent-watch-history");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-agent-watch-history"),
      threadId,
      projectId: ProjectId.make("project:agent-watch-history"),
      title: "Agent watch",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // A run cancelled before it started is never the latest executed run; reading it fails.
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json,
        provider_instance_id)
      VALUES ('never-started', ${threadId}, 1, 'codex', 'cancelled', '2026-12-01T00:00:00.000Z',
        '{"obsolete":true}', 'codex')`;
    const exit = yield* Effect.exit(
      orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("agent-watch-history"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 15,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
      }),
    );
    assert.isTrue(Exit.isSuccess(exit), String(exit));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "checks steering once per running attempt and tolerates nested subagents without projections",
  () => {
    const warnings: Array<unknown> = [];
    const quiescence = Quiescence.makeController();
    const markerThreadId = ThreadId.make("thread:no-projection-marker");
    const endThreadId = ThreadId.make("thread:after-usage");
    const endRead = Deferred.makeUnsafe<void>();
    let markerReads = 0;
    const layer = makeTestLayer((store) => ({
      ...store,
      getThreadRecords: (threadId, fields, filter) =>
        store.getThreadRecords(threadId, fields, filter).pipe(
          Effect.ensuring(
            threadId === endThreadId
              ? Deferred.succeed(endRead, undefined)
              : Effect.sync(() => {
                  if (threadId === markerThreadId) markerReads++;
                }),
          ),
        ),
    })).pipe(
      Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)),
      Layer.provideMerge(
        Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(message);
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-no-projection-marker"),
        threadId: markerThreadId,
        projectId: ProjectId.make("project:no-projection"),
        title: "Marker",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const runningTurn = (threadId: ThreadId, name: string) =>
        ({
          id: EventId.make(`event:no-projection:${name}`),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make(`provider-turn:no-projection:${name}`),
            providerThreadId: ProviderThreadId.make(`provider-thread:no-projection:${name}`),
            nodeId: NodeId.make(`node:no-projection:${name}`),
            runAttemptId: RunAttemptId.make(`attempt:no-projection:${name}`),
            nativeTurnRef: {
              driver: adapter.driver,
              nativeId: `native:${name}`,
              strength: "strong",
            },
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        }) satisfies OrchestrationV2DomainEvent;
      // Provider-run subagents started by another subagent get no thread projection.
      yield* eventSink.write({
        events: [runningTurn(ThreadId.make("thread:subagent:nested"), "nested")],
      });
      // A running turn checks for parked messages once. Repeated usage does not
      // need another queue read, but a different attempt on the same thread does.
      const marker = runningTurn(markerThreadId, "marker");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:no-projection:run"),
            type: "run.created",
            threadId: markerThreadId,
            occurredAt: now,
            payload: {
              id: RunId.make("run:marker"),
              threadId: markerThreadId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: marker.payload.providerThreadId,
              userMessageId: MessageId.make("message:marker"),
              rootNodeId: marker.payload.nodeId,
              activeAttemptId: marker.payload.runAttemptId,
              status: "running",
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          marker,
          {
            ...marker,
            id: EventId.make("event:usage"),
            payload: {
              ...marker.payload,
              tokenUsage: { usedTokens: 123, maxTokens: 1000, updatedAt: DateTime.formatIso(now) },
            },
          },
          runningTurn(markerThreadId, "replacement"),
          runningTurn(endThreadId, "end"),
        ],
      });
      yield* Deferred.await(endRead);
      yield* quiescence.awaitIdle;
      assert.equal(markerReads, 2);
      assert.deepEqual(warnings, []);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "does not coalesce buffered provider command notifications with server command wakes",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:no-coalesce-provider-buffered");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-no-coalesce-provider-buffered"),
        threadId,
        projectId: ProjectId.make("project:no-coalesce-provider-buffered"),
        title: "Buffered provider isolation",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-no-coalesce-provider-buffered"),
        threadId,
        messageId: MessageId.make("message:no-coalesce-provider-buffered:active"),
        text: "Run commands",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;

      const serverMsg1 = MessageId.make("message:no-coalesce:server-1");
      const providerMsg1 = MessageId.make("message:no-coalesce:provider-1");
      const serverMsg2 = MessageId.make("message:no-coalesce:server-2");
      const providerMsg2 = MessageId.make("message:no-coalesce:provider-2");
      for (const item of [
        {
          messageId: serverMsg1,
          creationSource: "server" as const,
          summary: "watchdog-step-1: finished in 1.0s",
          text: "Watchdog step 1 completed",
        },
        {
          messageId: providerMsg1,
          creationSource: "provider" as const,
          summary: "CLI buffered command 1",
          text: "CLI buffered output 1",
        },
        {
          messageId: serverMsg2,
          creationSource: "server" as const,
          summary: "watchdog-step-2: failed with exit code 1",
          text: "Watchdog step 2 failed",
        },
        {
          messageId: providerMsg2,
          creationSource: "provider" as const,
          summary: "CLI buffered command 2",
          text: "CLI buffered output 2",
        },
      ]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:${item.messageId}`),
          messageId: item.messageId,
          threadId,
          text: item.text,
          notification: {
            source: { kind: "command" },
            outcome: item.summary.includes("failed") ? "failed" : "completed",
            summary: item.summary,
            detail: item.text,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: item.creationSource,
        });
      }

      yield* projections.apply({
        id: EventId.make("event:no-coalesce:active-completed"),
        type: "run.updated",
        threadId,
        runId: activeRun.id,
        occurredAt: now,
        payload: { ...activeRun, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-no-coalesce-1"),
        threadId,
      });

      const afterFirst = yield* projections.getThreadRecords(threadId, ["runs", "messages"]);
      const runByMsg = (messageId: MessageId) =>
        afterFirst.runs.find((run) => run.userMessageId === messageId);
      assert.equal(runByMsg(serverMsg1)?.status, "starting");
      assert.equal(runByMsg(serverMsg2)?.status, "cancelled");
      assert.equal(runByMsg(providerMsg1)?.status, "queued");
      assert.equal(runByMsg(providerMsg2)?.status, "queued");

      const consolidatedServer = afterFirst.messages.find((message) => message.id === serverMsg1);
      assert.isDefined(consolidatedServer);
      assert.include(consolidatedServer.text, "watchdog-step-1");
      assert.include(consolidatedServer.text, "watchdog-step-2");
      assert.notInclude(consolidatedServer.text, "CLI buffered command");

      const startedServerRun = runByMsg(serverMsg1)!;
      yield* projections.apply({
        id: EventId.make("event:no-coalesce:server-1-completed"),
        type: "run.updated",
        threadId,
        runId: startedServerRun.id,
        occurredAt: now,
        payload: { ...startedServerRun, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-no-coalesce-2"),
        threadId,
      });

      const afterSecond = yield* projections.getThreadRecords(threadId, ["runs"]);
      assert.equal(
        afterSecond.runs.find((run) => run.userMessageId === providerMsg1)?.status,
        "starting",
      );
      assert.equal(
        afterSecond.runs.find((run) => run.userMessageId === providerMsg2)?.status,
        "queued",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps coalesced superseded tasks claimed, preserves pending siblings, and reopens cleanly on winner cancel",
  () => {
    const offeredParentRunIds: Array<RunId> = [];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const parentThreadId = ThreadId.make("thread:coalesce-lifecycle-parent");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-coalesce-lifecycle"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:coalesce-lifecycle"),
        title: "Coalesce lifecycle",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const spawnParentBatch = (suffix: string, count: number) =>
        Effect.gen(function* () {
          const messageId = MessageId.make(`message:lifecycle:parent-${suffix}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`start-lifecycle-parent-${suffix}`),
            threadId: parentThreadId,
            messageId,
            text: `Spawn batch ${suffix}`,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const parentRun = (yield* projections.getThreadRecords(parentThreadId, [
            "runs",
          ])).runs.find((run) => run.userMessageId === messageId)!;
          for (let index = 0; index < count; index += 1) {
            yield* orchestrator.dispatch({
              type: "delegated_task.request",
              commandId: CommandId.make(`delegate-lifecycle-${suffix}-${index}`),
              parentThreadId,
              parentRunId: parentRun.id,
              parentNodeId: parentRun.rootNodeId!,
              title: `Worker ${suffix}-${index}`,
              task: `Work ${suffix}-${index}`,
              completionWake: "always",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "agent",
              creationSource: "mcp",
            });
          }
          const tasks = (yield* projections.getThreadRecords(parentThreadId, [
            "subagents",
          ])).subagents.filter((task) => task.runId === parentRun.id);
          const updatedParentRun = (yield* projections.getThreadRecords(parentThreadId, [
            "runs",
          ])).runs.find((run) => run.id === parentRun.id)!;
          yield* projections.apply({
            id: EventId.make(`event:lifecycle:parent-completed-${suffix}`),
            type: "run.updated",
            threadId: parentThreadId,
            runId: updatedParentRun.id,
            occurredAt: now,
            payload: { ...updatedParentRun, status: "completed", completedAt: now },
          });
          return { parentRunId: parentRun.id, tasks };
        });

      const batch0 = yield* spawnParentBatch("0", 1);
      const batch1 = yield* spawnParentBatch("1", 2);
      const batch2 = yield* spawnParentBatch("2", 1);
      const task0a = batch0.tasks[0]!;
      const task1a = batch1.tasks[0]!;
      const task1b = batch1.tasks[1]!;
      const task2a = batch2.tasks[0]!;

      const activeMsgId = MessageId.make("message:lifecycle:active");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-lifecycle-active"),
        threadId: parentThreadId,
        messageId: activeMsgId,
        text: "Active work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === activeMsgId,
      )!;

      for (const [index, task] of [task0a, task1a, task2a].entries()) {
        const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"]))
          .runs[0]!;
        yield* eventSink.write({
          commandId: CommandId.make(`command:runtime-reconcile:lifecycle-${index}`),
          events: [
            {
              id: EventId.make(`event:lifecycle:child-completed-${index}`),
              type: "run.updated",
              threadId: task.childThreadId!,
              runId: childRun.id,
              occurredAt: now,
              payload: { ...childRun, status: "completed", completedAt: now },
            },
          ],
        });
      }
      yield* orchestrator.recoverDelegatedTasks;

      const withDeliveries = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
      const delivery0 = withDeliveries.runs.find((run) => run.id === batch0.parentRunId)!
        .delegatedCompletion!.delivery!;
      const delivery1 = withDeliveries.runs.find((run) => run.id === batch1.parentRunId)!
        .delegatedCompletion!.delivery!;
      const delivery2 = withDeliveries.runs.find((run) => run.id === batch2.parentRunId)!
        .delegatedCompletion!.delivery!;
      for (const [index, entry] of [
        { parentRunId: batch0.parentRunId, delivery: delivery0 },
        { parentRunId: batch1.parentRunId, delivery: delivery1 },
        { parentRunId: batch2.parentRunId, delivery: delivery2 },
      ].entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`deliver-lifecycle-${index}`),
          threadId: parentThreadId,
          messageId: entry.delivery.messageId,
          text: "",
          attachments: [],
          delegatedCompletion: {
            parentRunId: entry.parentRunId,
            generation: entry.delivery.generation,
            taskIds: entry.delivery.taskIds,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }

      // Leave a terminal pending sibling on the superseded parent run.
      const currentTask1b = (yield* projections.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((task) => task.id === task1b.id)!;
      yield* projections.apply({
        id: EventId.make("event:lifecycle:task1b-pending"),
        type: "subagent.updated",
        threadId: parentThreadId,
        runId: batch1.parentRunId,
        nodeId: task1b.id,
        driver: currentTask1b.driver,
        providerInstanceId: currentTask1b.providerInstanceId,
        occurredAt: now,
        payload: {
          ...currentTask1b,
          status: "completed",
          result: "Pending sibling result",
          completedAt: now,
          updatedAt: now,
          completionDelivery: { state: "pending", observedByRunId: null },
        },
      });

      // Held queues must not coalesce before a wake is actually eligible to start.
      const beforeHold = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
      const queuedWake0 = beforeHold.runs.find((run) => run.userMessageId === delivery0.messageId)!;
      const queuedWake1 = beforeHold.runs.find((run) => run.userMessageId === delivery1.messageId)!;
      const queuedWake2 = beforeHold.runs.find((run) => run.userMessageId === delivery2.messageId)!;
      yield* projections.apply({
        id: EventId.make("event:lifecycle:active-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: activeRun.id,
        occurredAt: now,
        payload: { ...activeRun, status: "completed", completedAt: now },
      });
      for (const wake of [queuedWake0, queuedWake1, queuedWake2]) {
        yield* projections.apply({
          id: EventId.make(`event:lifecycle:hold-${wake.id}`),
          type: "run.updated",
          threadId: parentThreadId,
          runId: wake.id,
          occurredAt: now,
          payload: { ...wake, queueHeld: true },
        });
      }
      yield* orchestrator.resumeQueuedRuns;
      const whileHeld = yield* projections.getThreadRecords(parentThreadId, ["runs", "subagents"]);
      assert.equal(whileHeld.runs.find((run) => run.id === queuedWake0.id)?.status, "queued");
      assert.equal(whileHeld.runs.find((run) => run.id === queuedWake1.id)?.status, "queued");
      assert.equal(whileHeld.runs.find((run) => run.id === queuedWake2.id)?.status, "queued");
      assert.equal(
        whileHeld.subagents.find((task) => task.id === task1a.id)?.completionDelivery?.state,
        "claimed",
      );
      assert.equal(
        whileHeld.subagents.find((task) => task.id === task2a.id)?.completionDelivery?.state,
        "claimed",
      );

      offeredParentRunIds.length = 0;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-lifecycle-coalesce"),
        threadId: parentThreadId,
      });

      const afterCoalesce = yield* projections.getThreadRecords(parentThreadId, [
        "runs",
        "subagents",
      ]);
      const winnerRun = afterCoalesce.runs.find((run) => run.id === queuedWake0.id)!;
      assert.equal(winnerRun.status, "starting");
      assert.equal(
        afterCoalesce.runs.find((run) => run.id === queuedWake1.id)?.status,
        "cancelled",
      );
      assert.equal(
        afterCoalesce.runs.find((run) => run.id === queuedWake2.id)?.status,
        "cancelled",
      );
      assert.equal(
        afterCoalesce.subagents.find((task) => task.id === task0a.id)?.completionDelivery?.state,
        "claimed",
      );
      assert.equal(
        afterCoalesce.subagents.find((task) => task.id === task1a.id)?.completionDelivery?.state,
        "claimed",
      );
      assert.equal(
        afterCoalesce.subagents.find((task) => task.id === task2a.id)?.completionDelivery?.state,
        "claimed",
      );
      const parent1AfterCoalesce = afterCoalesce.runs.find((run) => run.id === batch1.parentRunId)!;
      const parent2AfterCoalesce = afterCoalesce.runs.find((run) => run.id === batch2.parentRunId)!;
      assert.deepEqual(parent1AfterCoalesce.delegatedCompletion?.delivery?.taskIds, [task1b.id]);
      assert.isNull(parent2AfterCoalesce.delegatedCompletion?.delivery);
      assert.include(offeredParentRunIds, batch1.parentRunId);

      // Cancelling the winner must reopen task0a, task1a, and task2a without losing pending sibling task1b.
      offeredParentRunIds.length = 0;
      yield* projections.apply({
        id: EventId.make("event:lifecycle:winner-cancelled"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: winnerRun.id,
        occurredAt: now,
        payload: { ...winnerRun, status: "cancelled", completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTasks;

      const afterCancel = yield* projections.getThreadRecords(parentThreadId, [
        "runs",
        "subagents",
      ]);
      const parent0AfterCancel = afterCancel.runs.find((run) => run.id === batch0.parentRunId)!;
      const parent1AfterCancel = afterCancel.runs.find((run) => run.id === batch1.parentRunId)!;
      const parent2AfterCancel = afterCancel.runs.find((run) => run.id === batch2.parentRunId)!;
      assert.deepEqual(parent0AfterCancel.delegatedCompletion?.delivery?.taskIds, [task0a.id]);
      assert.include(parent1AfterCancel.delegatedCompletion?.delivery?.taskIds ?? [], task1a.id);
      assert.include(parent1AfterCancel.delegatedCompletion?.delivery?.taskIds ?? [], task1b.id);
      assert.deepEqual(parent2AfterCancel.delegatedCompletion?.delivery?.taskIds, [task2a.id]);
      assert.notEqual(
        afterCancel.subagents.find((task) => task.id === task1a.id)?.completionDelivery?.state,
        "delivered",
      );
      assert.notEqual(
        afterCancel.subagents.find((task) => task.id === task2a.id)?.completionDelivery?.state,
        "delivered",
      );
      assert.include(offeredParentRunIds, batch0.parentRunId);
      assert.include(offeredParentRunIds, batch1.parentRunId);
      assert.include(offeredParentRunIds, batch2.parentRunId);

      // Re-coalescing reopened deliveries and completing the winner settles every contributing task.
      const activeMsg2 = MessageId.make("message:lifecycle:active-2");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-lifecycle-active-2"),
        threadId: parentThreadId,
        messageId: activeMsg2,
        text: "Active work 2",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun2 = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === activeMsg2,
      )!;
      const retry0 = parent0AfterCancel.delegatedCompletion!.delivery!;
      const retry2 = parent2AfterCancel.delegatedCompletion!.delivery!;
      for (const [index, entry] of [
        { parentRunId: batch0.parentRunId, delivery: retry0 },
        { parentRunId: batch2.parentRunId, delivery: retry2 },
      ].entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`deliver-lifecycle-retry-${index}`),
          threadId: parentThreadId,
          messageId: entry.delivery.messageId,
          text: "",
          attachments: [],
          delegatedCompletion: {
            parentRunId: entry.parentRunId,
            generation: entry.delivery.generation,
            taskIds: entry.delivery.taskIds,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }
      yield* projections.apply({
        id: EventId.make("event:lifecycle:active-2-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: activeRun2.id,
        occurredAt: now,
        payload: { ...activeRun2, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-lifecycle-retry"),
        threadId: parentThreadId,
      });
      const retryWinner = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === retry0.messageId,
      )!;
      assert.equal(retryWinner.status, "starting");
      yield* projections.apply({
        id: EventId.make("event:lifecycle:retry-winner-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: retryWinner.id,
        occurredAt: now,
        payload: { ...retryWinner, status: "completed", completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTasks;
      const afterComplete = yield* projections.getThreadRecords(parentThreadId, [
        "runs",
        "subagents",
      ]);
      assert.equal(
        afterComplete.subagents.find((task) => task.id === task0a.id)?.completionDelivery?.state,
        "delivered",
      );
      assert.equal(
        afterComplete.subagents.find((task) => task.id === task2a.id)?.completionDelivery?.state,
        "delivered",
      );
      assert.isNull(
        afterComplete.runs.find((run) => run.id === batch0.parentRunId)?.delegatedCompletion
          ?.delivery,
      );
      assert.isNull(
        afterComplete.runs.find((run) => run.id === batch2.parentRunId)?.delegatedCompletion
          ?.delivery,
      );
    }).pipe(
      Effect.provide(
        makeTestLayerWith({
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: (request) =>
                Effect.sync(() => {
                  if (request.delegatedCompletion !== undefined) {
                    offeredParentRunIds.push(request.delegatedCompletion.parentRunId);
                  }
                }),
              take: Effect.never,
            },
          ),
        }),
      ),
    );
  },
);

it.effect(
  "preserves cross-parent task titles and failed status in coalesced delegatedCompletion notification items",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const parentThreadId = ThreadId.make("thread:coalesce-cross-parent-notification");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-cross-parent-notification"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:cross-parent-notification"),
        title: "Cross-parent notification",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const batches: Array<{
        readonly parentRunId: RunId;
        readonly childThreadId: ThreadId;
        readonly status: "completed" | "failed";
      }> = [];
      for (const spec of [
        { key: "healthy", title: "Healthy worker", status: "completed" as const },
        { key: "broken", title: "Broken worker", status: "failed" as const },
      ]) {
        const messageId = MessageId.make(`message:cross-notify:${spec.key}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`start-cross-notify-${spec.key}`),
          threadId: parentThreadId,
          messageId,
          text: `Delegate ${spec.key}`,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`delegate-cross-notify-${spec.key}`),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          title: spec.title,
          task: `Run ${spec.title}`,
          completionWake: "always",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const task = (yield* projections.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((candidate) => candidate.runId === parentRun.id)!;
        const updatedParentRun = (yield* projections.getThreadRecords(parentThreadId, [
          "runs",
        ])).runs.find((run) => run.id === parentRun.id)!;
        yield* projections.apply({
          id: EventId.make(`event:cross-notify:parent-completed-${spec.key}`),
          type: "run.updated",
          threadId: parentThreadId,
          runId: updatedParentRun.id,
          occurredAt: now,
          payload: { ...updatedParentRun, status: "completed", completedAt: now },
        });
        batches.push({
          parentRunId: parentRun.id,
          childThreadId: task.childThreadId!,
          status: spec.status,
        });
      }

      const activeMsgId = MessageId.make("message:cross-notify:active");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-cross-notify-active"),
        threadId: parentThreadId,
        messageId: activeMsgId,
        text: "Wait for delegates",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === activeMsgId,
      )!;

      for (const [index, batch] of batches.entries()) {
        const childRun = (yield* projections.getThreadRecords(batch.childThreadId, ["runs"]))
          .runs[0]!;
        yield* eventSink.write({
          commandId: CommandId.make(`command:runtime-reconcile:cross-notify-${index}`),
          events: [
            {
              id: EventId.make(`event:cross-notify:child-settled-${index}`),
              type: "run.updated",
              threadId: batch.childThreadId,
              runId: childRun.id,
              occurredAt: now,
              payload: { ...childRun, status: batch.status, completedAt: now },
            },
          ],
        });
      }
      yield* orchestrator.recoverDelegatedTasks;

      const withDeliveries = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
      for (const [index, batch] of batches.entries()) {
        const delivery = withDeliveries.runs.find((run) => run.id === batch.parentRunId)!
          .delegatedCompletion!.delivery!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`deliver-cross-notify-${index}`),
          threadId: parentThreadId,
          messageId: delivery.messageId,
          text: "",
          attachments: [],
          delegatedCompletion: {
            parentRunId: batch.parentRunId,
            generation: delivery.generation,
            taskIds: delivery.taskIds,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }

      yield* projections.apply({
        id: EventId.make("event:cross-notify:active-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: activeRun.id,
        occurredAt: now,
        payload: { ...activeRun, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-cross-notify"),
        threadId: parentThreadId,
      });

      const after = yield* projections.getThreadRecords(parentThreadId, ["runs", "turnItems"]);
      const setupRunIds = new Set<RunId>([
        ...batches.map((batch) => batch.parentRunId),
        activeRun.id,
      ]);
      const startedWake = after.runs.find(
        (run) => !setupRunIds.has(run.id) && run.status === "starting",
      );
      assert.isDefined(startedWake);
      const notificationItem = after.turnItems.find(
        (item) => item.runId === startedWake.id && item.type === "notification",
      );
      assert.isDefined(notificationItem);
      assert.equal(notificationItem.type, "notification");
      if (notificationItem.type === "notification") {
        assert.equal(notificationItem.outcome, "failed");
        assert.include(notificationItem.summary, "failed");
        assert.include(notificationItem.summary, "Healthy worker");
        assert.include(notificationItem.summary, "Broken worker");
      }
    }).pipe(
      Effect.provide(
        makeTestLayerWith({
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            { offer: () => Effect.void, take: Effect.never },
          ),
        }),
      ),
    ),
);

it.effect(
  "does not coalesce queued delegated wakes before a busy-session hold or preflight failure",
  () => {
    const altInstanceId = ProviderInstanceId.make("codex-other");
    let busyBackground = false;
    let failAltCapabilities = false;
    const primaryAdapter = {
      ...adapter,
      openSession: (input) =>
        Effect.succeed({
          providerSession: {
            id: input.providerSessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready" as const,
            cwd: input.runtimePolicy.cwd,
            model: input.modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
            lastError: null,
          },
          events: Stream.empty,
          hasPendingBackgroundWorkForThread: () => Effect.sync(() => busyBackground),
          ensureThread: () => Effect.die("unused"),
          resumeThread: () => Effect.die("unused"),
          startTurn: () => Effect.void,
          resumeTurn: () => Effect.void,
          compactThread: () => Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          unloadThread: () => Effect.void,
          respondRuntimeRequest: () => Effect.void,
          close: () => Effect.void,
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
    } satisfies ProviderAdapter.ProviderAdapter["Service"];
    const altAdapter = {
      ...adapter,
      instanceId: altInstanceId,
      getCapabilities: () =>
        failAltCapabilities
          ? Effect.fail(
              new ProviderAdapter.ProviderAdapterCapabilitiesError({
                driver: adapter.driver,
                cause: "preflight capability failure",
              }),
            )
          : Effect.succeed(CodexProviderCapabilities),
    } satisfies ProviderAdapter.ProviderAdapter["Service"];
    const adapterMap = new Map<ProviderInstanceId, ProviderAdapter.ProviderAdapter["Service"]>([
      [instanceId, primaryAdapter],
      [altInstanceId, altAdapter],
    ]);
    const customRegistryLayer = Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        get: (id) => {
          const found = adapterMap.get(id);
          return found !== undefined
            ? Effect.succeed(found)
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId: id }),
              );
        },
        getMetadata: (id) =>
          adapterMap.has(id)
            ? Effect.succeed({
                driver: adapter.driver,
                continuationKey: "codex:shared-home",
                enabled: true,
                capabilities: CodexProviderCapabilities,
              })
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId: id }),
              ),
        list: () => Effect.succeed(Array.from(adapterMap.keys())),
      }),
    );
    const customLayer = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "coalesce-preflight-hold" },
        customRegistryLayer,
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            { offer: () => Effect.void, take: Effect.never },
          ),
        },
      ),
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const parentThreadId = ThreadId.make("thread:coalesce-preflight-parent");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-coalesce-preflight"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:coalesce-preflight"),
        title: "Coalesce preflight hold",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const spawnBatch = (suffix: string) =>
        Effect.gen(function* () {
          const messageId = MessageId.make(`message:preflight:parent-${suffix}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`start-preflight-parent-${suffix}`),
            threadId: parentThreadId,
            messageId,
            text: `Spawn ${suffix}`,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const parentRun = (yield* projections.getThreadRecords(parentThreadId, [
            "runs",
          ])).runs.find((run) => run.userMessageId === messageId)!;
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`delegate-preflight-${suffix}`),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            title: `Worker ${suffix}`,
            task: `Work ${suffix}`,
            completionWake: "always",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
          });
          const task = (yield* projections.getThreadRecords(parentThreadId, [
            "subagents",
          ])).subagents.find((candidate) => candidate.runId === parentRun.id)!;
          const updatedParent = (yield* projections.getThreadRecords(parentThreadId, [
            "runs",
          ])).runs.find((run) => run.id === parentRun.id)!;
          yield* projections.apply({
            id: EventId.make(`event:preflight:parent-completed-${suffix}`),
            type: "run.updated",
            threadId: parentThreadId,
            runId: updatedParent.id,
            occurredAt: now,
            payload: { ...updatedParent, status: "completed", completedAt: now },
          });
          return { parentRunId: parentRun.id, task };
        });

      const batch0 = yield* spawnBatch("0");
      const batch1 = yield* spawnBatch("1");

      const activeMsgId = MessageId.make("message:preflight:active");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-preflight-active"),
        threadId: parentThreadId,
        messageId: activeMsgId,
        text: "Active work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeProjection = yield* projections.getThreadRecords(parentThreadId, [
        "runs",
        "providerThreads",
      ]);
      const activeRun = activeProjection.runs.find((run) => run.userMessageId === activeMsgId)!;
      const activeProviderThread = activeProjection.providerThreads.find(
        (candidate) => candidate.id === activeRun.providerThreadId,
      )!;
      const sessionId = ProviderSessionId.make("session:preflight:busy");
      yield* sessionManager.open({
        threadId: parentThreadId,
        providerSessionId: sessionId,
        modelSelection,
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        },
      });
      yield* projections.apply({
        id: EventId.make("event:preflight:attach-session"),
        type: "provider-session.attached",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: process.cwd(),
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:preflight:attach-session-thread"),
        type: "provider-thread.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...activeProviderThread,
          providerSessionId: sessionId,
          nativeThreadRef: {
            driver: adapter.driver,
            nativeId: "native:preflight:thread",
            strength: "strong",
          },
          status: "idle",
          updatedAt: now,
        },
      });

      for (const [index, batch] of [batch0, batch1].entries()) {
        const childRun = (yield* projections.getThreadRecords(batch.task.childThreadId!, ["runs"]))
          .runs[0]!;
        yield* eventSink.write({
          commandId: CommandId.make(`command:runtime-reconcile:preflight-${index}`),
          events: [
            {
              id: EventId.make(`event:preflight:child-completed-${index}`),
              type: "run.updated",
              threadId: batch.task.childThreadId!,
              runId: childRun.id,
              occurredAt: now,
              payload: { ...childRun, status: "completed", completedAt: now },
            },
          ],
        });
      }
      yield* orchestrator.recoverDelegatedTasks;

      const withDeliveries = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
      const delivery0 = withDeliveries.runs.find((run) => run.id === batch0.parentRunId)!
        .delegatedCompletion!.delivery!;
      const delivery1 = withDeliveries.runs.find((run) => run.id === batch1.parentRunId)!
        .delegatedCompletion!.delivery!;
      for (const [index, entry] of [
        { parentRunId: batch0.parentRunId, delivery: delivery0 },
        { parentRunId: batch1.parentRunId, delivery: delivery1 },
      ].entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`deliver-preflight-${index}`),
          threadId: parentThreadId,
          messageId: entry.delivery.messageId,
          text: "",
          attachments: [],
          delegatedCompletion: {
            parentRunId: entry.parentRunId,
            generation: entry.delivery.generation,
            taskIds: entry.delivery.taskIds,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }

      const queuedBefore = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
      const wake0 = queuedBefore.runs.find((run) => run.userMessageId === delivery0.messageId)!;
      const wake1 = queuedBefore.runs.find((run) => run.userMessageId === delivery1.messageId)!;
      yield* projections.apply({
        id: EventId.make("event:preflight:active-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: activeRun.id,
        occurredAt: now,
        payload: { ...activeRun, status: "completed", completedAt: now },
      });
      // Switch thread selection to the sibling instance so queued start plans restart_and_resume.
      const currentThread = yield* projections.getThread(parentThreadId);
      yield* projections.apply({
        id: EventId.make("event:preflight:switch-thread-to-alt"),
        type: "thread.provider-switched",
        threadId: parentThreadId,
        providerInstanceId: altInstanceId,
        occurredAt: now,
        payload: {
          ...currentThread,
          providerInstanceId: altInstanceId,
          modelSelection: { instanceId: altInstanceId, model: modelSelection.model },
          updatedAt: now,
        },
      });

      // Busy-session hold must hold both wakes without cancelling or mutating sibling wakes.
      busyBackground = true;
      yield* orchestrator.resumeQueuedRuns;
      const afterBusyHold = yield* projections.getThreadRecords(parentThreadId, [
        "runs",
        "messages",
        "subagents",
      ]);
      assert.equal(afterBusyHold.runs.find((run) => run.id === wake0.id)?.status, "queued");
      assert.equal(afterBusyHold.runs.find((run) => run.id === wake0.id)?.queueHeld, true);
      assert.equal(afterBusyHold.runs.find((run) => run.id === wake1.id)?.status, "queued");
      assert.equal(afterBusyHold.runs.find((run) => run.id === wake1.id)?.queueHeld, true);
      assert.deepEqual(
        afterBusyHold.messages.find((msg) => msg.id === delivery0.messageId)?.delegatedCompletion
          ?.taskIds,
        [batch0.task.id],
      );
      assert.deepEqual(
        afterBusyHold.runs.find((run) => run.id === batch0.parentRunId)?.delegatedCompletion
          ?.delivery?.taskIds,
        [batch0.task.id],
      );
      assert.deepEqual(
        afterBusyHold.runs.find((run) => run.id === batch1.parentRunId)?.delegatedCompletion
          ?.delivery?.taskIds,
        [batch1.task.id],
      );
      assert.equal(
        afterBusyHold.subagents.find((task) => task.id === batch1.task.id)?.completionDelivery
          ?.state,
        "claimed",
      );

      // A pre-start capability failure on wake0 must fail only wake0 and keep wake1 intact.
      busyBackground = false;
      failAltCapabilities = true;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-preflight-fail"),
        threadId: parentThreadId,
      });
      const afterPreflightFailure = yield* projections.getThreadRecords(parentThreadId, [
        "runs",
        "messages",
        "subagents",
      ]);
      assert.equal(afterPreflightFailure.runs.find((run) => run.id === wake0.id)?.status, "failed");
      assert.equal(afterPreflightFailure.runs.find((run) => run.id === wake1.id)?.status, "queued");
      assert.deepEqual(
        afterPreflightFailure.messages.find((msg) => msg.id === delivery0.messageId)
          ?.delegatedCompletion?.taskIds,
        [batch0.task.id],
      );
      assert.deepEqual(
        afterPreflightFailure.runs.find((run) => run.id === batch1.parentRunId)?.delegatedCompletion
          ?.delivery?.taskIds,
        [batch1.task.id],
      );
      assert.equal(
        afterPreflightFailure.subagents.find((task) => task.id === batch1.task.id)
          ?.completionDelivery?.state,
        "claimed",
      );
    }).pipe(Effect.provide(customLayer), Effect.scoped);
  },
);

it.effect(
  "reopens merged tasks on failed coalesced winner, disposes cross-parent cancels, and stamps task runId on accept",
  () => {
    const offeredParentRunIds: Array<RunId> = [];
    let restartOnModelSwitch = false;
    const customAdapter = {
      ...adapter,
      planSelectionTransition: () =>
        Effect.succeed(
          restartOnModelSwitch
            ? ({ type: "restart_session" } as const)
            : ({ type: "apply_on_next_turn" } as const),
        ),
      openSession: (input) =>
        Effect.succeed({
          providerSession: {
            id: input.providerSessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready" as const,
            cwd: input.runtimePolicy.cwd,
            model: input.modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
            lastError: null,
          },
          events: Stream.empty,
          ensureThread: () => Effect.die("unused"),
          resumeThread: () => Effect.die("unused"),
          startTurn: () => Effect.void,
          resumeTurn: () => Effect.void,
          compactThread: () => Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          unloadThread: () => Effect.void,
          respondRuntimeRequest: () => Effect.void,
          close: () => Effect.void,
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
    } satisfies ProviderAdapter.ProviderAdapter["Service"];
    const customLayer = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "coalesce-fail-cancel-accept" },
        ProviderAdapterRegistry.layerFromAdapters([customAdapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: (request) =>
                Effect.sync(() => {
                  if (request.delegatedCompletion !== undefined) {
                    offeredParentRunIds.push(request.delegatedCompletion.parentRunId);
                  }
                }),
              take: Effect.never,
            },
          ),
        },
      ),
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const parentThreadId = ThreadId.make("thread:coalesce-fail-cancel-accept");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-coalesce-fca"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:coalesce-fca"),
        title: "Coalesce fail cancel accept",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const spawnBatch = (suffix: string, count: number) =>
        Effect.gen(function* () {
          const messageId = MessageId.make(`message:fca:parent-${suffix}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`start-fca-parent-${suffix}`),
            threadId: parentThreadId,
            messageId,
            text: `Spawn ${suffix}`,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const parentRun = (yield* projections.getThreadRecords(parentThreadId, [
            "runs",
          ])).runs.find((run) => run.userMessageId === messageId)!;
          for (let index = 0; index < count; index += 1) {
            yield* orchestrator.dispatch({
              type: "delegated_task.request",
              commandId: CommandId.make(`delegate-fca-${suffix}-${index}`),
              parentThreadId,
              parentRunId: parentRun.id,
              parentNodeId: parentRun.rootNodeId!,
              title: `Worker ${suffix}-${index}`,
              task: `Work ${suffix}-${index}`,
              completionWake: "always",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "agent",
              creationSource: "mcp",
            });
          }
          const tasks = (yield* projections.getThreadRecords(parentThreadId, [
            "subagents",
          ])).subagents.filter((candidate) => candidate.runId === parentRun.id);
          const updatedParent = (yield* projections.getThreadRecords(parentThreadId, [
            "runs",
          ])).runs.find((run) => run.id === parentRun.id)!;
          yield* projections.apply({
            id: EventId.make(`event:fca:parent-completed-${suffix}`),
            type: "run.updated",
            threadId: parentThreadId,
            runId: updatedParent.id,
            occurredAt: now,
            payload: { ...updatedParent, status: "completed", completedAt: now },
          });
          return { parentRunId: parentRun.id, tasks };
        });

      const batch0 = yield* spawnBatch("0", 1);
      const batch1 = yield* spawnBatch("1", 2);
      const task0a = batch0.tasks[0]!;
      const task1a = batch1.tasks[0]!;
      const task1b = batch1.tasks[1]!;

      const activeMsgId = MessageId.make("message:fca:active-1");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-fca-active-1"),
        threadId: parentThreadId,
        messageId: activeMsgId,
        text: "Active 1",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === activeMsgId,
      )!;

      for (const [index, task] of [task0a, task1a].entries()) {
        const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"]))
          .runs[0]!;
        yield* eventSink.write({
          commandId: CommandId.make(`command:runtime-reconcile:fca-${index}`),
          events: [
            {
              id: EventId.make(`event:fca:child-completed-${index}`),
              type: "run.updated",
              threadId: task.childThreadId!,
              runId: childRun.id,
              occurredAt: now,
              payload: { ...childRun, status: "completed", completedAt: now },
            },
          ],
        });
      }
      yield* orchestrator.recoverDelegatedTasks;

      const withDeliveries = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
      const delivery0 = withDeliveries.runs.find((run) => run.id === batch0.parentRunId)!
        .delegatedCompletion!.delivery!;
      const delivery1 = withDeliveries.runs.find((run) => run.id === batch1.parentRunId)!
        .delegatedCompletion!.delivery!;
      for (const [index, entry] of [
        { parentRunId: batch0.parentRunId, delivery: delivery0 },
        { parentRunId: batch1.parentRunId, delivery: delivery1 },
      ].entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`deliver-fca-${index}`),
          threadId: parentThreadId,
          messageId: entry.delivery.messageId,
          text: "",
          attachments: [],
          delegatedCompletion: {
            parentRunId: entry.parentRunId,
            generation: entry.delivery.generation,
            taskIds: entry.delivery.taskIds,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }
      // Leave a pending sibling on parent1 alongside task1a.
      const currentTask1b = (yield* projections.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((task) => task.id === task1b.id)!;
      yield* projections.apply({
        id: EventId.make("event:fca:task1b-pending"),
        type: "subagent.updated",
        threadId: parentThreadId,
        runId: batch1.parentRunId,
        nodeId: task1b.id,
        driver: currentTask1b.driver,
        providerInstanceId: currentTask1b.providerInstanceId,
        occurredAt: now,
        payload: {
          ...currentTask1b,
          status: "completed",
          result: "Sibling pending",
          completedAt: now,
          updatedAt: now,
          completionDelivery: { state: "pending", observedByRunId: null },
        },
      });

      yield* projections.apply({
        id: EventId.make("event:fca:active-1-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: activeRun.id,
        occurredAt: now,
        payload: { ...activeRun, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-fca-coalesce"),
        threadId: parentThreadId,
      });

      const winnerRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === delivery0.messageId,
      )!;
      assert.equal(winnerRun.status, "starting");

      // Failing the coalesced winner must reopen both task0a and cross-parent task1a (with task1b).
      offeredParentRunIds.length = 0;
      yield* projections.apply({
        id: EventId.make("event:fca:winner-failed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: winnerRun.id,
        occurredAt: now,
        payload: { ...winnerRun, status: "failed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTasks;

      const afterFail = yield* projections.getThreadRecords(parentThreadId, ["runs", "subagents"]);
      const parent0AfterFail = afterFail.runs.find((run) => run.id === batch0.parentRunId)!;
      const parent1AfterFail = afterFail.runs.find((run) => run.id === batch1.parentRunId)!;
      assert.deepEqual(parent0AfterFail.delegatedCompletion?.delivery?.taskIds, [task0a.id]);
      assert.include(parent1AfterFail.delegatedCompletion?.delivery?.taskIds ?? [], task1a.id);
      assert.include(parent1AfterFail.delegatedCompletion?.delivery?.taskIds ?? [], task1b.id);
      assert.equal(
        afterFail.subagents.find((task) => task.id === task0a.id)?.completionDelivery?.state,
        "claimed",
      );
      assert.equal(
        afterFail.subagents.find((task) => task.id === task1a.id)?.completionDelivery?.state,
        "claimed",
      );
      assert.include(offeredParentRunIds, batch0.parentRunId);
      assert.include(offeredParentRunIds, batch1.parentRunId);

      // Cancelling a queued wake that spans multiple parents disposes every contributing task.
      const activeMsg2 = MessageId.make("message:fca:active-2");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-fca-active-2"),
        threadId: parentThreadId,
        messageId: activeMsg2,
        text: "Active 2",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun2 = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === activeMsg2,
      )!;
      const retryDelivery0 = parent0AfterFail.delegatedCompletion!.delivery!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("deliver-fca-merged-for-cancel"),
        threadId: parentThreadId,
        messageId: retryDelivery0.messageId,
        text: "",
        attachments: [],
        delegatedCompletion: {
          parentRunId: batch0.parentRunId,
          generation: retryDelivery0.generation,
          taskIds: [task0a.id, task1a.id],
        },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      const queuedMergedState = yield* projections.getThreadRecords(parentThreadId, [
        "runs",
        "messages",
      ]);
      const queuedMerged = queuedMergedState.runs.find(
        (run) => run.userMessageId === retryDelivery0.messageId,
      )!;
      const queuedMergedMessage = queuedMergedState.messages.find(
        (msg) => msg.id === retryDelivery0.messageId,
      )!;
      yield* projections.apply({
        id: EventId.make("event:fca:merged-queued-message"),
        type: "message.updated",
        threadId: parentThreadId,
        runId: queuedMerged.id,
        occurredAt: now,
        payload: {
          ...queuedMergedMessage,
          delegatedCompletion: {
            ...queuedMergedMessage.delegatedCompletion!,
            taskIds: [task0a.id, task1a.id],
          },
          updatedAt: now,
        },
      });
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel-fca-merged-wake"),
        threadId: parentThreadId,
        runId: queuedMerged.id,
      });
      const afterCancel = yield* projections.getThreadRecords(parentThreadId, [
        "runs",
        "subagents",
      ]);
      assert.equal(
        afterCancel.subagents.find((task) => task.id === task0a.id)?.completionDelivery?.state,
        "disposed",
      );
      assert.equal(
        afterCancel.subagents.find((task) => task.id === task1a.id)?.completionDelivery?.state,
        "disposed",
      );
      assert.equal(
        afterCancel.subagents.find((task) => task.id === task1b.id)?.completionDelivery?.state,
        "claimed",
      );
      assert.equal(
        afterCancel.runs.find((run) => run.id === batch0.parentRunId)?.delegatedCompletion
          ?.disposition,
        "disposed",
      );
      assert.equal(
        afterCancel.runs.find((run) => run.id === batch1.parentRunId)?.delegatedCompletion
          ?.disposition,
        "open",
      );
      yield* projections.apply({
        id: EventId.make("event:fca:active-2-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: activeRun2.id,
        occurredAt: now,
        payload: { ...activeRun2, status: "completed", completedAt: now },
      });

      // Accepting a cross-parent coalesced wake during steering restart stamps each task's own runId.
      const batch2 = yield* spawnBatch("2", 1);
      const batch3 = yield* spawnBatch("3", 1);
      const task2a = batch2.tasks[0]!;
      const task3a = batch3.tasks[0]!;
      const activeMsg3 = MessageId.make("message:fca:active-3");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-fca-active-3"),
        threadId: parentThreadId,
        messageId: activeMsg3,
        text: "Active 3",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun3 = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === activeMsg3,
      )!;
      for (const [index, task] of [task2a, task3a].entries()) {
        const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"]))
          .runs[0]!;
        yield* eventSink.write({
          commandId: CommandId.make(`command:runtime-reconcile:fca-accept-${index}`),
          events: [
            {
              id: EventId.make(`event:fca:accept-child-completed-${index}`),
              type: "run.updated",
              threadId: task.childThreadId!,
              runId: childRun.id,
              occurredAt: now,
              payload: { ...childRun, status: "completed", completedAt: now },
            },
          ],
        });
      }
      yield* orchestrator.recoverDelegatedTasks;
      const acceptDeliveries = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
      const delivery2 = acceptDeliveries.runs.find((run) => run.id === batch2.parentRunId)!
        .delegatedCompletion!.delivery!;
      const delivery3 = acceptDeliveries.runs.find((run) => run.id === batch3.parentRunId)!
        .delegatedCompletion!.delivery!;
      for (const [index, entry] of [
        { parentRunId: batch2.parentRunId, delivery: delivery2 },
        { parentRunId: batch3.parentRunId, delivery: delivery3 },
      ].entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`deliver-fca-accept-${index}`),
          threadId: parentThreadId,
          messageId: entry.delivery.messageId,
          text: "",
          attachments: [],
          delegatedCompletion: {
            parentRunId: entry.parentRunId,
            generation: entry.delivery.generation,
            taskIds: entry.delivery.taskIds,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }
      yield* projections.apply({
        id: EventId.make("event:fca:active-3-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: activeRun3.id,
        occurredAt: now,
        payload: { ...activeRun3, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-fca-accept"),
        threadId: parentThreadId,
      });
      const runningState = yield* projections.getThreadRecords(parentThreadId, [
        "runs",
        "providerThreads",
      ]);
      const runningWake = runningState.runs.find(
        (run) => run.userMessageId === delivery2.messageId,
      )!;
      const wakeProviderThread = runningState.providerThreads.find(
        (candidate) => candidate.id === runningWake.providerThreadId,
      )!;
      const liveSessionId = ProviderSessionId.make("session:fca:accept");
      yield* sessionManager.open({
        threadId: parentThreadId,
        providerSessionId: liveSessionId,
        modelSelection,
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        },
      });
      yield* projections.apply({
        id: EventId.make("event:fca:accept-session"),
        type: "provider-session.attached",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          id: liveSessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: process.cwd(),
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:fca:accept-provider-thread"),
        type: "provider-thread.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...wakeProviderThread,
          providerSessionId: liveSessionId,
          status: "active",
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:fca:accept-wake-running"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: runningWake.id,
        occurredAt: now,
        payload: { ...runningWake, status: "running", startedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:fca:accept-wake-turn"),
        type: "provider-turn.updated",
        threadId: parentThreadId,
        runId: runningWake.id,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:fca:accept"),
          providerThreadId: wakeProviderThread.id,
          nodeId: runningWake.rootNodeId!,
          runAttemptId: runningWake.activeAttemptId!,
          nativeTurnRef: {
            driver: adapter.driver,
            nativeId: "native:fca:turn",
            strength: "strong",
          },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });

      restartOnModelSwitch = true;
      const restartReceipt = yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer-fca-restart-accept"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:fca:steer-restart"),
        text: "Steer with model switch",
        attachments: [],
        modelSelection: { instanceId, model: "gpt-6" },
        dispatchMode: { type: "restart_active", targetRunId: runningWake.id },
        createdBy: "user",
        creationSource: "web",
      });
      const acceptedSubagentEvents = restartReceipt.storedEvents.flatMap(({ event }) =>
        event.type === "subagent.updated" && event.payload.completionDelivery?.state === "delivered"
          ? [event]
          : [],
      );
      const task2Event = acceptedSubagentEvents.find((event) => event.nodeId === task2a.id);
      const task3Event = acceptedSubagentEvents.find((event) => event.nodeId === task3a.id);
      assert.isDefined(task2Event);
      assert.isDefined(task3Event);
      assert.equal(task2Event.runId, batch2.parentRunId);
      assert.equal(task3Event.runId, batch3.parentRunId);
    }).pipe(Effect.provide(customLayer), Effect.scoped);
  },
);

it.effect(
  "settles cross-parent coalesced wakes as delivered after prompt delivery or non-retryable failure, and retries contributing tasks on prompt drop up to the retry limit",
  () => {
    const offered: Array<{
      readonly parentRunId: RunId;
      readonly delayMs: number | undefined;
    }> = [];
    const customLayer = makeTestLayerWith({
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        {
          offer: (request) =>
            Effect.sync(() => {
              if (request.delegatedCompletion !== undefined) {
                offered.push({
                  parentRunId: request.delegatedCompletion.parentRunId,
                  delayMs: request.delayMs,
                });
              }
            }),
          take: Effect.never,
        },
      ),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;

      const setupCrossParentWake = (tag: string) =>
        Effect.gen(function* () {
          const parentThreadId = ThreadId.make(`thread:cross-settle-${tag}`);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create-cross-settle-${tag}`),
            threadId: parentThreadId,
            projectId: ProjectId.make(`project:cross-settle-${tag}`),
            title: `Cross settle ${tag}`,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunIds: Array<RunId> = [];
          const taskIds: Array<NodeId> = [];
          const childThreadIds: Array<ThreadId> = [];
          for (const index of [0, 1]) {
            const msgId = MessageId.make(`message:cross-settle-${tag}:p${index}`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`start-cross-settle-${tag}-p${index}`),
              threadId: parentThreadId,
              messageId: msgId,
              text: `Delegate ${index}`,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            const parentRun = (yield* projections.getThreadRecords(parentThreadId, [
              "runs",
            ])).runs.find((run) => run.userMessageId === msgId)!;
            parentRunIds.push(parentRun.id);
            yield* orchestrator.dispatch({
              type: "delegated_task.request",
              commandId: CommandId.make(`delegate-cross-settle-${tag}-${index}`),
              parentThreadId,
              parentRunId: parentRun.id,
              parentNodeId: parentRun.rootNodeId!,
              title: `Worker ${index}`,
              task: `Work ${index}`,
              completionWake: "always",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "agent",
              creationSource: "mcp",
            });
            const task = (yield* projections.getThreadRecords(parentThreadId, [
              "subagents",
            ])).subagents.find((candidate) => candidate.runId === parentRun.id)!;
            taskIds.push(task.id);
            childThreadIds.push(task.childThreadId!);
            const updatedParent = (yield* projections.getThreadRecords(parentThreadId, [
              "runs",
            ])).runs.find((run) => run.id === parentRun.id)!;
            yield* projections.apply({
              id: EventId.make(`event:cross-settle-${tag}:p-done-${index}`),
              type: "run.updated",
              threadId: parentThreadId,
              runId: updatedParent.id,
              occurredAt: now,
              payload: { ...updatedParent, status: "completed", completedAt: now },
            });
          }

          const activeMsgId = MessageId.make(`message:cross-settle-${tag}:active`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`start-cross-settle-${tag}-active`),
            threadId: parentThreadId,
            messageId: activeMsgId,
            text: "Busy",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const activeRun = (yield* projections.getThreadRecords(parentThreadId, [
            "runs",
          ])).runs.find((run) => run.userMessageId === activeMsgId)!;

          for (const [index, childThreadId] of childThreadIds.entries()) {
            const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"]))
              .runs[0]!;
            yield* eventSink.write({
              commandId: CommandId.make(`command:runtime-reconcile:cs-${tag}-${index}`),
              events: [
                {
                  id: EventId.make(`event:cross-settle-${tag}:child-done-${index}`),
                  type: "run.updated",
                  threadId: childThreadId,
                  runId: childRun.id,
                  occurredAt: now,
                  payload: { ...childRun, status: "completed", completedAt: now },
                },
              ],
            });
          }
          yield* orchestrator.recoverDelegatedTasks;

          const withDeliveries = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
          for (const [index, parentRunId] of parentRunIds.entries()) {
            const parentRun = withDeliveries.runs.find((run) => run.id === parentRunId)!;
            const delivery = parentRun.delegatedCompletion!.delivery!;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`deliver-cross-settle-${tag}-${index}`),
              threadId: parentThreadId,
              messageId: delivery.messageId,
              text: "",
              attachments: [],
              delegatedCompletion: {
                parentRunId: parentRun.id,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
            });
          }

          yield* projections.apply({
            id: EventId.make(`event:cross-settle-${tag}:active-done`),
            type: "run.updated",
            threadId: parentThreadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeRun, status: "completed", completedAt: now },
          });
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`resume-cross-settle-${tag}`),
            threadId: parentThreadId,
          });
          const setupIds = new Set<RunId>([...parentRunIds, activeRun.id]);
          const coalescedRun = (yield* projections.getThreadRecords(parentThreadId, [
            "runs",
          ])).runs.find((run) => !setupIds.has(run.id) && run.status === "starting")!;
          return { parentThreadId, parentRunIds, taskIds, coalescedRun };
        });

      // 1) Mid-turn / validation_error failure must settle all merged tasks as delivered and not re-offer.
      const delivered = yield* setupCrossParentWake("delivered");
      offered.length = 0;
      yield* projections.apply({
        id: EventId.make("event:cross-settle-delivered:turn"),
        type: "provider-turn.updated",
        threadId: delivered.parentThreadId,
        runId: delivered.coalescedRun.id,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:cross-settle-delivered"),
          providerThreadId: delivered.coalescedRun.providerThreadId!,
          nodeId: delivered.coalescedRun.rootNodeId!,
          runAttemptId: delivered.coalescedRun.activeAttemptId!,
          nativeTurnRef: {
            driver: adapter.driver,
            nativeId: "native-cross-settle-delivered",
            strength: "strong",
          },
          ordinal: 1,
          status: "failed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:cross-settle-delivered:error"),
        type: "turn-item.updated",
        threadId: delivered.parentThreadId,
        runId: delivered.coalescedRun.id,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("turn-item:cross-settle-delivered:error"),
          threadId: delivered.parentThreadId,
          runId: delivered.coalescedRun.id,
          nodeId: delivered.coalescedRun.rootNodeId!,
          providerThreadId: delivered.coalescedRun.providerThreadId!,
          providerTurnId: ProviderTurnId.make("provider-turn:cross-settle-delivered"),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 999,
          status: "failed",
          title: "Error",
          type: "error",
          failure: {
            class: "validation_error",
            message: "Invalid input",
            code: null,
            retryable: false,
          },
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:cross-settle-delivered:failed"),
        type: "run.updated",
        threadId: delivered.parentThreadId,
        runId: delivered.coalescedRun.id,
        occurredAt: now,
        payload: {
          ...delivered.coalescedRun,
          status: "failed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* orchestrator.recoverDelegatedTask(delivered.parentThreadId, {
        completedRunId: delivered.coalescedRun.id,
      });
      const deliveredSubagents = (yield* projections.getThreadRecords(delivered.parentThreadId, [
        "subagents",
      ])).subagents;
      assert.deepStrictEqual(
        deliveredSubagents.map((task) => task.completionDelivery?.state),
        ["delivered", "delivered"],
      );
      assert.strictEqual(offered.length, 0);

      // 2) Interrupted prompt-dropped cross-parent wake retries both parents with the plan delay,
      // and stops retrying once each task exhausts its retry budget.
      const dropped = yield* setupCrossParentWake("dropped");
      offered.length = 0;
      yield* projections.apply({
        id: EventId.make("event:cross-settle-dropped:turn-1"),
        type: "provider-turn.updated",
        threadId: dropped.parentThreadId,
        runId: dropped.coalescedRun.id,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:cross-settle-dropped-1"),
          providerThreadId: dropped.coalescedRun.providerThreadId!,
          nodeId: dropped.coalescedRun.rootNodeId!,
          runAttemptId: dropped.coalescedRun.activeAttemptId!,
          nativeTurnRef: {
            driver: adapter.driver,
            nativeId: "native-cross-settle-dropped-1",
            strength: "strong",
          },
          ordinal: 1,
          status: "interrupted",
          promptDropped: true,
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:cross-settle-dropped:run-1"),
        type: "run.updated",
        threadId: dropped.parentThreadId,
        runId: dropped.coalescedRun.id,
        occurredAt: now,
        payload: {
          ...dropped.coalescedRun,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* orchestrator.recoverDelegatedTask(dropped.parentThreadId, {
        completedRunId: dropped.coalescedRun.id,
      });
      assert.deepStrictEqual(offered, [
        { parentRunId: dropped.parentRunIds[0]!, delayMs: 5_000 },
        { parentRunId: dropped.parentRunIds[1]!, delayMs: 5_000 },
      ]);

      // Two more prompt-dropped failures on parent2 alone must exhaust parent2's retry limit
      // (counting the first cross-parent attempt as attempt 1 -> 30_000ms then stop).
      for (const [attemptIndex, expectedDelayMs] of [30_000, undefined].entries()) {
        offered.length = 0;
        const parent2Run = (yield* projections.getThreadRecords(dropped.parentThreadId, [
          "runs",
        ])).runs.find((run) => run.id === dropped.parentRunIds[1]!)!;
        const retryDelivery = parent2Run.delegatedCompletion!.delivery!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`retry-p2-${attemptIndex}`),
          threadId: dropped.parentThreadId,
          messageId: retryDelivery.messageId,
          text: "",
          attachments: [],
          delegatedCompletion: {
            parentRunId: parent2Run.id,
            generation: retryDelivery.generation,
            taskIds: retryDelivery.taskIds,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const retryRun = (yield* projections.getThreadRecords(dropped.parentThreadId, [
          "runs",
        ])).runs.find((run) => run.userMessageId === retryDelivery.messageId)!;
        yield* projections.apply({
          id: EventId.make(`event:cross-settle-dropped:p2-turn-${attemptIndex}`),
          type: "provider-turn.updated",
          threadId: dropped.parentThreadId,
          runId: retryRun.id,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make(`provider-turn:cross-settle-dropped-p2-${attemptIndex}`),
            providerThreadId: retryRun.providerThreadId!,
            nodeId: retryRun.rootNodeId!,
            runAttemptId: retryRun.activeAttemptId!,
            nativeTurnRef: {
              driver: adapter.driver,
              nativeId: `native-cross-settle-dropped-p2-${attemptIndex}`,
              strength: "strong",
            },
            ordinal: 2 + attemptIndex,
            status: "interrupted",
            promptDropped: true,
            startedAt: now,
            completedAt: now,
          },
        });
        yield* projections.apply({
          id: EventId.make(`event:cross-settle-dropped:p2-run-${attemptIndex}`),
          type: "run.updated",
          threadId: dropped.parentThreadId,
          runId: retryRun.id,
          occurredAt: now,
          payload: {
            ...retryRun,
            status: "interrupted",
            startedAt: now,
            completedAt: now,
          },
        });
        yield* orchestrator.recoverDelegatedTask(dropped.parentThreadId, {
          completedRunId: retryRun.id,
        });
        if (expectedDelayMs !== undefined) {
          assert.deepStrictEqual(offered, [
            { parentRunId: dropped.parentRunIds[1]!, delayMs: expectedDelayMs },
          ]);
        } else {
          assert.strictEqual(offered.length, 0);
          const task2 = (yield* projections.getThreadRecords(dropped.parentThreadId, [
            "subagents",
          ])).subagents.find((task) => task.id === dropped.taskIds[1]!)!;
          assert.strictEqual(task2.completionDelivery?.state, "delivered");
        }
      }
    }).pipe(Effect.provide(customLayer));
  },
);

it.effect(
  "drops stale queued command wakes older than a newer human turn while keeping newer command wakes",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;

      // Case 1: 13 queued command wakes + newer human turn starting immediately after run completes.
      const directThreadId = ThreadId.make("thread:stale-cmd-direct");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-stale-cmd-direct"),
        threadId: directThreadId,
        projectId: ProjectId.make("project:stale-cmd-direct"),
        title: "Drop stale command wakes directly",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-stale-cmd-direct-1"),
        threadId: directThreadId,
        messageId: MessageId.make("message:stale-cmd-direct:1"),
        text: "Run long job",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const directRun1 = (yield* projections.getThreadRecords(directThreadId, ["runs"])).runs[0]!;
      const staleDirectMsgIds: Array<MessageId> = [];
      for (let index = 0; index < 13; index += 1) {
        const messageId = MessageId.make(`message:stale-cmd-direct:wake-${index}`);
        staleDirectMsgIds.push(messageId);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:stale-cmd-direct:wake-${index}`),
          threadId: directThreadId,
          messageId,
          text: `Watchdog command ${index} finished.`,
          notification: {
            source: { kind: "command" },
            outcome: "completed",
            summary: `stale-step-${index}: finished in 1.0s`,
            detail: `Watchdog command ${index} finished.`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }
      yield* projections.apply({
        id: EventId.make("event:stale-cmd-direct:run1-completed"),
        type: "run.updated",
        threadId: directThreadId,
        runId: directRun1.id,
        occurredAt: now,
        payload: { ...directRun1, status: "completed", completedAt: now },
      });

      const humanDirectMsgId = MessageId.make("message:stale-cmd-direct:human-next");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-stale-cmd-direct-human-next"),
        threadId: directThreadId,
        messageId: humanDirectMsgId,
        text: "no dont need to let it",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      const afterHumanStart = yield* projections.getThreadRecords(directThreadId, ["runs"]);
      const humanDirectRun = afterHumanStart.runs.find(
        (run) => run.userMessageId === humanDirectMsgId,
      )!;
      assert.equal(humanDirectRun.status, "starting");
      assert.isAbove(humanDirectRun.ordinal, 14);
      for (const staleMsgId of staleDirectMsgIds) {
        const staleRun = afterHumanStart.runs.find((run) => run.userMessageId === staleMsgId);
        assert.equal(staleRun?.status, "cancelled");
      }

      // Queue a brand-new command wake AFTER the human turn (ordinal > humanDirectRun.ordinal).
      const newerCmdMsgId = MessageId.make("message:stale-cmd-direct:wake-newer");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:stale-cmd-direct:wake-newer"),
        threadId: directThreadId,
        messageId: newerCmdMsgId,
        text: "Fresh command finished.",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "fresh-step: finished in 0.5s",
          detail: "Fresh command finished.",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* projections.apply({
        id: EventId.make("event:stale-cmd-direct:human-completed"),
        type: "run.updated",
        threadId: directThreadId,
        runId: humanDirectRun.id,
        occurredAt: now,
        payload: { ...humanDirectRun, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.resumeQueuedRuns;

      const afterDirectDrain = yield* projections.getThreadRecords(directThreadId, [
        "runs",
        "messages",
      ]);
      const newerCmdRun = afterDirectDrain.runs.find((run) => run.userMessageId === newerCmdMsgId)!;
      assert.isAbove(newerCmdRun.ordinal, humanDirectRun.ordinal);
      assert.equal(newerCmdRun.status, "starting");
      const newerCmdMsg = afterDirectDrain.messages.find((msg) => msg.id === newerCmdMsgId)!;
      assert.notInclude(newerCmdMsg.text, "stale-step-");

      // Case 2: Defense-in-depth in startNextQueuedRunOnce when 13 older wakes were held during
      // Stop, released when the human turn started, and remain queued after the human turn ends.
      const heldThreadId = ThreadId.make("thread:stale-cmd-held-release");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-stale-cmd-held-release"),
        threadId: heldThreadId,
        projectId: ProjectId.make("project:stale-cmd-held-release"),
        title: "Drop stale wakes after release",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-stale-cmd-held-1"),
        threadId: heldThreadId,
        messageId: MessageId.make("message:stale-cmd-held:1"),
        text: "Long turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const heldRun1 = (yield* projections.getThreadRecords(heldThreadId, ["runs"])).runs[0]!;
      const staleHeldMsgIds: Array<MessageId> = [];
      for (let index = 0; index < 13; index += 1) {
        const messageId = MessageId.make(`message:stale-cmd-held:wake-${index}`);
        staleHeldMsgIds.push(messageId);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:stale-cmd-held:wake-${index}`),
          threadId: heldThreadId,
          messageId,
          text: `Held watchdog command ${index} finished.`,
          notification: {
            source: { kind: "command" },
            outcome: "completed",
            summary: `held-stale-${index}: finished in 1.0s`,
            detail: `Held watchdog command ${index} finished.`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }
      // Stop holds the queue (queueHeld: true) while ending run 1.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-stale-cmd-held-1"),
        threadId: heldThreadId,
        runId: heldRun1.id,
        holdQueue: true,
      });
      // Human sends a new turn from web, releasing the hold and starting ordinal 15.
      const humanHeldMsgId = MessageId.make("message:stale-cmd-held:human-next");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-stale-cmd-held-human-next"),
        threadId: heldThreadId,
        messageId: humanHeldMsgId,
        text: "no dont need to let it",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const humanHeldRun = (yield* projections.getThreadRecords(heldThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === humanHeldMsgId,
      )!;
      assert.equal(humanHeldRun.status, "starting");
      yield* projections.apply({
        id: EventId.make("event:stale-cmd-held:human-completed"),
        type: "run.updated",
        threadId: heldThreadId,
        runId: humanHeldRun.id,
        occurredAt: now,
        payload: { ...humanHeldRun, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.resumeQueuedRuns;

      const afterHeldDrain = yield* projections.getThreadRecords(heldThreadId, ["runs"]);
      const staleHeldRuns = afterHeldDrain.runs.filter((run) =>
        staleHeldMsgIds.includes(run.userMessageId),
      );
      assert.equal(staleHeldRuns.length, 13);
      assert.deepEqual(
        staleHeldRuns.map((run) => run.status),
        Array.from({ length: 13 }, () => "cancelled"),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "preserves older delegatedCompletion, human, queueHeld, and buffered provider wakes when a human turn supersedes stale command wakes",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:stale-cmd-invariants");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-stale-cmd-invariants"),
        threadId,
        projectId: ProjectId.make("project:stale-cmd-invariants"),
        title: "Stale command invariants",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const parentMsgId = MessageId.make("message:invariants:parent");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-invariants-parent"),
        threadId,
        messageId: parentMsgId,
        text: "Delegate worker",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const parentRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-invariants-worker"),
        parentThreadId: threadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        title: "Worker",
        task: "Do work",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* projections.getThreadRecords(threadId, ["subagents"])).subagents[0]!;
      const updatedParentRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.id === parentRun.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:invariants:parent-completed"),
        type: "run.updated",
        threadId,
        runId: updatedParentRun.id,
        occurredAt: now,
        payload: { ...updatedParentRun, status: "completed", startedAt: now, completedAt: now },
      });

      const activeMsgId = MessageId.make("message:invariants:active");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-invariants-active"),
        threadId,
        messageId: activeMsgId,
        text: "Active work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.userMessageId === activeMsgId,
      )!;

      // Complete child task so delegatedCompletion delivery is reserved on parentRun.
      const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"]))
        .runs[0]!;
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:invariants-child"),
        events: [
          {
            id: EventId.make("event:invariants:child-completed"),
            type: "run.updated",
            threadId: task.childThreadId!,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const delivery = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.id === parentRun.id,
      )!.delegatedCompletion!.delivery!;

      // Queue: older stale command wake, older delegatedCompletion, older human message,
      // older held command wake, and older buffered provider command wake.
      const staleCmdMsgId = MessageId.make("message:invariants:stale-cmd");
      const heldCmdMsgId = MessageId.make("message:invariants:held-cmd");
      const bufferedCmdMsgId = MessageId.make("message:invariants:buffered-cmd");
      const olderHumanMsgId = MessageId.make("message:invariants:older-human");
      const newerHumanMsgId = MessageId.make("message:invariants:newer-human");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:invariants:stale-cmd"),
        threadId,
        messageId: staleCmdMsgId,
        text: "Stale server command wake",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "stale-cmd: finished",
          detail: "Stale server command wake",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* TestClock.adjust("10 millis");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:invariants:delegated"),
        threadId,
        messageId: delivery.messageId,
        text: "",
        attachments: [],
        delegatedCompletion: {
          parentRunId: parentRun.id,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* TestClock.adjust("10 millis");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:invariants:older-human"),
        threadId,
        messageId: olderHumanMsgId,
        text: "Older queued human prompt",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* TestClock.adjust("10 millis");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:invariants:held-cmd"),
        threadId,
        messageId: heldCmdMsgId,
        text: "Held server command wake",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "held-cmd: finished",
          detail: "Held server command wake",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* TestClock.adjust("10 millis");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:invariants:buffered-cmd"),
        threadId,
        messageId: bufferedCmdMsgId,
        text: "CLI buffered command output",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "CLI buffered command",
          detail: "CLI buffered command output",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "provider",
      });
      yield* TestClock.adjust("10 millis");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:invariants:newer-human"),
        threadId,
        messageId: newerHumanMsgId,
        text: "Newer human turn",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });

      const beforeStart = yield* projections.getThreadRecords(threadId, ["runs"]);
      const heldCmdRun = beforeStart.runs.find((run) => run.userMessageId === heldCmdMsgId)!;
      const newerHumanRun = beforeStart.runs.find((run) => run.userMessageId === newerHumanMsgId)!;
      const staleCmdRun = beforeStart.runs.find((run) => run.userMessageId === staleCmdMsgId)!;
      assert.isBelow(staleCmdRun.ordinal, newerHumanRun.ordinal);

      // Complete activeRun and mark newerHumanRun as completed while keeping heldCmdRun held.
      yield* projections.apply({
        id: EventId.make("event:invariants:active-completed"),
        type: "run.updated",
        threadId,
        runId: activeRun.id,
        occurredAt: now,
        payload: { ...activeRun, status: "completed", startedAt: now, completedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:invariants:held-cmd-hold"),
        type: "run.updated",
        threadId,
        runId: heldCmdRun.id,
        occurredAt: now,
        payload: { ...heldCmdRun, queueHeld: true },
      });
      yield* projections.apply({
        id: EventId.make("event:invariants:newer-human-completed"),
        type: "run.updated",
        threadId,
        runId: newerHumanRun.id,
        occurredAt: now,
        payload: {
          ...newerHumanRun,
          status: "completed",
          queuePosition: null,
          startedAt: now,
          completedAt: now,
        },
      });

      // Drain 1: staleCmdRun (earliest requestedAt) must be cancelled, and delegatedCompletion runs.
      yield* orchestrator.resumeQueuedRuns;
      const afterDrain1 = yield* projections.getThreadRecords(threadId, ["runs"]);
      const statusOf = (runs: ReadonlyArray<OrchestrationV2Run>, messageId: MessageId) =>
        runs.find((run) => run.userMessageId === messageId)?.status;
      assert.equal(statusOf(afterDrain1.runs, staleCmdMsgId), "cancelled");
      assert.equal(statusOf(afterDrain1.runs, delivery.messageId), "starting");
      assert.equal(statusOf(afterDrain1.runs, olderHumanMsgId), "queued");
      assert.equal(statusOf(afterDrain1.runs, bufferedCmdMsgId), "queued");
      const heldAfter1 = afterDrain1.runs.find((run) => run.userMessageId === heldCmdMsgId)!;
      assert.equal(heldAfter1.status, "queued");
      assert.equal(heldAfter1.queueHeld, true);

      // Drain 2: complete delegatedCompletion -> older queued human message starts.
      const delegatedRun = afterDrain1.runs.find(
        (run) => run.userMessageId === delivery.messageId,
      )!;
      yield* projections.apply({
        id: EventId.make("event:invariants:delegated-completed"),
        type: "run.updated",
        threadId,
        runId: delegatedRun.id,
        occurredAt: now,
        payload: { ...delegatedRun, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.resumeQueuedRuns;
      const afterDrain2 = yield* projections.getThreadRecords(threadId, ["runs"]);
      assert.equal(statusOf(afterDrain2.runs, olderHumanMsgId), "starting");
      assert.equal(statusOf(afterDrain2.runs, bufferedCmdMsgId), "queued");
      assert.equal(
        afterDrain2.runs.find((run) => run.userMessageId === heldCmdMsgId)?.queueHeld,
        true,
      );

      // Drain 3: complete olderHuman -> buffered provider command wake starts; held wake stays held.
      const olderHumanRun = afterDrain2.runs.find((run) => run.userMessageId === olderHumanMsgId)!;
      yield* projections.apply({
        id: EventId.make("event:invariants:older-human-completed"),
        type: "run.updated",
        threadId,
        runId: olderHumanRun.id,
        occurredAt: now,
        payload: { ...olderHumanRun, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.resumeQueuedRuns;
      const afterDrain3 = yield* projections.getThreadRecords(threadId, ["runs"]);
      assert.equal(statusOf(afterDrain3.runs, bufferedCmdMsgId), "starting");
      const heldAfter3 = afterDrain3.runs.find((run) => run.userMessageId === heldCmdMsgId)!;
      assert.equal(heldAfter3.status, "queued");
      assert.equal(heldAfter3.queueHeld, true);
    }).pipe(
      Effect.provide(
        makeTestLayerWith({
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: () => Effect.void,
              take: Effect.never,
            },
          ),
        }),
      ),
    ),
);

it.effect(
  "cancels older unheld queued command wakes when a human steers or restarts an active turn",
  () => {
    const customAdapter = {
      ...adapter,
      openSession: (input) =>
        Effect.succeed({
          providerSession: {
            id: input.providerSessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready" as const,
            cwd: input.runtimePolicy.cwd,
            model: input.modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
            lastError: null,
          },
          events: Stream.empty,
          ensureThread: () => Effect.die("unused"),
          resumeThread: () => Effect.die("unused"),
          startTurn: () => Effect.void,
          resumeTurn: () => Effect.void,
          compactThread: () => Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          unloadThread: () => Effect.void,
          respondRuntimeRequest: () => Effect.void,
          close: () => Effect.void,
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
    } satisfies ProviderAdapter.ProviderAdapter["Service"];
    const customLayer = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "stale-cmd-steer" },
        ProviderAdapterRegistry.layerFromAdapters([customAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("thread:stale-cmd-steer");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-stale-cmd-steer"),
        threadId,
        projectId: ProjectId.make("project:stale-cmd-steer"),
        title: "Stale command steer",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-stale-cmd-steer"),
        threadId,
        messageId: MessageId.make("message:stale-cmd-steer:active"),
        text: "Start active turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const initial = yield* projections.getThreadRecords(threadId, ["runs", "providerThreads"]);
      const activeRun = initial.runs[0]!;
      const providerThread = initial.providerThreads.find(
        (candidate) => candidate.id === activeRun.providerThreadId,
      )!;
      const liveSessionId = ProviderSessionId.make("session:stale-cmd-steer");
      yield* sessionManager.open({
        threadId,
        providerSessionId: liveSessionId,
        modelSelection,
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stale-cmd-steer:session"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: liveSessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: process.cwd(),
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stale-cmd-steer:pt"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...providerThread,
          providerSessionId: liveSessionId,
          status: "active",
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stale-cmd-steer:running"),
        type: "run.updated",
        threadId,
        runId: activeRun.id,
        occurredAt: now,
        payload: { ...activeRun, status: "running", startedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:stale-cmd-steer:turn"),
        type: "provider-turn.updated",
        threadId,
        runId: activeRun.id,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:stale-cmd-steer"),
          providerThreadId: providerThread.id,
          nodeId: activeRun.rootNodeId!,
          runAttemptId: activeRun.activeAttemptId!,
          nativeTurnRef: {
            driver: adapter.driver,
            nativeId: "native:stale-cmd-steer",
            strength: "strong",
          },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });

      const stale1 = MessageId.make("message:stale-cmd-steer:cmd-1");
      const stale2 = MessageId.make("message:stale-cmd-steer:cmd-2");
      const buffered = MessageId.make("message:stale-cmd-steer:buffered");
      const queuedHuman = MessageId.make("message:stale-cmd-steer:human");
      for (const item of [
        { messageId: stale1, creationSource: "server" as const, isCommand: true },
        { messageId: stale2, creationSource: "server" as const, isCommand: true },
        { messageId: buffered, creationSource: "provider" as const, isCommand: true },
        { messageId: queuedHuman, creationSource: "web" as const, isCommand: false },
      ]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:${item.messageId}`),
          threadId,
          messageId: item.messageId,
          text: `Payload ${item.messageId}`,
          ...(item.isCommand
            ? {
                notification: {
                  source: { kind: "command" as const },
                  outcome: "completed" as const,
                  summary: `Summary ${item.messageId}`,
                  detail: `Payload ${item.messageId}`,
                },
              }
            : {}),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: item.isCommand ? "agent" : "user",
          creationSource: item.creationSource,
        });
      }

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer-stale-cmd"),
        threadId,
        messageId: MessageId.make("message:stale-cmd-steer:steer"),
        text: "no dont need to let it",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
        createdBy: "user",
        creationSource: "web",
      });

      const afterSteer = yield* projections.getThreadRecords(threadId, ["runs"]);
      const statusOf = (runs: ReadonlyArray<OrchestrationV2Run>, messageId: MessageId) =>
        runs.find((run) => run.userMessageId === messageId)?.status;
      assert.equal(statusOf(afterSteer.runs, stale1), "cancelled");
      assert.equal(statusOf(afterSteer.runs, stale2), "cancelled");
      assert.equal(statusOf(afterSteer.runs, buffered), "queued");
      assert.equal(statusOf(afterSteer.runs, queuedHuman), "queued");

      const stale3 = MessageId.make("message:stale-cmd-steer:cmd-3");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:stale-cmd-steer:cmd-3"),
        threadId,
        messageId: stale3,
        text: "Another server command wake",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "Summary cmd-3",
          detail: "Another server command wake",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart-stale-cmd"),
        threadId,
        messageId: MessageId.make("message:stale-cmd-steer:restart"),
        text: "Restart with new direction",
        attachments: [],
        dispatchMode: { type: "restart_active", targetRunId: activeRun.id },
        createdBy: "user",
        creationSource: "web",
      });

      const afterRestart = yield* projections.getThreadRecords(threadId, ["runs"]);
      assert.equal(statusOf(afterRestart.runs, stale3), "cancelled");
      assert.equal(statusOf(afterRestart.runs, buffered), "queued");
      assert.equal(statusOf(afterRestart.runs, queuedHuman), "queued");
    }).pipe(Effect.provide(customLayer), Effect.scoped);
  },
);

it.effect(
  "preserves newer queued command wakes when startedAhead bumps an older queued human run's ordinal",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;

      // Case 1: Deterministic TestClock (identical timestamps) with an older wake (ordinal 2),
      // older queued human run (ordinal 3), newer non-human run (ordinal 4) that starts ahead,
      // and a fresh command wake (ordinal 5). Starting the older human run bumps its ordinal
      // to 6 (> 5): older wake 2 is dropped, while fresh wake 5 is preserved and runs afterward.
      const tieThreadId = ThreadId.make("thread:started-ahead-tie-clock");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-started-ahead-tie"),
        threadId: tieThreadId,
        projectId: ProjectId.make("project:started-ahead-tie"),
        title: "startedAhead tie clock",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-started-ahead-tie-1"),
        threadId: tieThreadId,
        messageId: MessageId.make("message:started-ahead-tie:1"),
        text: "Initial turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const tieRun1 = (yield* projections.getThreadRecords(tieThreadId, ["runs"])).runs[0]!;
      const olderWakeMsgId = MessageId.make("message:started-ahead-tie:older-wake");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:started-ahead-tie:older-wake"),
        threadId: tieThreadId,
        messageId: olderWakeMsgId,
        text: "Older command finished.",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "older-cmd: finished",
          detail: "Older command finished.",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      const olderHumanMsgId = MessageId.make("message:started-ahead-tie:older-human");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:started-ahead-tie:older-human"),
        threadId: tieThreadId,
        messageId: olderHumanMsgId,
        text: "Older queued human prompt",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      // Stop holds the queue so a newer non-human run (ordinal 4) can start ahead of ordinal 3.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-started-ahead-tie-1"),
        threadId: tieThreadId,
        runId: tieRun1.id,
        holdQueue: true,
      });
      const aheadMsgId = MessageId.make("message:started-ahead-tie:ahead-agent");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:started-ahead-tie:ahead-agent"),
        threadId: tieThreadId,
        messageId: aheadMsgId,
        text: "Agent follow-up running ahead",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      const freshWakeMsgId = MessageId.make("message:started-ahead-tie:fresh-wake");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:started-ahead-tie:fresh-wake"),
        threadId: tieThreadId,
        messageId: freshWakeMsgId,
        text: "Fresh command finished.",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "fresh-cmd: finished",
          detail: "Fresh command finished.",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      const beforeStartTie = yield* projections.getThreadRecords(tieThreadId, ["runs"]);
      const aheadRun = beforeStartTie.runs.find((run) => run.userMessageId === aheadMsgId)!;
      const olderHumanQueued = beforeStartTie.runs.find(
        (run) => run.userMessageId === olderHumanMsgId,
      )!;
      const freshWakeQueued = beforeStartTie.runs.find(
        (run) => run.userMessageId === freshWakeMsgId,
      )!;
      assert.equal(olderHumanQueued.ordinal, 3);
      assert.equal(aheadRun.ordinal, 4);
      assert.equal(freshWakeQueued.ordinal, 5);

      yield* projections.apply({
        id: EventId.make("event:started-ahead-tie:ahead-completed"),
        type: "run.updated",
        threadId: tieThreadId,
        runId: aheadRun.id,
        occurredAt: now,
        payload: { ...aheadRun, status: "completed", startedAt: now, completedAt: now },
      });
      // Starting the older human run bumps its transcript ordinal from 3 to 6 (> freshWake 5).
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make("start-queued-older-human-tie"),
        threadId: tieThreadId,
        runId: olderHumanQueued.id,
      });

      const afterHumanStarts = yield* projections.getThreadRecords(tieThreadId, ["runs"]);
      const olderWakeAfterStart = afterHumanStarts.runs.find(
        (run) => run.userMessageId === olderWakeMsgId,
      )!;
      const olderHumanStarted = afterHumanStarts.runs.find(
        (run) => run.userMessageId === olderHumanMsgId,
      )!;
      const freshWakeAfterStart = afterHumanStarts.runs.find(
        (run) => run.userMessageId === freshWakeMsgId,
      )!;
      assert.equal(olderHumanStarted.status, "starting");
      assert.equal(olderHumanStarted.ordinal, 6);
      assert.equal(olderWakeAfterStart.status, "cancelled");
      assert.equal(freshWakeAfterStart.status, "queued");

      // Completing the bumped human run and draining must NOT drop freshWake (ordinal 5 < 6).
      yield* projections.apply({
        id: EventId.make("event:started-ahead-tie:human-completed"),
        type: "run.updated",
        threadId: tieThreadId,
        runId: olderHumanStarted.id,
        occurredAt: now,
        payload: { ...olderHumanStarted, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.resumeQueuedRuns;

      const afterTieDrain = yield* projections.getThreadRecords(tieThreadId, ["runs"]);
      const freshWakeStarted = afterTieDrain.runs.find(
        (run) => run.userMessageId === freshWakeMsgId,
      )!;
      assert.equal(freshWakeStarted.status, "starting");
      assert.equal(freshWakeStarted.ordinal, 7);

      // Case 2: Exact ordinal 2 (human) -> 3 (newer run) -> 4 (fresh wake), bumping human 2 -> 5
      // on queue.resume with advancing timestamps.
      const advThreadId = ThreadId.make("thread:started-ahead-advancing");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-started-ahead-adv"),
        threadId: advThreadId,
        projectId: ProjectId.make("project:started-ahead-adv"),
        title: "startedAhead advancing clock",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-started-ahead-adv-1"),
        threadId: advThreadId,
        messageId: MessageId.make("message:started-ahead-adv:1"),
        text: "Initial turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const advRun1 = (yield* projections.getThreadRecords(advThreadId, ["runs"])).runs[0]!;
      yield* TestClock.adjust("10 millis");
      const advHumanMsgId = MessageId.make("message:started-ahead-adv:human-2");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:started-ahead-adv:human-2"),
        threadId: advThreadId,
        messageId: advHumanMsgId,
        text: "Queued human ordinal 2",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-started-ahead-adv-1"),
        threadId: advThreadId,
        runId: advRun1.id,
        holdQueue: true,
      });
      yield* TestClock.adjust("10 millis");
      const advRun3MsgId = MessageId.make("message:started-ahead-adv:run-3");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:started-ahead-adv:run-3"),
        threadId: advThreadId,
        messageId: advRun3MsgId,
        text: "Newer non-human run 3",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* TestClock.adjust("10 millis");
      const advWakeMsgId = MessageId.make("message:started-ahead-adv:wake-4");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:started-ahead-adv:wake-4"),
        threadId: advThreadId,
        messageId: advWakeMsgId,
        text: "Fresh command wake 4",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "wake-4: finished",
          detail: "Fresh command wake 4",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      const advRun3 = (yield* projections.getThreadRecords(advThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === advRun3MsgId,
      )!;
      assert.equal(advRun3.ordinal, 3);
      const completedAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:started-ahead-adv:run-3-completed"),
        type: "run.updated",
        threadId: advThreadId,
        runId: advRun3.id,
        occurredAt: completedAt,
        payload: { ...advRun3, status: "completed", startedAt: completedAt, completedAt },
      });

      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-started-ahead-adv"),
        threadId: advThreadId,
      });
      const afterAdvResume = yield* projections.getThreadRecords(advThreadId, ["runs"]);
      const advHumanStarted = afterAdvResume.runs.find(
        (run) => run.userMessageId === advHumanMsgId,
      )!;
      const advWakeAfterResume = afterAdvResume.runs.find(
        (run) => run.userMessageId === advWakeMsgId,
      )!;
      assert.equal(advHumanStarted.status, "starting");
      assert.equal(advHumanStarted.ordinal, 5);
      assert.equal(advWakeAfterResume.status, "queued");
      assert.equal(advWakeAfterResume.ordinal, 4);

      yield* projections.apply({
        id: EventId.make("event:started-ahead-adv:human-2-completed"),
        type: "run.updated",
        threadId: advThreadId,
        runId: advHumanStarted.id,
        occurredAt: completedAt,
        payload: { ...advHumanStarted, status: "completed", startedAt: completedAt, completedAt },
      });
      yield* orchestrator.resumeQueuedRuns;

      const afterAdvDrain = yield* projections.getThreadRecords(advThreadId, ["runs"]);
      const advWakeStarted = afterAdvDrain.runs.find((run) => run.userMessageId === advWakeMsgId)!;
      assert.equal(advWakeStarted.status, "starting");
      assert.equal(advWakeStarted.ordinal, 6);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "cancels held older command wakes immediately on release during start_immediately, restart_active, and promote-to-steer",
  () => {
    const noInterruptRestartCapabilities = {
      ...CodexProviderCapabilities,
      turns: {
        ...CodexProviderCapabilities.turns,
        supportsInterrupt: true,
        supportsQueuedMessages: true,
        supportsSteeringByInterruptRestart: false,
      },
    };
    const customAdapter = {
      ...adapter,
      getCapabilities: () => Effect.succeed(noInterruptRestartCapabilities),
      openSession: (input) =>
        Effect.succeed({
          providerSession: {
            id: input.providerSessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready" as const,
            cwd: input.runtimePolicy.cwd,
            model: input.modelSelection.model,
            capabilities: noInterruptRestartCapabilities,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
            lastError: null,
          },
          events: Stream.empty,
          ensureThread: () => Effect.die("unused"),
          resumeThread: () => Effect.die("unused"),
          startTurn: () => Effect.void,
          resumeTurn: () => Effect.void,
          compactThread: () => Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          unloadThread: () => Effect.void,
          respondRuntimeRequest: () => Effect.void,
          close: () => Effect.void,
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
    } satisfies ProviderAdapter.ProviderAdapter["Service"];
    const customLayer = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "held-stale-cmd-release" },
        ProviderAdapterRegistry.layerFromAdapters([customAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;

      // Case 1: Stop holds older command wakes + older human message + buffered wake.
      // Human sends start_immediately from web -> held command wakes are cancelled immediately
      // with a single cancelled run.updated event (never released-then-cancelled), while other
      // held runs are released as unheld queued runs.
      const startThreadId = ThreadId.make("thread:held-release-start-immediately");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-held-release-start"),
        threadId: startThreadId,
        projectId: ProjectId.make("project:held-release-start"),
        title: "Held release start_immediately",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-held-release-1"),
        threadId: startThreadId,
        messageId: MessageId.make("message:held-release-start:1"),
        text: "Initial turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const startRun1 = (yield* projections.getThreadRecords(startThreadId, ["runs"])).runs[0]!;
      const heldCmd1MsgId = MessageId.make("message:held-release-start:cmd-1");
      const heldCmd2MsgId = MessageId.make("message:held-release-start:cmd-2");
      const heldHumanMsgId = MessageId.make("message:held-release-start:human");
      const heldMonitorMsgId = MessageId.make("message:held-release-start:monitor");
      for (const item of [
        { messageId: heldCmd1MsgId, kind: "command" as const },
        { messageId: heldCmd2MsgId, kind: "command" as const },
        { messageId: heldHumanMsgId, kind: "human" as const },
        { messageId: heldMonitorMsgId, kind: "monitor" as const },
      ]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:${item.messageId}`),
          threadId: startThreadId,
          messageId: item.messageId,
          text: `Payload ${item.messageId}`,
          ...(item.kind === "human"
            ? {}
            : {
                notification: {
                  source: { kind: item.kind },
                  outcome: "completed" as const,
                  summary: `Summary ${item.messageId}`,
                  detail: `Payload ${item.messageId}`,
                },
              }),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: item.kind === "human" ? "user" : "agent",
          creationSource: item.kind === "human" ? "web" : "server",
        });
      }
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-held-release-start-1"),
        threadId: startThreadId,
        runId: startRun1.id,
        holdQueue: true,
      });

      const runByMsg = (runs: ReadonlyArray<OrchestrationV2Run>, messageId: MessageId) =>
        runs.find((run) => run.userMessageId === messageId)!;
      const beforeStartImmediate = yield* projections.getThreadRecords(startThreadId, ["runs"]);
      assert.equal(runByMsg(beforeStartImmediate.runs, heldCmd1MsgId).queueHeld, true);
      assert.equal(runByMsg(beforeStartImmediate.runs, heldCmd2MsgId).queueHeld, true);
      assert.equal(runByMsg(beforeStartImmediate.runs, heldHumanMsgId).queueHeld, true);
      assert.equal(runByMsg(beforeStartImmediate.runs, heldMonitorMsgId).queueHeld, true);

      const humanStartMsgId = MessageId.make("message:held-release-start:human-next");
      const startDispatch = yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-held-release-human-next"),
        threadId: startThreadId,
        messageId: humanStartMsgId,
        text: "Skip stale commands and do this instead",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      // Immediately during the human turn (before it finishes or resumes the queue):
      const afterStartImmediate = yield* projections.getThreadRecords(startThreadId, ["runs"]);
      const humanStartRun = runByMsg(afterStartImmediate.runs, humanStartMsgId);
      const heldCmd1Run = runByMsg(afterStartImmediate.runs, heldCmd1MsgId);
      const heldCmd2Run = runByMsg(afterStartImmediate.runs, heldCmd2MsgId);
      const heldHumanRun = runByMsg(afterStartImmediate.runs, heldHumanMsgId);
      const heldMonitorRun = runByMsg(afterStartImmediate.runs, heldMonitorMsgId);
      assert.equal(humanStartRun.status, "starting");
      assert.equal(heldCmd1Run.status, "cancelled");
      assert.equal(heldCmd1Run.queueHeld, false);
      assert.equal(heldCmd2Run.status, "cancelled");
      assert.equal(heldCmd2Run.queueHeld, false);
      assert.equal(heldHumanRun.status, "queued");
      assert.equal(heldHumanRun.queueHeld, false);
      assert.equal(heldMonitorRun.status, "queued");
      assert.equal(heldMonitorRun.queueHeld, false);
      for (const cancelledRunId of [heldCmd1Run.id, heldCmd2Run.id]) {
        const runUpdates = startDispatch.storedEvents.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.id === cancelledRunId,
        );
        assert.equal(runUpdates.length, 1);
        assert.equal(
          runUpdates[0]!.event.type === "run.updated" && runUpdates[0]!.event.payload.status,
          "cancelled",
        );
      }

      // Case 2: queuedRunStop (restart_active when !supportsSteeringByInterruptRestart) with a
      // held older command wake -> cancelled immediately (no release event), so it NEVER runs
      // ahead of or after the human's queued restart.
      const restartThreadId = ThreadId.make("thread:held-release-restart-active");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-held-release-restart"),
        threadId: restartThreadId,
        projectId: ProjectId.make("project:held-release-restart"),
        title: "Held release restart_active",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-held-release-restart-1"),
        threadId: restartThreadId,
        messageId: MessageId.make("message:held-release-restart:1"),
        text: "Active turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const restartInitial = yield* projections.getThreadRecords(restartThreadId, [
        "runs",
        "providerThreads",
      ]);
      const restartActiveRun = restartInitial.runs[0]!;
      const restartProviderThread = restartInitial.providerThreads.find(
        (candidate) => candidate.id === restartActiveRun.providerThreadId,
      )!;
      const liveSessionId = ProviderSessionId.make("session:held-release-restart");
      yield* sessionManager.open({
        threadId: restartThreadId,
        providerSessionId: liveSessionId,
        modelSelection,
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        },
      });
      yield* projections.apply({
        id: EventId.make("event:held-release-restart:session"),
        type: "provider-session.attached",
        threadId: restartThreadId,
        occurredAt: now,
        payload: {
          id: liveSessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: process.cwd(),
          model: modelSelection.model,
          capabilities: noInterruptRestartCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:held-release-restart:pt"),
        type: "provider-thread.updated",
        threadId: restartThreadId,
        occurredAt: now,
        payload: {
          ...restartProviderThread,
          providerSessionId: liveSessionId,
          status: "active",
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:held-release-restart:running"),
        type: "run.updated",
        threadId: restartThreadId,
        runId: restartActiveRun.id,
        occurredAt: now,
        payload: { ...restartActiveRun, status: "running", startedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:held-release-restart:turn"),
        type: "provider-turn.updated",
        threadId: restartThreadId,
        runId: restartActiveRun.id,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:held-release-restart"),
          providerThreadId: restartProviderThread.id,
          nodeId: restartActiveRun.rootNodeId!,
          runAttemptId: restartActiveRun.activeAttemptId!,
          nativeTurnRef: {
            driver: adapter.driver,
            nativeId: "native:held-release-restart",
            strength: "strong",
          },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });

      const heldRestartWakeMsgId = MessageId.make("message:held-release-restart:held-wake");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:held-release-restart:held-wake"),
        threadId: restartThreadId,
        messageId: heldRestartWakeMsgId,
        text: "Old held command wake",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "old-held-wake: finished",
          detail: "Old held command wake",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      const heldRestartWake = runByMsg(
        (yield* projections.getThreadRecords(restartThreadId, ["runs"])).runs,
        heldRestartWakeMsgId,
      );
      // Mark held (e.g., carried over from an earlier Stop/provider-failure hold).
      yield* projections.apply({
        id: EventId.make("event:held-release-restart:hold-wake"),
        type: "run.updated",
        threadId: restartThreadId,
        runId: heldRestartWake.id,
        occurredAt: now,
        payload: { ...heldRestartWake, queueHeld: true },
      });

      yield* TestClock.adjust("10 millis");
      const restartHumanMsgId = MessageId.make("message:held-release-restart:human-restart");
      const restartDispatch = yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:held-release-restart:human-restart"),
        threadId: restartThreadId,
        messageId: restartHumanMsgId,
        text: "Restart with new human prompt",
        attachments: [],
        dispatchMode: { type: "restart_active", targetRunId: restartActiveRun.id },
        createdBy: "user",
        creationSource: "web",
      });

      const afterRestartQueued = yield* projections.getThreadRecords(restartThreadId, ["runs"]);
      const heldWakeAfterRestart = runByMsg(afterRestartQueued.runs, heldRestartWakeMsgId);
      const restartHumanRun = runByMsg(afterRestartQueued.runs, restartHumanMsgId);
      assert.equal(heldWakeAfterRestart.status, "cancelled");
      assert.equal(heldWakeAfterRestart.queueHeld, false);
      assert.equal(restartHumanRun.status, "queued");
      assert.equal(restartHumanRun.queuePosition, 1);
      assert.notEqual(restartHumanRun.queueHeld, true);
      const heldWakeEvents = restartDispatch.storedEvents.filter(
        (stored) =>
          stored.event.type === "run.updated" && stored.event.payload.id === heldRestartWake.id,
      );
      assert.equal(heldWakeEvents.length, 1);
      assert.equal(
        heldWakeEvents[0]!.event.type === "run.updated" && heldWakeEvents[0]!.event.payload.status,
        "cancelled",
      );

      // Interrupt/complete the active run and drain: human restart runs FIRST, held wake never runs.
      const afterStopTime = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:held-release-restart:active-interrupted"),
        type: "run.updated",
        threadId: restartThreadId,
        runId: restartActiveRun.id,
        occurredAt: afterStopTime,
        payload: {
          ...restartActiveRun,
          status: "interrupted",
          startedAt: now,
          completedAt: afterStopTime,
        },
      });
      yield* orchestrator.resumeQueuedRuns;

      const afterRestartDrain1 = yield* projections.getThreadRecords(restartThreadId, ["runs"]);
      const restartHumanStarted = runByMsg(afterRestartDrain1.runs, restartHumanMsgId);
      assert.equal(restartHumanStarted.status, "starting");
      assert.equal(runByMsg(afterRestartDrain1.runs, heldRestartWakeMsgId).status, "cancelled");

      yield* projections.apply({
        id: EventId.make("event:held-release-restart:human-completed"),
        type: "run.updated",
        threadId: restartThreadId,
        runId: restartHumanStarted.id,
        occurredAt: afterStopTime,
        payload: {
          ...restartHumanStarted,
          status: "completed",
          startedAt: afterStopTime,
          completedAt: afterStopTime,
        },
      });
      yield* orchestrator.resumeQueuedRuns;
      const afterRestartDrain2 = yield* projections.getThreadRecords(restartThreadId, ["runs"]);
      assert.equal(runByMsg(afterRestartDrain2.runs, heldRestartWakeMsgId).status, "cancelled");

      // Case 3: queued-message.promote-to-steer via stopRunForQueuedCommand (skipping /compact)
      // cancels older unheld command wakes while preserving newer command wakes.
      const compactThreadId = ThreadId.make("thread:promote-skip-compact-stale-wake");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-promote-skip-compact"),
        threadId: compactThreadId,
        projectId: ProjectId.make("project:promote-skip-compact"),
        title: "Promote skip compact",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-promote-skip-compact"),
        threadId: compactThreadId,
        messageId: MessageId.make("message:promote-skip-compact:compact"),
        text: "/compact",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const compactRun = (yield* projections.getThreadRecords(compactThreadId, ["runs"])).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:promote-skip-compact:running"),
        type: "run.updated",
        threadId: compactThreadId,
        runId: compactRun.id,
        occurredAt: afterStopTime,
        payload: { ...compactRun, status: "running", startedAt: afterStopTime },
      });

      const oldCompactWakeMsgId = MessageId.make("message:promote-skip-compact:old-wake");
      const promotedHumanMsgId = MessageId.make("message:promote-skip-compact:human");
      const newCompactWakeMsgId = MessageId.make("message:promote-skip-compact:new-wake");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:promote-skip-compact:old-wake"),
        threadId: compactThreadId,
        messageId: oldCompactWakeMsgId,
        text: "Older command wake",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "old-compact-wake: finished",
          detail: "Older command wake",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* TestClock.adjust("10 millis");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:promote-skip-compact:human"),
        threadId: compactThreadId,
        messageId: promotedHumanMsgId,
        text: "Skip compaction and answer now",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* TestClock.adjust("10 millis");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:promote-skip-compact:new-wake"),
        threadId: compactThreadId,
        messageId: newCompactWakeMsgId,
        text: "Newer command wake",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "new-compact-wake: finished",
          detail: "Newer command wake",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      const promotedHumanQueued = runByMsg(
        (yield* projections.getThreadRecords(compactThreadId, ["runs"])).runs,
        promotedHumanMsgId,
      );

      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("cmd:promote-skip-compact:promote"),
        threadId: compactThreadId,
        queuedRunId: promotedHumanQueued.id,
        targetRunId: compactRun.id,
      });

      // The compaction had not reached its provider, so its end lets the message start by itself.
      const afterPromote = yield* Effect.yieldNow.pipe(
        Effect.andThen(projections.getThreadRecords(compactThreadId, ["runs"])),
        Effect.repeat({
          until: ({ runs }) => runByMsg(runs, promotedHumanMsgId).status !== "queued",
          times: 1_000,
        }),
      );
      assert.equal(runByMsg(afterPromote.runs, oldCompactWakeMsgId).status, "cancelled");
      assert.equal(runByMsg(afterPromote.runs, promotedHumanMsgId).status, "starting");
      assert.equal(runByMsg(afterPromote.runs, newCompactWakeMsgId).status, "queued");

      const compactEndedAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:promote-skip-compact:compact-interrupted"),
        type: "run.updated",
        threadId: compactThreadId,
        runId: compactRun.id,
        occurredAt: compactEndedAt,
        payload: {
          ...compactRun,
          status: "interrupted",
          startedAt: afterStopTime,
          completedAt: compactEndedAt,
        },
      });
      yield* orchestrator.resumeQueuedRuns;

      const afterCompactDrain1 = yield* projections.getThreadRecords(compactThreadId, ["runs"]);
      const promotedStarted = runByMsg(afterCompactDrain1.runs, promotedHumanMsgId);
      assert.equal(promotedStarted.status, "starting");
      assert.equal(runByMsg(afterCompactDrain1.runs, newCompactWakeMsgId).status, "queued");

      yield* projections.apply({
        id: EventId.make("event:promote-skip-compact:human-completed"),
        type: "run.updated",
        threadId: compactThreadId,
        runId: promotedStarted.id,
        occurredAt: compactEndedAt,
        payload: {
          ...promotedStarted,
          status: "completed",
          startedAt: compactEndedAt,
          completedAt: compactEndedAt,
        },
      });
      yield* orchestrator.resumeQueuedRuns;

      const afterCompactDrain2 = yield* projections.getThreadRecords(compactThreadId, ["runs"]);
      assert.equal(runByMsg(afterCompactDrain2.runs, newCompactWakeMsgId).status, "starting");
    }).pipe(Effect.provide(customLayer), Effect.scoped);
  },
);

it.effect(
  "starts a deferred queued command wake when an incoming human start_immediately send fails",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:resume-deferred-cmd-wake");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-resume-deferred-cmd-wake"),
        threadId,
        projectId: ProjectId.make("project:resume-deferred-cmd-wake"),
        title: "Resume deferred command wake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-active-resume-deferred"),
        threadId,
        messageId: MessageId.make("msg:active-resume-deferred"),
        text: "initial work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;

      const wakeMsgId = MessageId.make("msg:cmd-wake-resume-deferred");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue-cmd-wake-resume-deferred"),
        threadId,
        messageId: wakeMsgId,
        text: "Watchdog command finished",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "build finished",
          detail: "Watchdog command finished",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });

      yield* projections.apply({
        id: EventId.make("event:resume-deferred:active-done"),
        type: "run.updated",
        threadId,
        runId: activeRun.id,
        occurredAt: now,
        payload: { ...activeRun, status: "completed", completedAt: now },
      });

      const sendExit = yield* Effect.exit(
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("bad-human-send-resume-deferred"),
          threadId,
          messageId: MessageId.make("msg:bad-human-send-resume-deferred"),
          text: "human message with unavailable provider",
          attachments: [],
          modelSelection: {
            instanceId: ProviderInstanceId.make("nonexistent-provider"),
            model: "missing",
          },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        }),
      );
      assert.strictEqual(sendExit._tag, "Failure");

      const afterRuns = (yield* projections.getThreadRecords(threadId, ["runs"])).runs;
      const cmdWakeRun = afterRuns.find((run) => run.userMessageId === wakeMsgId)!;
      assert.strictEqual(cmdWakeRun.status, "starting");
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["cancels", "settles"] as const)(
  "keeps a parent run completed while its delivery %s",
  (step) => {
    const quiescence = Quiescence.makeController();
    const parentRead = Deferred.makeUnsafe<void>();
    const releaseRead = Deferred.makeUnsafe<void>();
    const threadId = ThreadId.make("thread:delivery-settlement-race");
    let deliveryRunId: RunId | undefined;
    const layer = makeTestLayer((store) => ({
      ...store,
      getThreadRecords: (id, fields, filter) =>
        store
          .getThreadRecords(id, fields, filter)
          .pipe(
            Effect.tap(() =>
              deliveryRunId !== undefined &&
              (step === "cancels" ? filter?.messageRunIds : filter?.runIds)?.includes(
                deliveryRunId,
              ) &&
              fields.some((field) => field === "subagents")
                ? Deferred.succeed(parentRead, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseRead)),
                  )
                : Effect.void,
            ),
          ),
    })).pipe(Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)));
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const completedAt = DateTime.add(now, { seconds: 5 });
      const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
      const user = { createdBy: "user", creationSource: "web" } as const;
      const message = { type: "message.dispatch", threadId, attachments: [] } as const;
      const runFor = (messageId: MessageId) =>
        projections
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === messageId)!));

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:delivery-settlement-race"),
        threadId,
        projectId: ProjectId.make("project:delivery-settlement-race"),
        title: "Parent",
        modelSelection,
        branch: null,
        worktreePath: null,
        ...modes,
        ...user,
      });
      const parentMessageId = MessageId.make("message:delivery-settlement-race:parent");
      yield* orchestrator.dispatch({
        ...message,
        ...user,
        commandId: CommandId.make("send:delivery-settlement-race:parent"),
        messageId: parentMessageId,
        text: "Delegate this",
        dispatchMode: { type: "start_immediately" },
      });
      const parent = yield* runFor(parentMessageId);
      // The second task keeps the cohort open after the first one's wake is cancelled.
      for (const name of ["finished", "running"]) {
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`delegate:delivery-settlement-race:${name}`),
          parentThreadId: threadId,
          parentRunId: parent.id,
          parentNodeId: parent.rootNodeId!,
          task: name,
          modelSelection,
          createdBy: "agent",
          creationSource: "mcp",
          ...modes,
        });
      }
      const { subagents } = yield* projections.getThreadRecords(threadId, ["subagents"]);
      const task = subagents.find((candidate) => candidate.prompt === "finished")!;
      const deliveryMessageId = MessageId.make("message:delivery-settlement-race:delivery");
      const cohort = {
        disposition: "open",
        nextGeneration: 2,
        delivery: { generation: 1, messageId: deliveryMessageId, taskIds: [task.id] },
      } as const;
      const { delegatedCompletion: _, ...parentLifecycle } = parent;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:delivery-settlement-race:running"),
            type: "run.updated",
            threadId,
            runId: parent.id,
            occurredAt: now,
            payload: {
              ...parentLifecycle,
              status: "running",
              startedAt: now,
              delegatedCompletion: cohort,
            },
          },
          {
            id: EventId.make("event:delivery-settlement-race:task"),
            type: "subagent.updated",
            threadId,
            runId: parent.id,
            nodeId: task.id,
            driver: task.driver,
            occurredAt: now,
            payload: {
              ...task,
              status: "completed",
              result: "Done",
              completedAt: now,
              completionDelivery: { state: "claimed", observedByRunId: null },
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        ...message,
        commandId: CommandId.make("send:delivery-settlement-race:delivery"),
        messageId: deliveryMessageId,
        text: "Task finished",
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { parentRunId: parent.id, generation: 1, taskIds: [task.id] },
      });
      deliveryRunId = (yield* runFor(deliveryMessageId)).id;
      const cancel = yield* orchestrator
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cancel:delivery-settlement-race"),
          threadId,
          runId: deliveryRunId,
        })
        .pipe(Effect.forkChild);

      yield* Deferred.await(parentRead);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:delivery-settlement-race:completed"),
            type: "run.updated",
            threadId,
            runId: parent.id,
            occurredAt: completedAt,
            payload: { ...parentLifecycle, status: "completed", startedAt: now, completedAt },
          },
        ],
      });
      yield* Deferred.succeed(releaseRead, undefined);
      yield* Fiber.join(cancel);
      yield* quiescence.awaitIdle;

      const settled = yield* runFor(parentMessageId);
      assert.equal(settled.status, "completed");
      assert.deepEqual(settled.completedAt, completedAt);
      assert.deepEqual(settled.delegatedCompletion, { ...cohort, delivery: null });

      const nextMessageId = MessageId.make("message:delivery-settlement-race:next");
      yield* orchestrator.dispatch({
        ...message,
        ...user,
        commandId: CommandId.make("send:delivery-settlement-race:next"),
        messageId: nextMessageId,
        text: "Next message",
        dispatchMode: { type: "queue_after_active" },
      });
      assert.notEqual((yield* runFor(nextMessageId)).status, "queued");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("keeps a used side chat without reading its history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:close-used-side-chat");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-used-side-chat"),
      threadId,
      projectId: ProjectId.make("project:close-used-side-chat"),
      title: "Side chat",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // Decoding this row fails, so the used check must not read it.
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('undecodable-message', ${threadId}, 'user', 0, '2026-01-01', '2026-01-01',
        '{"obsolete":true}')`;
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("close-used-side-chat"),
      threadId,
      onlyIfUnused: true,
    });
    assert.isNull((yield* projections.getThread(threadId)).deletedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a wake reads a delegated child's history only to join an open follow-up", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:wake-parent");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-wake-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:wake"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-wake-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:wake-parent"),
      text: "Delegate the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-wake"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Do the work",
      completionWake: "always",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const tasks = projections
      .getThreadRecords(parentThreadId, ["subagents"])
      .pipe(Effect.map(({ subagents }) => subagents));
    const original = (yield* tasks)[0]!;
    const childThreadId = original.childThreadId!;
    const closeTask = (task: typeof original) =>
      eventSink.write({
        events: [
          {
            id: EventId.make(`event:wake:close:${task.id}`),
            type: "subagent.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: { ...task, status: "completed", result: "Done", completedAt: now },
          },
        ],
      });
    // The run listener skips reconcile commands, so the run's task stays open.
    const complete = (run: OrchestrationV2Run) =>
      eventSink.write({
        commandId: CommandId.make(`command:runtime-reconcile:${run.id}`),
        events: [
          {
            id: EventId.make(`event:wake:complete:${run.id}`),
            type: "run.updated",
            threadId: childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
    const send = Effect.fnUntraced(function* (name: string, sender: "user" | "wake") {
      const { storedEvents } = yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send-${name}`),
        threadId: childThreadId,
        messageId: MessageId.make(`message:${name}`),
        text: name,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...(sender === "user"
          ? { createdBy: "user", creationSource: "web" }
          : {
              createdBy: "agent",
              creationSource: "server",
              notification: {
                source: { kind: "command" },
                outcome: "completed",
                summary: "Command finished",
              },
            }),
      });
      return storedEvents
        .flatMap(({ event }) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.threadId === childThreadId
            ? [event.payload]
            : [],
        )
        .at(-1)!;
    });
    const child = yield* projections.getThreadRecords(childThreadId, ["runs", "providerThreads"]);
    yield* complete(child.runs[0]!);
    // An old finished run; reading it fails, so a wake with nothing to join never does.
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('obsolete-run', ${childThreadId}, 0, 'codex', 'completed',
        '1969-01-01T00:00:00.000Z', '1969-01-01T00:00:00.000Z', '{"obsolete":true}')`;

    const duringOriginal = yield* send("during-original", "wake");
    assert.isUndefined(duringOriginal.delegatedTaskId);
    assert.lengthOf(yield* tasks, 1);

    yield* complete(duringOriginal);
    yield* closeTask(original);
    const first = yield* send("after-original", "wake");
    assert.isDefined(first.delegatedTaskId);
    assert.notEqual(first.delegatedTaskId, original.id);

    yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'obsolete-run'`;
    const second = yield* send("user-follow-up", "user");
    yield* closeTask((yield* tasks).find((task) => task.id === second.delegatedTaskId)!);
    // The latest follow-up is closed, so the older open one is not joined.
    const third = yield* send("after-closed-follow-up", "wake");
    assert.lengthOf(yield* tasks, 4);
    assert.notInclude([first.delegatedTaskId, second.delegatedTaskId], third.delegatedTaskId);
    assert.equal((yield* send("joins-latest", "wake")).delegatedTaskId, third.delegatedTaskId);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:wake:held-work"),
          type: "provider-thread.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...child.providerThreads[0]!,
            pendingBackgroundTasks: [
              { taskId: "command", kind: "command", awaited: true, runId: first.id },
            ],
          },
        },
      ],
    });
    assert.equal((yield* send("joins-owner", "wake")).delegatedTaskId, first.delegatedTaskId);
    assert.lengthOf(yield* tasks, 4);
  }).pipe(Effect.provide(layerTest)),
);
