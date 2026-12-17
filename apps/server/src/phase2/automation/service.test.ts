import { describe, expect, it } from "@effect/vitest";
import {
  AutomationEventId,
  type IngestAutomationEventInput,
  PHASE2_JOB_MEMORY_MAX_BYTES,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../../testkit/ScheduledTaskHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as MissedRunWorker from "./MissedRunWorker.ts";
import * as AutomationService from "./service.ts";
import { AutomationTestHooks } from "./testHooks.ts";

const BASE_TIME = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");

const seedTask = Effect.fn("AutomationServiceRegression.seedTask")(function* (input: {
  readonly taskId: ScheduledTaskId;
  readonly enabled: boolean;
  readonly nextRunAt?: string | null;
  readonly scheduleJson?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO scheduled_tasks ${sql.insert({
      task_id: input.taskId,
      title: `Task ${input.taskId}`,
      prompt: "Run supervised automation",
      enabled: input.enabled ? 1 : 0,
      schedule_json: input.scheduleJson ?? '{"type":"interval","everyMs":60000}',
      project_id: "project:phase2-automation-regression",
      thread_id: null,
      workspace_strategy_json: '{"type":"root"}',
      model_selection_json: '{"instanceId":"replay","model":"replay"}',
      runtime_mode: "auto",
      interaction_mode: "default",
      created_by: "user",
      creation_source: "web",
      created_at: nowIso,
      updated_at: nowIso,
      next_run_at: input.nextRunAt ?? null,
      last_run_at: null,
      last_run_status: "never",
      last_run_error: null,
      run_count: 0,
    })}
  `;
});

describe("AutomationTriggerService regression suite", () => {
  it.effect(
    "dispatches ScheduledTaskService.runNow without test hooks and broadcasts disableAutomation via subscribeList",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const taskId = ScheduledTaskId.make("task:prod-dispatch");
        yield* seedTask({
          taskId,
          enabled: true,
          nextRunAt: "2026-06-01T12:01:00.000Z",
        });

        const launchedTitles: Array<string> = [];
        const scheduledLayer = makeScheduledTaskServiceLayer({
          sql,
          scheduler: { register: () => Effect.void },
          decorateLaunch: (real) => ({
            ...real,
            launch: (input) =>
              Effect.sync(() => {
                launchedTitles.push(input.title);
                return makeStubLaunchResult(ThreadId.make("thread:prod-dispatch"), input);
              }),
          }),
        });
        const automationLayer = AutomationService.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
        );

        const { ingestResult, disableResult, snapshots } = yield* Effect.gen(function* () {
          const automation = yield* AutomationService.AutomationTriggerService;
          const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

          const collected: Array<
            ReadonlyArray<{
              readonly id: ScheduledTaskId;
              readonly enabled: boolean;
              readonly nextRunAt: string | null;
            }>
          > = [];
          const subFiber = yield* scheduledTasks.subscribeList().pipe(
            Stream.tap((list) =>
              Effect.sync(() => {
                collected.push(
                  list.tasks.map((t) => ({ id: t.id, enabled: t.enabled, nextRunAt: t.nextRunAt })),
                );
              }),
            ),
            Stream.takeUntil((list) =>
              list.tasks.some((t) => t.id === taskId && !t.enabled && t.nextRunAt === null),
            ),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          const ingest = yield* automation.ingestEvent({
            taskId,
            eventId: AutomationEventId.make("evt:prod-1"),
            source: "git.push",
            occurredAt: DateTime.formatIso(BASE_TIME),
          });
          const disabled = yield* automation.disableAutomation({
            taskId,
            reason: "stop now",
          });
          yield* Fiber.join(subFiber);
          return { ingestResult: ingest, disableResult: disabled, snapshots: collected };
        }).pipe(Effect.provide(Layer.mergeAll(automationLayer, scheduledLayer)));

        expect(ingestResult.outcome).toBe("ENQUEUED_SUPERVISED_TASK");
        expect(launchedTitles).toEqual([`Task ${taskId}`]);
        expect(disableResult).toEqual({
          taskId,
          enabled: false,
          cancelledPendingCount: 1,
        });
        expect(snapshots.at(-1)).toEqual([{ id: taskId, enabled: false, nextRunAt: null }]);

        const rows = yield* sql<{ readonly enabled: number; readonly next_run_at: string | null }>`
          SELECT enabled, next_run_at FROM scheduled_tasks WHERE task_id = ${taskId}
        `;
        expect(rows).toEqual([{ enabled: 0, next_run_at: null }]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "clears next_run_at to NULL on disableAutomation even when ScheduledTaskService is absent",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const taskId = ScheduledTaskId.make("task:disable-next-run");
        yield* seedTask({
          taskId,
          enabled: true,
          nextRunAt: "2026-06-01T12:05:00.000Z",
        });

        const automationLayer = AutomationService.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
        );

        yield* Effect.gen(function* () {
          const automation = yield* AutomationService.AutomationTriggerService;
          yield* automation.disableAutomation({ taskId });
        }).pipe(Effect.provide(automationLayer));

        const rows = yield* sql<{ readonly enabled: number; readonly next_run_at: string | null }>`
          SELECT enabled, next_run_at FROM scheduled_tasks WHERE task_id = ${taskId}
        `;
        expect(rows).toEqual([{ enabled: 0, next_run_at: null }]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "expires burst coalesceKey window independently from the 7-day eventId dedupe TTL",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const taskId = ScheduledTaskId.make("task:coalesce-window");
        const customTaskId = ScheduledTaskId.make("task:coalesce-custom");
        yield* seedTask({ taskId, enabled: true });
        yield* seedTask({
          taskId: customTaskId,
          enabled: true,
          scheduleJson:
            '{"type":"interval","everyMs":60000,"coalesceWindowSeconds":10,"dedupeTtlSeconds":86400}',
        });

        const automationLayer = AutomationService.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
        );

        const results = yield* Effect.gen(function* () {
          const automation = yield* AutomationService.AutomationTriggerService;

          const first = yield* automation.ingestEvent({
            taskId,
            eventId: AutomationEventId.make("evt:burst-1"),
            source: "ci.status",
            coalesceKey: "branch:main",
            occurredAt: DateTime.formatIso(yield* DateTime.now),
          });
          yield* TestClock.adjust("5 seconds");
          const insideWindow = yield* automation.ingestEvent({
            taskId,
            eventId: AutomationEventId.make("evt:burst-2"),
            source: "ci.status",
            coalesceKey: "branch:main",
            occurredAt: DateTime.formatIso(yield* DateTime.now),
          });

          // Advance past the default 60s coalesce window, while staying well inside the 7-day dedupe TTL.
          yield* TestClock.adjust("60 seconds");
          const afterCoalesceWindow = yield* automation.ingestEvent({
            taskId,
            eventId: AutomationEventId.make("evt:burst-3"),
            source: "ci.status",
            coalesceKey: "branch:main",
            occurredAt: DateTime.formatIso(yield* DateTime.now),
          });

          // Replaying the original eventId still dedupes for the 7-day TTL.
          const replayOriginal = yield* automation.ingestEvent({
            taskId,
            eventId: AutomationEventId.make("evt:burst-1"),
            source: "ci.status",
            coalesceKey: "branch:main",
            occurredAt: DateTime.formatIso(yield* DateTime.now),
          });

          // Custom 10s coalesce window task: coalesces at +5s, enqueues at +11s.
          const customFirst = yield* automation.ingestEvent({
            taskId: customTaskId,
            eventId: AutomationEventId.make("evt:custom-1"),
            source: "ci.status",
            coalesceKey: "branch:dev",
            occurredAt: DateTime.formatIso(yield* DateTime.now),
          });
          yield* TestClock.adjust("5 seconds");
          const customCoalesced = yield* automation.ingestEvent({
            taskId: customTaskId,
            eventId: AutomationEventId.make("evt:custom-2"),
            source: "ci.status",
            coalesceKey: "branch:dev",
            occurredAt: DateTime.formatIso(yield* DateTime.now),
          });
          yield* TestClock.adjust("6 seconds");
          const customAfterWindow = yield* automation.ingestEvent({
            taskId: customTaskId,
            eventId: AutomationEventId.make("evt:custom-3"),
            source: "ci.status",
            coalesceKey: "branch:dev",
            occurredAt: DateTime.formatIso(yield* DateTime.now),
          });

          return {
            first,
            insideWindow,
            afterCoalesceWindow,
            replayOriginal,
            customFirst,
            customCoalesced,
            customAfterWindow,
          };
        }).pipe(Effect.provide(automationLayer));

        expect(results.first.outcome).toBe("ENQUEUED_SUPERVISED_TASK");
        expect(results.insideWindow.outcome).toBe("COALESCED");
        expect(results.afterCoalesceWindow.outcome).toBe("ENQUEUED_SUPERVISED_TASK");
        expect(results.replayOriginal.outcome).toBe("DEDUPED");

        expect(results.customFirst.outcome).toBe("ENQUEUED_SUPERVISED_TASK");
        expect(results.customCoalesced.outcome).toBe("COALESCED");
        expect(results.customAfterWindow.outcome).toBe("ENQUEUED_SUPERVISED_TASK");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "fails closed and rolls back ENQUEUED claim when ScheduledTaskService.runNow rejects (e.g. webhook task)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const webhookTaskId = ScheduledTaskId.make("task:webhook-no-run-now");
        yield* seedTask({
          taskId: webhookTaskId,
          enabled: true,
          scheduleJson: '{"type":"webhook","secret":"whsec_test_123"}',
        });

        const scheduledLayer = makeScheduledTaskServiceLayer({ sql });
        const automationLayer = AutomationService.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
        );

        const err = yield* Effect.gen(function* () {
          const automation = yield* AutomationService.AutomationTriggerService;
          return yield* automation
            .ingestEvent({
              taskId: webhookTaskId,
              eventId: AutomationEventId.make("evt:webhook-fail-1"),
              source: "github.webhook",
              payloadSummary: "PR #42 opened",
              occurredAt: DateTime.formatIso(BASE_TIME),
            })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(Layer.mergeAll(automationLayer, scheduledLayer)));

        expect(err._tag).toBe("AutomationDisabledError");

        const dedupeRows = yield* sql<{ readonly event_id: string }>`
          SELECT event_id FROM phase2_event_dedupe WHERE task_id = ${webhookTaskId}
        `;
        expect(dedupeRows).toEqual([]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "preserves source and payloadSummary on ingestEvent without mutating job memory and rolls back context on failed dispatch",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const armedTaskId = ScheduledTaskId.make("task:trigger-context-armed");
        const webhookTaskId = ScheduledTaskId.make("task:trigger-context-webhook");
        yield* seedTask({ taskId: armedTaskId, enabled: true });
        yield* seedTask({
          taskId: webhookTaskId,
          enabled: true,
          scheduleJson: '{"type":"webhook","secret":"whsec_ctx_123"}',
        });

        let observedDuringRun: AutomationService.AutomationTriggerContext | null = null;
        const scheduledLayer = makeScheduledTaskServiceLayer({
          sql,
          scheduler: { register: () => Effect.void },
          decorateLaunch: (real) => ({
            ...real,
            launch: (input) =>
              Effect.sync(() => makeStubLaunchResult(ThreadId.make("thread:ctx-run"), input)),
          }),
        });
        const automationLayer = AutomationService.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
        );

        const result = yield* Effect.gen(function* () {
          const automation = yield* AutomationService.AutomationTriggerService;

          const before = yield* automation.getLatestTriggerContext({ taskId: armedTaskId });
          expect(before).toBeNull();

          const first = yield* automation.ingestEvent({
            taskId: armedTaskId,
            eventId: AutomationEventId.make("evt:ctx-1"),
            source: "github.pr",
            coalesceKey: "pr:42",
            occurredAt: DateTime.formatIso(BASE_TIME),
            payloadSummary: "PR #42 opened: harden missed-run worker",
          });
          observedDuringRun = yield* automation.getLatestTriggerContext({ taskId: armedTaskId });

          // Duplicate and coalesced events must not overwrite the enqueued trigger context.
          yield* TestClock.adjust("5 seconds");
          const duplicate = yield* automation.ingestEvent({
            taskId: armedTaskId,
            eventId: AutomationEventId.make("evt:ctx-1"),
            source: "github.pr.spoof",
            occurredAt: DateTime.formatIso(yield* DateTime.now),
            payloadSummary: "should not overwrite",
          });
          const coalesced = yield* automation.ingestEvent({
            taskId: armedTaskId,
            eventId: AutomationEventId.make("evt:ctx-2"),
            source: "github.pr.burst",
            coalesceKey: "pr:42",
            occurredAt: DateTime.formatIso(yield* DateTime.now),
            payloadSummary: "burst update should not overwrite",
          });
          const afterBurst = yield* automation.getLatestTriggerContext({ taskId: armedTaskId });
          const memory = yield* automation.readJobMemory({ taskId: armedTaskId });

          // Failed dispatch (webhook runNow rejection) must roll back trigger context cleanly.
          const failed = yield* automation
            .ingestEvent({
              taskId: webhookTaskId,
              eventId: AutomationEventId.make("evt:ctx-webhook-fail"),
              source: "github.webhook",
              occurredAt: DateTime.formatIso(yield* DateTime.now),
              payloadSummary: "must be rolled back",
            })
            .pipe(Effect.flip);
          const afterFailed = yield* automation.getLatestTriggerContext({
            taskId: webhookTaskId,
          });

          return { first, duplicate, coalesced, afterBurst, memory, failed, afterFailed };
        }).pipe(Effect.provide(Layer.mergeAll(automationLayer, scheduledLayer)));

        expect(result.first.outcome).toBe("ENQUEUED_SUPERVISED_TASK");
        expect(result.duplicate.outcome).toBe("DEDUPED");
        expect(result.coalesced.outcome).toBe("COALESCED");
        expect(observedDuringRun).toEqual({
          taskId: armedTaskId,
          eventId: AutomationEventId.make("evt:ctx-1"),
          source: "github.pr",
          coalesceKey: "pr:42",
          occurredAt: DateTime.formatIso(BASE_TIME),
          payloadSummary: "PR #42 opened: harden missed-run worker",
          recordedAt: DateTime.formatIso(BASE_TIME),
        });
        expect(result.afterBurst).toEqual(observedDuringRun);
        expect(result.memory.contentMd).toBe("");
        expect(result.memory.byteLen).toBe(0);
        expect(result.failed._tag).toBe("AutomationDisabledError");
        expect(result.afterFailed).toBeNull();
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "MissedRunWorker sweeps overdue opted-in tasks via Scheduler idempotently, respects spreadDelayMs, and skips non-opted-in/webhook/disabled/skipped tasks",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;

        const optedInImmediate = ScheduledTaskId.make("task:missed-immediate");
        const optedInSpread = ScheduledTaskId.make("task:missed-spread");
        const optedInSkip = ScheduledTaskId.make("task:missed-skip");
        const optedInExpired = ScheduledTaskId.make("task:missed-expired");
        const ordinaryUpstream = ScheduledTaskId.make("task:upstream-no-policy");
        const disabledTask = ScheduledTaskId.make("task:missed-disabled");
        const webhookTask = ScheduledTaskId.make("task:missed-webhook");
        const futureTask = ScheduledTaskId.make("task:missed-future");

        // 5 missed 1-minute slots ending at 11:59:00Z (now is 12:00:00Z).
        yield* seedTask({
          taskId: optedInImmediate,
          enabled: true,
          nextRunAt: "2026-06-01T11:55:00.000Z",
          scheduleJson: JSON.stringify({
            type: "interval",
            everyMs: 60_000,
            missedRunPolicy: { graceMs: 600_000, spreadMs: 0, coalescePolicy: "latest" },
          }),
        });
        yield* seedTask({
          taskId: optedInSpread,
          enabled: true,
          nextRunAt: "2026-06-01T11:56:00.000Z",
          scheduleJson: JSON.stringify({
            type: "interval",
            everyMs: 60_000,
            missedRunPolicy: { graceMs: 600_000, spreadMs: 30_000, coalescePolicy: "latest" },
          }),
        });
        yield* seedTask({
          taskId: optedInSkip,
          enabled: true,
          nextRunAt: "2026-06-01T11:55:00.000Z",
          scheduleJson: JSON.stringify({
            type: "interval",
            everyMs: 60_000,
            missedRunPolicy: { graceMs: 600_000, spreadMs: 0, coalescePolicy: "skip" },
          }),
        });
        yield* seedTask({
          taskId: optedInExpired,
          enabled: true,
          nextRunAt: "2026-06-01T11:00:00.000Z",
          scheduleJson: JSON.stringify({
            type: "once",
            runAt: "2026-06-01T11:00:00.000Z",
            missedRunPolicy: { graceMs: 600_000, spreadMs: 0, coalescePolicy: "latest" },
          }),
        });
        yield* seedTask({
          taskId: ordinaryUpstream,
          enabled: true,
          nextRunAt: "2026-06-01T11:55:00.000Z",
          scheduleJson: '{"type":"interval","everyMs":60000}',
        });
        yield* seedTask({
          taskId: disabledTask,
          enabled: false,
          nextRunAt: "2026-06-01T11:55:00.000Z",
          scheduleJson: JSON.stringify({
            type: "interval",
            everyMs: 60_000,
            missedRunPolicy: { graceMs: 600_000, spreadMs: 0, coalescePolicy: "latest" },
          }),
        });
        yield* seedTask({
          taskId: webhookTask,
          enabled: true,
          nextRunAt: "2026-06-01T11:55:00.000Z",
          scheduleJson: JSON.stringify({
            type: "webhook",
            signature: null,
            missedRunPolicy: { graceMs: 600_000, spreadMs: 0, coalescePolicy: "latest" },
          }),
        });
        yield* seedTask({
          taskId: futureTask,
          enabled: true,
          nextRunAt: "2026-06-01T12:05:00.000Z",
          scheduleJson: JSON.stringify({
            type: "interval",
            everyMs: 60_000,
            missedRunPolicy: { graceMs: 600_000, spreadMs: 0, coalescePolicy: "latest" },
          }),
        });

        const enqueued: Array<IngestAutomationEventInput> = [];
        const enqueuedQueue = yield* Queue.unbounded<IngestAutomationEventInput>();
        const hooks = AutomationTestHooks.of({
          onEnqueueSupervisedTask: (input) =>
            Effect.sync(() => {
              enqueued.push(input);
            }).pipe(Effect.andThen(Queue.offer(enqueuedQueue, input)), Effect.asVoid),
        });

        const automationLayer = AutomationService.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
          Layer.provideMerge(Layer.succeed(AutomationTestHooks, hooks)),
        );
        const workerLayer = MissedRunWorker.layer.pipe(
          Layer.provideMerge(automationLayer),
          Layer.provideMerge(Scheduler.layer),
        );

        const spreadEvaluation = yield* Effect.gen(function* () {
          const automation = yield* AutomationService.AutomationTriggerService;
          const evaluated = yield* automation.evaluateMissedRuns({
            taskId: optedInSpread,
            now: DateTime.formatIso(BASE_TIME),
            scheduledSlots: ["2026-06-01T12:00:00.000Z"],
            policy: { graceMs: 600_000, spreadMs: 30_000, coalescePolicy: "latest" },
          });
          // Initial sweep dispatches immediate task without blocking on spreadDelayMs.
          const firstEvent = yield* Queue.take(enqueuedQueue);
          expect(firstEvent.taskId).toBe(optedInImmediate);
          expect(firstEvent.eventId).toBe(
            AutomationEventId.make(`missed:${optedInImmediate}:2026-06-01T12:00:00.000Z`),
          );

          // Advance past another scheduler tick before spreadDelayMs expires -> immediate task dedupes cleanly.
          expect(evaluated.spreadDelayMs).toBeGreaterThan(5_000);
          yield* TestClock.adjust("5 seconds");
          expect(enqueued.map((e) => e.taskId)).toEqual([optedInImmediate]);

          // Advance past the full spreadMs window -> spread task dispatches once, immediate remains deduped.
          yield* TestClock.adjust(Duration.millis(35_000));
          const secondEvent = yield* Queue.take(enqueuedQueue);
          expect(secondEvent.taskId).toBe(optedInSpread);
          expect(secondEvent.eventId).toBe(
            AutomationEventId.make(`missed:${optedInSpread}:2026-06-01T12:00:00.000Z`),
          );
          expect(enqueued.filter((e) => e.taskId === optedInImmediate)).toHaveLength(1);
          expect(enqueued.filter((e) => e.taskId === optedInSpread)).toHaveLength(1);
          return evaluated;
        }).pipe(Effect.provide(workerLayer));

        expect(spreadEvaluation.spreadDelayMs).toBeGreaterThan(5_000);
        expect(enqueued).toHaveLength(2);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "MissedRunWorker dispatches overdue opted-in task via ScheduledTaskService and degrades cleanly without AutomationTriggerService",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const taskId = ScheduledTaskId.make("task:missed-live-dispatch");
        yield* seedTask({
          taskId,
          enabled: true,
          nextRunAt: "2026-06-01T11:58:00.000Z",
          scheduleJson: JSON.stringify({
            type: "interval",
            everyMs: 60_000,
            missedRunPolicy: { graceMs: 600_000, spreadMs: 0, coalescePolicy: "latest" },
          }),
        });

        // 1) Without AutomationTriggerService in context, MissedRunWorker.layer initializes as a no-op.
        yield* TestClock.adjust("5 seconds").pipe(
          Effect.provide(
            MissedRunWorker.layer.pipe(
              Layer.provide(Scheduler.layer),
              Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
            ),
          ),
        );

        // 2) With AutomationTriggerService + ScheduledTaskService, MissedRunWorker dispatches via runNow.
        const launchedTitles: Array<string> = [];
        const launched = yield* Deferred.make<void>();
        const scheduledLayer = makeScheduledTaskServiceLayer({
          sql,
          scheduler: { register: () => Effect.void },
          decorateLaunch: (real) => ({
            ...real,
            launch: (input) =>
              Effect.sync(() => {
                launchedTitles.push(input.title);
                return makeStubLaunchResult(ThreadId.make("thread:missed-live"), input);
              }).pipe(Effect.tap(() => Deferred.succeed(launched, undefined))),
          }),
        });
        const automationLayer = AutomationService.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
        );
        yield* Effect.gen(function* () {
          yield* Deferred.await(launched);
          const automation = yield* AutomationService.AutomationTriggerService;
          const context = yield* automation.getLatestTriggerContext({ taskId });
          expect(context?.source).toBe("scheduler.missed_run");
          expect(context?.eventId).toBe(
            AutomationEventId.make(`missed:${taskId}:2026-06-01T12:00:00.000Z`),
          );
        }).pipe(
          Effect.provide(
            MissedRunWorker.layer.pipe(
              Layer.provide(Scheduler.layer),
              Layer.provideMerge(automationLayer),
              Layer.provide(scheduledLayer),
            ),
          ),
        );

        expect(launchedTitles).toEqual([`Task ${taskId}`]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "MissedRunWorker bails without double-dispatch when a delayed task becomes stale while sleeping",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;

        const spreadPolicy = {
          graceMs: 600_000,
          spreadMs: 30_000,
          coalescePolicy: "latest",
        } as const;
        const spreadScheduleJson = JSON.stringify({
          type: "interval",
          everyMs: 60_000,
          missedRunPolicy: spreadPolicy,
        });

        const advancedFutureTask = ScheduledTaskId.make("task:missed-stale-advanced-future");
        const advancedPastTask = ScheduledTaskId.make("task:missed-stale-advanced-past");
        const runningTask = ScheduledTaskId.make("task:missed-stale-running");
        const disabledTask = ScheduledTaskId.make("task:missed-stale-disabled");
        const policyRemovedTask = ScheduledTaskId.make("task:missed-stale-policy-removed");
        const webhookMutatedTask = ScheduledTaskId.make("task:missed-stale-webhook");
        const expiredTask = ScheduledTaskId.make("task:missed-stale-expired");
        const controlTask = ScheduledTaskId.make("task:missed-stale-control");

        const allTasks = [
          advancedFutureTask,
          advancedPastTask,
          runningTask,
          disabledTask,
          policyRemovedTask,
          webhookMutatedTask,
          expiredTask,
          controlTask,
        ] as const;

        for (const taskId of allTasks) {
          yield* seedTask({
            taskId,
            enabled: true,
            nextRunAt: "2026-06-01T11:55:00.000Z",
            scheduleJson:
              taskId === expiredTask
                ? JSON.stringify({
                    type: "interval",
                    everyMs: 60_000,
                    missedRunPolicy: { ...spreadPolicy, graceMs: 0 },
                  })
                : spreadScheduleJson,
          });
        }

        const enqueued: Array<IngestAutomationEventInput> = [];
        const enqueuedQueue = yield* Queue.unbounded<IngestAutomationEventInput>();
        const hooks = AutomationTestHooks.of({
          onEnqueueSupervisedTask: (input) =>
            Effect.sync(() => {
              enqueued.push(input);
            }).pipe(Effect.andThen(Queue.offer(enqueuedQueue, input)), Effect.asVoid),
        });

        let registeredSweep: Effect.Effect<void> | null = null;
        const manualSchedulerLayer = Layer.succeed(
          Scheduler.Scheduler,
          Scheduler.Scheduler.of({
            register: <E, R>(_name: string, runDueWork: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                registeredSweep = runDueWork.pipe(
                  Effect.provideContext(context),
                  Effect.ignoreCause,
                );
              }),
          }),
        );

        const automationLayer = AutomationService.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
          Layer.provideMerge(Layer.succeed(AutomationTestHooks, hooks)),
        );
        const workerLayer = MissedRunWorker.layer.pipe(
          Layer.provideMerge(automationLayer),
          Layer.provideMerge(manualSchedulerLayer),
        );

        yield* Effect.gen(function* () {
          const automation = yield* AutomationService.AutomationTriggerService;
          for (const taskId of allTasks) {
            const evaluation = yield* automation.evaluateMissedRuns({
              taskId,
              now: DateTime.formatIso(BASE_TIME),
              scheduledSlots: ["2026-06-01T12:00:00.000Z"],
              policy: spreadPolicy,
            });
            expect(evaluation.spreadDelayMs).toBeGreaterThan(0);
          }

          if (registeredSweep === null) {
            throw new Error("Expected MissedRunWorker to register a sweep job");
          }
          yield* registeredSweep;
          expect(enqueued).toEqual([]);

          // Mutate tasks while their spreadDelayMs > 0 timers are sleeping.
          yield* sql`
            UPDATE scheduled_tasks
            SET next_run_at = '2026-06-01T12:05:00.000Z'
            WHERE task_id = ${advancedFutureTask}
          `;
          yield* sql`
            UPDATE scheduled_tasks
            SET next_run_at = '2026-06-01T11:57:00.000Z'
            WHERE task_id = ${advancedPastTask}
          `;
          yield* sql`
            UPDATE scheduled_tasks
            SET last_run_status = 'running'
            WHERE task_id = ${runningTask}
          `;
          yield* sql`
            UPDATE scheduled_tasks
            SET enabled = 0
            WHERE task_id = ${disabledTask}
          `;
          yield* sql`
            UPDATE scheduled_tasks
            SET schedule_json = '{"type":"interval","everyMs":60000}'
            WHERE task_id = ${policyRemovedTask}
          `;
          yield* sql`
            UPDATE scheduled_tasks
            SET schedule_json = ${JSON.stringify({
              type: "webhook",
              signature: null,
              missedRunPolicy: spreadPolicy,
            })}
            WHERE task_id = ${webhookMutatedTask}
          `;

          yield* TestClock.adjust(Duration.millis(35_000));
          const controlEvent = yield* Queue.take(enqueuedQueue);
          expect(controlEvent.taskId).toBe(controlTask);
          expect(controlEvent.eventId).toBe(
            AutomationEventId.make(`missed:${controlTask}:2026-06-01T12:00:00.000Z`),
          );
        }).pipe(Effect.provide(workerLayer));

        expect(enqueued.map((event) => event.taskId)).toEqual([controlTask]);
        const dedupeRows = yield* sql<{ readonly task_id: ScheduledTaskId }>`
          SELECT task_id FROM phase2_event_dedupe ORDER BY task_id ASC
        `;
        expect(dedupeRows).toEqual([{ task_id: controlTask }]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "MissedRunWorker keeps newest 256 eligible fixed_time slots on >256 backlogs, bounds work, dedupes re-sweeps, and bails on schedule mutation during spread",
    () =>
      Effect.gen(function* () {
        const localZone = DateTime.zoneMakeLocal();
        const atLocal = (year: number, month: number, day: number, hour: number, minute = 0) =>
          DateTime.makeZonedUnsafe(
            { year, month, day, hour, minute, second: 0, millisecond: 0 },
            { timeZone: localZone, adjustForTimeZone: true },
          );
        const now = atLocal(2026, 6, 1, 12, 0); // Monday 2026-06-01 12:00 local
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const sql = yield* SqlClient.SqlClient;

        const dailyLatestTask = ScheduledTaskId.make("task:missed-fixed-daily-latest");
        const weeklyRunOnceTask = ScheduledTaskId.make("task:missed-fixed-weekly-run-once");
        const weeklyLatestHugeTask = ScheduledTaskId.make("task:missed-fixed-weekly-huge");
        const mutatedScheduleTask = ScheduledTaskId.make("task:missed-fixed-mutated-spread");

        const dailyGraceMs = 400 * 24 * 60 * 60 * 1000;
        const hugeGraceMs = 40 * 365 * 24 * 60 * 60 * 1000;

        // >300 missed daily 09:00 slots, all within graceMs.
        yield* seedTask({
          taskId: dailyLatestTask,
          enabled: true,
          nextRunAt: DateTime.formatIso(DateTime.toUtc(atLocal(2025, 7, 1, 9, 0))),
          scheduleJson: JSON.stringify({
            type: "fixed_time",
            timeOfDay: "09:00",
            missedRunPolicy: { graceMs: dailyGraceMs, spreadMs: 0, coalescePolicy: "latest" },
          }),
        });

        // >1000 missed weekly Monday 09:00 slots across decades, all within graceMs.
        const ancientMondayIso = DateTime.formatIso(DateTime.toUtc(atLocal(1995, 1, 2, 9, 0)));
        yield* seedTask({
          taskId: weeklyLatestHugeTask,
          enabled: true,
          nextRunAt: ancientMondayIso,
          scheduleJson: JSON.stringify({
            type: "fixed_time",
            timeOfDay: "09:00",
            weekdays: [1],
            missedRunPolicy: { graceMs: hugeGraceMs, spreadMs: 0, coalescePolicy: "latest" },
          }),
        });
        yield* seedTask({
          taskId: weeklyRunOnceTask,
          enabled: true,
          nextRunAt: ancientMondayIso,
          scheduleJson: JSON.stringify({
            type: "fixed_time",
            timeOfDay: "09:00",
            weekdays: [1],
            missedRunPolicy: { graceMs: hugeGraceMs, spreadMs: 0, coalescePolicy: "run_once" },
          }),
        });

        // Delayed fixed_time task whose schedule/policy mutates while sleeping on spreadDelayMs.
        yield* seedTask({
          taskId: mutatedScheduleTask,
          enabled: true,
          nextRunAt: DateTime.formatIso(DateTime.toUtc(atLocal(2025, 7, 1, 9, 0))),
          scheduleJson: JSON.stringify({
            type: "fixed_time",
            timeOfDay: "09:00",
            missedRunPolicy: {
              graceMs: dailyGraceMs,
              spreadMs: 30_000,
              coalescePolicy: "latest",
            },
          }),
        });

        const enqueued: Array<IngestAutomationEventInput> = [];
        const hooks = AutomationTestHooks.of({
          onEnqueueSupervisedTask: (input) =>
            Effect.sync(() => {
              enqueued.push(input);
            }),
        });

        let registeredSweep: Effect.Effect<void> | null = null;
        const manualSchedulerLayer = Layer.succeed(
          Scheduler.Scheduler,
          Scheduler.Scheduler.of({
            register: <E, R>(_name: string, runDueWork: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                registeredSweep = runDueWork.pipe(
                  Effect.provideContext(context),
                  Effect.ignoreCause,
                );
              }),
          }),
        );

        const automationLayer = AutomationService.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
          Layer.provideMerge(Layer.succeed(AutomationTestHooks, hooks)),
        );
        const workerLayer = MissedRunWorker.layer.pipe(
          Layer.provideMerge(automationLayer),
          Layer.provideMerge(manualSchedulerLayer),
        );

        const expectedNewestSlot = DateTime.formatIso(DateTime.toUtc(atLocal(2026, 6, 1, 9, 0)));
        const expectedUpdatedSlot = DateTime.formatIso(DateTime.toUtc(atLocal(2026, 6, 1, 10, 0)));
        // 255 weeks before Monday 2026-06-01 is Monday 2021-07-12 (the 256th newest Monday slot).
        const expected256thNewestMonday = DateTime.formatIso(
          DateTime.toUtc(atLocal(2021, 7, 12, 9, 0)),
        );

        yield* Effect.gen(function* () {
          const automation = yield* AutomationService.AutomationTriggerService;
          const mutatedEval = yield* automation.evaluateMissedRuns({
            taskId: mutatedScheduleTask,
            now: DateTime.formatIso(now),
            scheduledSlots: [expectedNewestSlot],
            policy: { graceMs: dailyGraceMs, spreadMs: 30_000, coalescePolicy: "latest" },
          });
          expect(mutatedEval.spreadDelayMs).toBeGreaterThan(1_000);

          if (registeredSweep === null) {
            throw new Error("Expected MissedRunWorker to register a sweep job");
          }
          yield* registeredSweep;

          // Verify immediate backlog assertions before checking spread mutation invalidation.
          const immediateByTask = new Map(enqueued.map((event) => [event.taskId, event]));
          expect(immediateByTask.get(dailyLatestTask)?.eventId).toBe(
            AutomationEventId.make(`missed:${dailyLatestTask}:${expectedNewestSlot}`),
          );
          expect(immediateByTask.get(dailyLatestTask)?.payloadSummary).toContain(
            "Coalesced 256 missed run(s)",
          );
          expect(immediateByTask.get(weeklyLatestHugeTask)?.eventId).toBe(
            AutomationEventId.make(`missed:${weeklyLatestHugeTask}:${expectedNewestSlot}`),
          );
          expect(immediateByTask.get(weeklyLatestHugeTask)?.payloadSummary).toContain(
            "Coalesced 256 missed run(s)",
          );
          expect(immediateByTask.get(weeklyRunOnceTask)?.eventId).toBe(
            AutomationEventId.make(`missed:${weeklyRunOnceTask}:${expected256thNewestMonday}`),
          );
          expect(immediateByTask.get(weeklyRunOnceTask)?.payloadSummary).toContain(
            "Coalesced 256 missed run(s)",
          );

          // Mutate schedule_json of the sleeping task before its spread timer fires.
          yield* sql`
            UPDATE scheduled_tasks
            SET schedule_json = ${JSON.stringify({
              type: "fixed_time",
              timeOfDay: "10:00",
              missedRunPolicy: {
                graceMs: dailyGraceMs,
                spreadMs: 30_000,
                coalescePolicy: "latest",
              },
            })}
            WHERE task_id = ${mutatedScheduleTask}
          `;

          // Re-sweep after 1s (still before spreadDelayMs) -> immediate tasks dedupe cleanly.
          yield* TestClock.adjust("1 second");
          yield* registeredSweep;
          expect(enqueued).toHaveLength(3);

          // Advance past spreadMs -> the invalidated 09:00 dispatch must bail without enqueueing.
          yield* TestClock.adjust(Duration.millis(35_000));
          expect(enqueued.filter((event) => event.taskId === mutatedScheduleTask)).toHaveLength(0);

          // A fresh sweep after the bail evaluates and dispatches the updated 10:00 schedule.
          yield* registeredSweep;
          yield* TestClock.adjust(Duration.millis(35_000));
        }).pipe(Effect.provide(workerLayer));

        const byTask = new Map(enqueued.map((event) => [event.taskId, event]));
        expect(byTask.get(mutatedScheduleTask)?.eventId).toBe(
          AutomationEventId.make(`missed:${mutatedScheduleTask}:${expectedUpdatedSlot}`),
        );
        expect(enqueued).toHaveLength(4);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "readJobMemory supports metadataOnly without reading content_md and blocks orphan reads and writes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const taskId = ScheduledTaskId.make("task:memory-metadata");
        const emptyTaskId = ScheduledTaskId.make("task:memory-empty");
        const disabledTaskId = ScheduledTaskId.make("task:memory-disabled");
        const missingTaskId = ScheduledTaskId.make("task:memory-missing");
        const orphanTaskId = ScheduledTaskId.make("task:memory-orphan");

        yield* seedTask({ taskId, enabled: true });
        yield* seedTask({ taskId: emptyTaskId, enabled: true });
        yield* seedTask({ taskId: disabledTaskId, enabled: false });

        const orphanUpdatedAt = DateTime.formatIso(BASE_TIME);
        yield* sql`
          INSERT INTO phase2_job_memories (task_id, content_md, byte_len, updated_at)
          VALUES (${orphanTaskId}, ${"# Orphan secret"}, ${15}, ${orphanUpdatedAt})
        `;

        const observedQueries: Array<string> = [];
        const observedSql = new Proxy(sql, {
          get: (target, prop): unknown => Reflect.get(target, prop, target),
          apply: (target, _thisArg: unknown, argArray: ReadonlyArray<unknown>): unknown => {
            const first = argArray[0];
            if (Array.isArray(first)) {
              observedQueries.push(first.map(String).join("?"));
            }
            return Reflect.apply(target, target, argArray);
          },
        });
        const automationLayer = AutomationService.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, observedSql)),
        );

        const body = "# Ops notes\n- status: green ✓\n";
        const expectedBytes = new TextEncoder().encode(body).byteLength;

        yield* Effect.gen(function* () {
          const automation = yield* AutomationService.AutomationTriggerService;

          const written = yield* automation.writeJobMemory({ taskId, contentMd: body });
          expect(written.byteLen).toBe(expectedBytes);
          yield* automation.writeJobMemory({ taskId: disabledTaskId, contentMd: body });

          observedQueries.length = 0;
          const meta = yield* automation.readJobMemory({ taskId, metadataOnly: true });
          expect(meta).toEqual({
            taskId,
            contentMd: "",
            byteLen: expectedBytes,
            maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
            updatedAt: written.updatedAt,
          });
          expect(observedQueries.length).toBeGreaterThan(0);
          expect(observedQueries.some((query) => /\bcontent_md\b/i.test(query))).toBe(false);

          observedQueries.length = 0;
          const full = yield* automation.readJobMemory({ taskId });
          expect(full).toEqual({
            taskId,
            contentMd: body,
            byteLen: expectedBytes,
            maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
            updatedAt: written.updatedAt,
          });
          expect(observedQueries.some((query) => /\bcontent_md\b/i.test(query))).toBe(true);

          const fullExplicit = yield* automation.readJobMemory({ taskId, metadataOnly: false });
          expect(fullExplicit).toEqual(full);

          const emptyMeta = yield* automation.readJobMemory({
            taskId: emptyTaskId,
            metadataOnly: true,
          });
          expect(emptyMeta).toMatchObject({
            taskId: emptyTaskId,
            contentMd: "",
            byteLen: 0,
            maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
          });

          const disabledMeta = yield* automation.readJobMemory({
            taskId: disabledTaskId,
            metadataOnly: true,
          });
          expect(disabledMeta).toMatchObject({
            taskId: disabledTaskId,
            contentMd: "",
            byteLen: expectedBytes,
            maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
          });

          for (const candidate of [missingTaskId, orphanTaskId]) {
            expect(
              yield* automation.readJobMemory({ taskId: candidate }).pipe(Effect.flip),
            ).toMatchObject({
              _tag: "AutomationDisabledError",
              taskId: candidate,
            });
            expect(
              yield* automation
                .readJobMemory({ taskId: candidate, metadataOnly: true })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "AutomationDisabledError",
              taskId: candidate,
            });
            expect(
              yield* automation
                .writeJobMemory({ taskId: candidate, contentMd: "must not persist" })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "AutomationDisabledError",
              taskId: candidate,
            });
          }
        }).pipe(Effect.provide(automationLayer));

        const missingRows = yield* sql<{ readonly task_id: string }>`
          SELECT task_id FROM phase2_job_memories WHERE task_id = ${missingTaskId}
        `;
        expect(missingRows).toEqual([]);

        const orphanRows = yield* sql<{ readonly content_md: string }>`
          SELECT content_md FROM phase2_job_memories WHERE task_id = ${orphanTaskId}
        `;
        expect(orphanRows).toEqual([{ content_md: "# Orphan secret" }]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
