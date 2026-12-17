import { describe, expect, it } from "@effect/vitest";
import { AutomationEventId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../../testkit/ScheduledTaskHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as AutomationService from "./service.ts";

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
});
