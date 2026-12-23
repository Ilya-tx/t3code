import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AccountHandleId } from "@t3tools/contracts/phase2/failover";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "../../orchestration-v2/UsageLimitRecoveryWorker.ts";
import { descriptorOf } from "../../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as TaskScheduler from "../../scheduling/Scheduler.ts";
import * as Phase2Layers from "../Phase2Layers.ts";
import {
  layerProviderInstances,
  makeProviderInstanceFixture,
  type ProviderInstanceFixture,
} from "./accountFixtures.testkit.ts";
import * as LimitFailover from "./limitFailover.ts";
import * as FailoverService from "./service.ts";

const DRIVER = ProviderDriverKind.make("claudeAgent");
const MODEL = "claude-test";
const A = ProviderInstanceId.make("claude-a");
const B = ProviderInstanceId.make("claude-b");
const THREAD = ThreadId.make("thread-rotation");
const START = "2026-12-16T12:00:00.000Z";

type Account = Omit<ProviderInstanceFixture, "adapter" | "driver" | "models">;

const makeHarness = Effect.fnUntraced(function* (options: {
  readonly name: string;
  readonly accounts?: ReadonlyArray<Account>;
  readonly autoResume?: boolean;
  readonly dbPath?: string;
  readonly recoverOnStartup?: boolean;
}) {
  const cwd = yield* checkpointWorkspace(options.name);
  const accounts = options.accounts ?? [{ instanceId: A }, { instanceId: B }];
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn & { account: ProviderInstanceId }> = [];
  const adapters = accounts.map(({ instanceId }) => {
    const base = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver: DRIVER,
      model: MODEL,
      cwd,
      capabilities: ClaudeProviderCapabilities,
      turns: {
        push: (turn: McpToolkitSupport.ScriptedStartedTurn) =>
          turns.push({ ...turn, account: instanceId }),
      } as unknown as Array<McpToolkitSupport.ScriptedStartedTurn>,
    });
    return {
      ...base,
      openSession: (input) =>
        base.openSession(input).pipe(
          Effect.map((runtime) => ({
            ...runtime,
            ensureThread: (thread) =>
              runtime.ensureThread(thread).pipe(
                Effect.map((providerThread) => ({
                  ...providerThread,
                  id: ProviderThreadId.make(`provider-thread:${instanceId}:${thread.threadId}`),
                  nativeThreadRef: {
                    driver: DRIVER,
                    nativeId: `native:${instanceId}:${thread.threadId}`,
                    strength: "strong" as const,
                  },
                })),
              ),
          })),
        ),
    } satisfies ProviderAdapter.ProviderAdapter["Service"];
  });
  const sweeps = new Map<string, Effect.Effect<void>>();
  const database = (
    options.dbPath === undefined
      ? SqlitePersistence.layerMemory
      : SqlitePersistence.layerFromPath(options.dbPath)
  ).pipe(Layer.provide(NodeServices.layer));
  const instances = layerProviderInstances(
    accounts.map((account, index) =>
      makeProviderInstanceFixture({
        ...account,
        driver: DRIVER,
        models: [MODEL],
        adapter: adapters[index]!,
      }),
    ),
  );
  const settings = {
    autoResumeLimitedThreads: options.autoResume ?? true,
    snoozeLimitedThreads: true,
    providerInstances: Object.fromEntries(
      accounts.map(({ instanceId, enabled }) => [
        instanceId,
        { driver: DRIVER, enabled: enabled ?? true },
      ]),
    ),
  };
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: options.name,
    name: options.name,
    databaseLayer: database,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(adapters),
    settings,
    environmentDescriptor: descriptorOf(EnvironmentId.make(`env:${options.name}`), options.name),
    ...(options.recoverOnStartup === true ? { recoverOnStartup: true } : {}),
  }).pipe(
    Layer.provideMerge(
      Phase2Layers.layerPreOrchestration.pipe(
        Layer.provideMerge(database),
        Layer.provideMerge(instances),
      ),
    ),
  );
  const layer = Layer.merge(
    UsageLimitRecoveryWorker.layer,
    LimitFailover.layer.pipe(Layer.provide(instances)),
  ).pipe(
    Layer.provide(
      Layer.succeed(TaskScheduler.Scheduler, {
        register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
          Effect.gen(function* () {
            const context = yield* Effect.context<R>();
            sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
          }),
      }),
    ),
    Layer.provideMerge(base),
  );
  return { layer, turns, sweeps, cwd };
});

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const awaitEvent = Effect.fnUntraced(function* (type: string, status: string, runId?: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.streamDomainEvents.pipe(
    Stream.filter((event) => {
      const payload = event.payload as { readonly id?: string; readonly status?: string };
      return (
        event.type === type &&
        payload.status === status &&
        (runId === undefined || payload.id === runId)
      );
    }),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped({ startImmediately: true }),
  );
});

/** One scheduler tick: upstream's recovery job, then ours, then the work they queued. */
const tick = Effect.fnUntraced(function* (harness: Harness, duration = "5 seconds") {
  yield* TestClock.adjust(duration as "5 seconds");
  yield* Effect.forEach([...harness.sweeps.values()], (sweep) => sweep, { discard: true });
  yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
});

const startThread = Effect.fnUntraced(function* (harness: Harness) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId: THREAD,
    projectId: ProjectId.make("project:rotation"),
    title: "Rotation",
    modelSelection: { instanceId: A, model: MODEL },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: harness.cwd,
    createdBy: "user",
    creationSource: "web",
  });
  yield* send("first");
});

const send = Effect.fnUntraced(function* (id: string, account?: ProviderInstanceId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const running = yield* awaitEvent("provider-turn.updated", "running");
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${id}`),
    threadId: THREAD,
    messageId: MessageId.make(`message:${id}`),
    ...(account === undefined ? {} : { modelSelection: { instanceId: account, model: MODEL } }),
    text: id,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  yield* Fiber.join(running);
});

/** Ends the latest started turn with a usage limit that resets `minutes` from now. */
const hitLimit = Effect.fnUntraced(function* (harness: Harness, minutes: number) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const turn = harness.turns.at(-1)!;
  const now = yield* DateTime.now;
  const resetAt = DateTime.formatIso(DateTime.add(now, { minutes }));
  const { providerTurns } = yield* orchestrator.getThreadProjection(THREAD);
  const providerTurn = providerTurns.find(
    (candidate) =>
      candidate.providerThreadId === turn.turn.providerThread.id && candidate.status === "running",
  )!;
  const failed = yield* awaitEvent("run.updated", "failed", turn.turn.runId);
  yield* Effect.forEach(
    [
      {
        type: "provider_turn.updated",
        driver: DRIVER,
        providerTurn: { ...providerTurn, status: "failed", completedAt: now },
      },
      {
        type: "turn.terminal",
        driver: DRIVER,
        providerThreadId: providerTurn.providerThreadId,
        providerTurnId: providerTurn.id,
        runOrdinal: turn.turn.runOrdinal,
        failureItemOrdinal: 1,
        status: "failed",
        failure: {
          class: "usage_limit",
          message: "Usage limit reached.",
          code: null,
          retryable: null,
          resetAt,
        },
        threadDisposition: "reusable",
      },
    ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    (event) => Queue.offer(turn.events, event),
    { discard: true },
  );
  yield* Fiber.join(failed);
  yield* worker.drain();
  return resetAt;
});

const setPin = Effect.fnUntraced(function* (pinned: boolean) {
  const failover = yield* FailoverService.AccountFailoverService;
  return yield* failover.setPin({
    threadId: THREAD,
    providerDriver: DRIVER,
    pinned,
    expectedHandleId: AccountHandleId.make(yield* currentAccount),
  });
});

const startedOn = (harness: Harness) => harness.turns.map((turn) => turn.account);

const currentAccount = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return (yield* orchestrator.getThreadProjection(THREAD)).thread.providerInstanceId;
});

const run = <A, E>(
  options: Parameters<typeof makeHarness>[0],
  body: (harness: Harness) => Effect.Effect<A, E, Layer.Success<Harness["layer"]> | Scope.Scope>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(START));
    const harness = yield* makeHarness(options);
    return yield* body(harness).pipe(Effect.scoped, Effect.provide(harness.layer));
  });

describe("account rotation on a usage limit", () => {
  it.effect("continues once on another account without the thread ever being pinned", () =>
    run({ name: "rotation-unpinned" }, (harness) =>
      Effect.gen(function* () {
        yield* startThread(harness);
        yield* hitLimit(harness, 60);
        yield* tick(harness);
        yield* tick(harness);
        assert.deepStrictEqual(startedOn(harness), [A, B]);
        assert.strictEqual(yield* currentAccount, B);
        // The first account's reset must not send the continuation a second time.
        yield* tick(harness, "61 minutes");
        yield* tick(harness);
        assert.deepStrictEqual(startedOn(harness), [A, B]);
      }),
    ),
  );

  it.effect("keeps a pinned thread on its account until it is released", () =>
    run({ name: "rotation-pinned" }, (harness) =>
      Effect.gen(function* () {
        yield* startThread(harness);
        yield* setPin(true);
        yield* hitLimit(harness, 60);
        yield* tick(harness);
        yield* tick(harness);
        assert.deepStrictEqual(startedOn(harness), [A]);
        yield* setPin(false);
        yield* tick(harness);
        assert.deepStrictEqual(startedOn(harness), [A, B]);
      }),
    ),
  );

  it.effect("moves the pin along when a person sends the limited thread to another account", () =>
    run({ name: "rotation-pin-moved" }, (harness) =>
      Effect.gen(function* () {
        const failover = yield* FailoverService.AccountFailoverService;
        yield* startThread(harness);
        yield* setPin(true);
        yield* hitLimit(harness, 60);
        yield* send("second", B);
        const status = yield* failover.getStatus({ threadId: THREAD, providerDriver: DRIVER });
        assert.isTrue(status.pinned);
        assert.strictEqual(status.activeHandleId, AccountHandleId.make(B));
        const stale = yield* failover
          .setPin({
            threadId: THREAD,
            providerDriver: DRIVER,
            pinned: false,
            expectedHandleId: AccountHandleId.make(A),
          })
          .pipe(Effect.flip);
        assert.strictEqual(stale._tag, "AccountPinRefusedError");
        yield* hitLimit(harness, 120);
        yield* tick(harness);
        yield* tick(harness);
        assert.deepStrictEqual(startedOn(harness), [A, B]);
      }),
    ),
  );

  it.effect("with every account limited, resumes on whichever resets first", () =>
    run({ name: "rotation-earliest" }, (harness) =>
      Effect.gen(function* () {
        yield* startThread(harness);
        yield* hitLimit(harness, 30);
        yield* tick(harness);
        yield* tick(harness);
        yield* hitLimit(harness, 120);
        yield* tick(harness);
        yield* tick(harness);
        assert.deepStrictEqual(startedOn(harness), [A, B]);
        yield* tick(harness, "31 minutes");
        yield* tick(harness);
        assert.deepStrictEqual(startedOn(harness), [A, B, A]);
      }),
    ),
  );

  it.effect("leaves a thread with a single usable account to upstream's reset", () =>
    run(
      {
        name: "rotation-single",
        accounts: [{ instanceId: A }, { instanceId: B, authStatus: "unauthenticated" }],
      },
      (harness) =>
        Effect.gen(function* () {
          yield* startThread(harness);
          yield* hitLimit(harness, 60);
          yield* tick(harness);
          yield* tick(harness);
          assert.deepStrictEqual(startedOn(harness), [A]);
          const sql = yield* SqlClient.SqlClient;
          assert.lengthOf(yield* sql`SELECT * FROM phase2_account_epochs`, 0);
          yield* tick(harness, "61 minutes");
          assert.deepStrictEqual(startedOn(harness), [A, A]);
        }),
    ),
  );

  it.effect.each([
    {
      stopped: "while the old account was drained",
      // The row is revoked and nothing else committed.
      stop: Effect.fnUntraced(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO phase2_account_epochs
            (thread_id, provider_driver, active_handle_id, account_epoch, human_floor_epoch, active_run_id, updated_at)
          VALUES (${THREAD}, ${DRIVER}, NULL, 0, 0, NULL, ${START})
        `;
      }),
    },
    {
      stopped: "before the new account read the continuation",
      stop: (before: Harness) => before.sweeps.get("usage-limit-failover")!,
    },
  ])("finishes a rotation the server stopped $stopped", ({ stop }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(START));
      const dbPath = `${yield* checkpointWorkspace("rotation-restart-db")}/state.sqlite`;
      const before = yield* makeHarness({ name: "rotation-restart-1", dbPath });
      yield* Effect.gen(function* () {
        yield* startThread(before);
        yield* hitLimit(before, 60);
        yield* before.sweeps.get("usage-limit-recovery")!;
        yield* stop(before);
        assert.deepStrictEqual(startedOn(before), [A]);
      }).pipe(Effect.scoped, Effect.provide(before.layer));

      const after = yield* makeHarness({
        name: "rotation-restart-2",
        dbPath,
        recoverOnStartup: true,
      });
      yield* Effect.gen(function* () {
        const running = yield* awaitEvent("provider-turn.updated", "running");
        yield* tick(after);
        yield* tick(after);
        yield* Fiber.join(running);
        assert.deepStrictEqual(startedOn(after), [B]);
        assert.strictEqual(yield* currentAccount, B);
      }).pipe(Effect.scoped, Effect.provide(after.layer));
    }),
  );

  it.effect("keeps a thread pinned after restart repair from an interrupted first rotation", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(START));
      const dbPath = `${yield* checkpointWorkspace("rotation-pin-after-repair-db")}/state.sqlite`;
      const before = yield* makeHarness({ name: "rotation-pin-after-repair-1", dbPath });
      yield* Effect.gen(function* () {
        yield* startThread(before);
        yield* hitLimit(before, 60);
        yield* before.sweeps.get("usage-limit-recovery")!;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO phase2_account_epochs
            (thread_id, provider_driver, active_handle_id, account_epoch, human_floor_epoch, active_run_id, updated_at)
          VALUES (${THREAD}, ${DRIVER}, NULL, 0, 0, NULL, ${START})
        `;
      }).pipe(Effect.scoped, Effect.provide(before.layer));

      const after = yield* makeHarness({
        name: "rotation-pin-after-repair-2",
        dbPath,
        recoverOnStartup: true,
      });
      yield* Effect.gen(function* () {
        const status = yield* setPin(true);
        assert.isTrue(status.pinned);
        assert.isAtLeast(status.accountEpoch, 1);
        yield* tick(after);
        yield* tick(after);
        assert.deepStrictEqual(startedOn(after), []);
        assert.strictEqual(yield* currentAccount, A);
      }).pipe(Effect.scoped, Effect.provide(after.layer));
    }),
  );

  it.effect(
    "restores provider driver in status after restart repair from an interrupted cross-driver switch",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(START));
        const dbPath = `${yield* checkpointWorkspace("rotation-driver-repair-db")}/state.sqlite`;
        const before = yield* makeHarness({ name: "rotation-driver-repair-1", dbPath });
        yield* Effect.gen(function* () {
          yield* startThread(before);
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO phase2_account_epochs
              (thread_id, provider_driver, active_handle_id, account_epoch, human_floor_epoch, active_run_id, updated_at)
            VALUES (${THREAD}, ${ProviderDriverKind.make("codex")}, NULL, 1, 1, NULL, ${START})
          `;
        }).pipe(Effect.scoped, Effect.provide(before.layer));

        const after = yield* makeHarness({ name: "rotation-driver-repair-2", dbPath });
        yield* Effect.gen(function* () {
          const failover = yield* FailoverService.AccountFailoverService;
          const status = yield* failover.getStatus({ threadId: THREAD, providerDriver: DRIVER });
          assert.isTrue(status.pinned);
          assert.strictEqual(status.activeHandleId, AccountHandleId.make(A));
        }).pipe(Effect.scoped, Effect.provide(after.layer));
      }),
  );

  it.effect("keeps a longer active cooldown when another thread reports an earlier reset", () =>
    run({ name: "rotation-longer-cooldown" }, (harness) =>
      Effect.gen(function* () {
        const failover = yield* FailoverService.AccountFailoverService;
        yield* startThread(harness);
        const laterReset = yield* hitLimit(harness, 60);
        yield* tick(harness);
        yield* tick(harness);
        assert.strictEqual(yield* currentAccount, B);

        const earlierReset = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 20 }));
        yield* failover.recordCooldown({
          handleId: AccountHandleId.make(A),
          providerDriver: DRIVER,
          resetsAt: earlierReset,
        });
        const cooldowns = yield* failover.activeCooldowns(DRIVER);
        assert.strictEqual(
          cooldowns.find((c) => c.handleId === AccountHandleId.make(A))?.resetsAt,
          laterReset,
        );

        yield* hitLimit(harness, 120);
        yield* tick(harness);
        yield* tick(harness, "21 minutes");
        yield* tick(harness);
        assert.strictEqual(yield* currentAccount, B);

        // Once the stored cooldown is over, a new cooldown replaces it.
        yield* TestClock.adjust("45 minutes");
        const nextReset = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 15 }));
        yield* failover.recordCooldown({
          handleId: AccountHandleId.make(A),
          providerDriver: DRIVER,
          resetsAt: nextReset,
        });
        const refreshed = yield* failover.activeCooldowns(DRIVER);
        assert.strictEqual(
          refreshed.find((c) => c.handleId === AccountHandleId.make(A))?.resetsAt,
          nextReset,
        );
      }),
    ),
  );
});
