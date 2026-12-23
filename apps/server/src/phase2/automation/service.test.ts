import { describe, expect, it } from "@effect/vitest";
import {
  AutomationEventId,
  PHASE2_JOB_MEMORY_MAX_BYTES,
} from "@t3tools/contracts/phase2/automation";
import { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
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

  it.effect("clears coalesced events recorded during a failed dispatch so retries can run", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
      const sql = yield* SqlClient.SqlClient;
      const taskId = ScheduledTaskId.make("task:coalesce-rollback");
      const nowIso = DateTime.formatIso(BASE_TIME);
      yield* seedTask({ taskId, enabled: true });

      const runNowStarted = yield* Deferred.make<void>();
      const releaseRunNow = yield* Deferred.make<void>();
      let calls = 0;
      const scheduledLayer = Layer.succeed(ScheduledTaskService.ScheduledTaskService, {
        runNow: () => {
          calls += 1;
          if (calls === 1) {
            return Deferred.succeed(runNowStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRunNow)),
              Effect.andThen(Effect.fail(new Error("Schedule task is already running.") as never)),
            );
          }
          return Effect.void;
        },
      } as unknown as ScheduledTaskService.ScheduledTaskService["Service"]);
      const automationLayer = AutomationService.layer.pipe(
        Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
      );

      yield* Effect.gen(function* () {
        const automation = yield* AutomationService.AutomationTriggerService;
        const firstFiber = yield* automation
          .ingestEvent({
            taskId,
            eventId: AutomationEventId.make("evt:rollback-1"),
            source: "ci",
            coalesceKey: "branch:main",
            occurredAt: nowIso,
          })
          .pipe(Effect.flip, Effect.forkChild);

        yield* Deferred.await(runNowStarted);
        const coalesced = yield* automation.ingestEvent({
          taskId,
          eventId: AutomationEventId.make("evt:rollback-2"),
          source: "ci",
          coalesceKey: "branch:main",
          occurredAt: nowIso,
        });
        expect(coalesced.outcome).toBe("COALESCED");

        yield* Deferred.succeed(releaseRunNow, undefined);
        expect((yield* Fiber.join(firstFiber))._tag).toBe("AutomationDisabledError");

        const retried = yield* automation.ingestEvent({
          taskId,
          eventId: AutomationEventId.make("evt:rollback-2"),
          source: "ci",
          coalesceKey: "branch:main",
          occurredAt: nowIso,
        });
        expect(retried.outcome).toBe("ENQUEUED_SUPERVISED_TASK");
      }).pipe(Effect.provide(Layer.mergeAll(automationLayer, scheduledLayer)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("a late failure leaves the events a newer one has taken over", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
      const sql = yield* SqlClient.SqlClient;
      const taskId = ScheduledTaskId.make("task:coalesce-late-failure");
      yield* seedTask({ taskId, enabled: true });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const scheduledLayer = Layer.succeed(ScheduledTaskService.ScheduledTaskService, {
        runNow: () => {
          calls += 1;
          return calls > 1
            ? Effect.void
            : Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.fail(new Error("The run failed.") as never)),
              );
        },
      } as unknown as ScheduledTaskService.ScheduledTaskService["Service"]);
      const automationLayer = AutomationService.layer.pipe(
        Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
      );

      yield* Effect.gen(function* () {
        const automation = yield* AutomationService.AutomationTriggerService;
        const send = (event: string) =>
          Effect.gen(function* () {
            return yield* automation.ingestEvent({
              taskId,
              eventId: AutomationEventId.make(event),
              source: "ci",
              coalesceKey: "branch:main",
              occurredAt: DateTime.formatIso(yield* DateTime.now),
            });
          });
        const first = yield* send("evt:late-1").pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("61 seconds");
        expect((yield* send("evt:late-2")).outcome).toBe("ENQUEUED_SUPERVISED_TASK");
        yield* TestClock.adjust("1 second");
        expect((yield* send("evt:late-3")).outcome).toBe("COALESCED");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        yield* TestClock.adjust("60 seconds");
        expect((yield* send("evt:late-3")).outcome).toBe("DEDUPED");
        expect(calls).toBe(2);
      }).pipe(Effect.provide(Layer.mergeAll(automationLayer, scheduledLayer)));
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
