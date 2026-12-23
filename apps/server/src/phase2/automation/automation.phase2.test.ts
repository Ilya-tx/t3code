import { assert, describe, expect, it } from "@effect/vitest";
import {
  AutomationEventId,
  type AutomationTriggerError,
  type IngestAutomationEventInput,
  type IngestAutomationEventResult,
  PHASE2_JOB_MEMORY_MAX_BYTES,
} from "@t3tools/contracts/phase2/automation";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as AutomationService from "./service.ts";
import { AutomationTestHooks } from "./testHooks.ts";

const BASE_TIME = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");

const utf8ByteLength = (value: string) => new TextEncoder().encode(value).byteLength;

const seedScheduledTask = Effect.fn("AutomationPhase2Test.seedScheduledTask")(function* (input: {
  readonly taskId: ScheduledTaskId;
  readonly enabled: boolean;
  readonly scheduleJson?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO scheduled_tasks ${sql.insert({
      task_id: input.taskId,
      title: `Automation ${input.taskId}`,
      prompt: "Execute supervised automation task",
      enabled: input.enabled ? 1 : 0,
      schedule_json: input.scheduleJson ?? '{"type":"interval","everyMs":60000}',
      project_id: "project:phase2-automation",
      thread_id: null,
      workspace_strategy_json: '{"type":"root"}',
      model_selection_json: '{"instanceId":"replay","model":"replay"}',
      runtime_mode: "auto",
      interaction_mode: "default",
      created_by: "user",
      creation_source: "web",
      created_at: nowIso,
      updated_at: nowIso,
      next_run_at: null,
      last_run_at: null,
      last_run_status: "never",
      last_run_error: null,
      run_count: 0,
    })}
  `;
});

const makeHooksRecorder = () => {
  const enqueued: Array<IngestAutomationEventInput> = [];
  const hooks = AutomationTestHooks.of({
    onEnqueueSupervisedTask: (input) =>
      Effect.sync(() => {
        enqueued.push(input);
      }),
  });
  return { enqueued, hooks } as const;
};

const withFreshAutomation = <A, E, R>(
  sql: SqlClient.SqlClient,
  hooks: AutomationTestHooks["Service"],
  program: Effect.Effect<A, E, R>,
) =>
  program.pipe(
    Effect.provide(
      AutomationService.layer.pipe(
        Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
        Layer.provideMerge(Layer.succeed(AutomationTestHooks, hooks)),
      ),
    ),
  );

type DedupeClassification = "ENQUEUED_SUPERVISED_TASK" | "DUPLICATE" | "COALESCED" | "UNEXPECTED";

const classifyIngestResult = (
  result: Result.Result<IngestAutomationEventResult, AutomationTriggerError>,
): DedupeClassification => {
  if (result._tag === "Success") {
    return result.success.outcome === "DEDUPED" ? "DUPLICATE" : result.success.outcome;
  }
  return result.failure._tag === "DuplicateEventError" ? "DUPLICATE" : "UNEXPECTED";
};

describe("Phase 2 AutomationTriggerService (Decision 4 RED iron-cage)", () => {
  it.effect(
    "D4-01: deduplicates identical eventId concurrently, sequentially, and across service restart",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const taskId = ScheduledTaskId.make("task:d4-01-dedupe");
        const eventId = AutomationEventId.make("evt:d4-01-identical");
        yield* seedScheduledTask({ taskId, enabled: true });

        const { enqueued, hooks } = makeHooksRecorder();
        const eventInput: IngestAutomationEventInput = {
          taskId,
          eventId,
          source: "git.push",
          occurredAt: DateTime.formatIso(BASE_TIME),
          payloadSummary: "refs/heads/main updated",
        };

        const { concurrentResults, sequentialResult } = yield* withFreshAutomation(
          sql,
          hooks,
          Effect.gen(function* () {
            const automation = yield* AutomationService.AutomationTriggerService;
            const concurrent = yield* Effect.all(
              [
                Effect.result(automation.ingestEvent(eventInput)),
                Effect.result(automation.ingestEvent(eventInput)),
              ],
              { concurrency: "unbounded" },
            );
            yield* TestClock.adjust("5 seconds");
            const sequential = yield* Effect.result(automation.ingestEvent(eventInput));
            return { concurrentResults: concurrent, sequentialResult: sequential };
          }),
        );

        const concurrentClasses = concurrentResults.map(classifyIngestResult);
        expect(
          concurrentClasses.filter((outcome) => outcome === "ENQUEUED_SUPERVISED_TASK"),
        ).toHaveLength(1);
        expect(concurrentClasses.filter((outcome) => outcome === "DUPLICATE")).toHaveLength(1);
        expect(classifyIngestResult(sequentialResult)).toBe("DUPLICATE");
        expect(enqueued).toHaveLength(1);
        expect(enqueued[0]?.taskId).toBe(taskId);
        expect(enqueued[0]?.eventId).toBe(eventId);

        // Re-provide service over the same SqlClient to verify SQLite-backed dedupe across restart.
        yield* TestClock.adjust("5 seconds");
        const postRestartResult = yield* withFreshAutomation(
          sql,
          hooks,
          Effect.gen(function* () {
            const automation = yield* AutomationService.AutomationTriggerService;
            return yield* Effect.result(automation.ingestEvent(eventInput));
          }),
        );

        expect(classifyIngestResult(postRestartResult)).toBe("DUPLICATE");
        expect(enqueued).toHaveLength(1);

        const persistedRows = yield* sql<{ readonly event_id: string }>`
          SELECT event_id FROM phase2_event_dedupe
          WHERE task_id = ${taskId} AND event_id = ${eventId}
        `;
        expect(persistedRows).toHaveLength(1);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "D4-01: coalesces 3 distinct eventIds sharing coalesceKey inside active window with <=1 enqueue",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const taskId = ScheduledTaskId.make("task:d4-01-burst");
        yield* seedScheduledTask({ taskId, enabled: true });

        const { enqueued, hooks } = makeHooksRecorder();
        const coalesceKey = "repo:main:ci";
        const eventIds = [
          AutomationEventId.make("evt:d4-01-burst-1"),
          AutomationEventId.make("evt:d4-01-burst-2"),
          AutomationEventId.make("evt:d4-01-burst-3"),
        ] as const;

        const results = yield* withFreshAutomation(
          sql,
          hooks,
          Effect.gen(function* () {
            const automation = yield* AutomationService.AutomationTriggerService;
            const collected: Array<IngestAutomationEventResult> = [];
            for (const eventId of eventIds) {
              const nowIso = DateTime.formatIso(yield* DateTime.now);
              collected.push(
                yield* automation.ingestEvent({
                  taskId,
                  eventId,
                  source: "ci.status",
                  coalesceKey,
                  occurredAt: nowIso,
                }),
              );
              yield* TestClock.adjust("1 second");
            }
            return collected;
          }),
        );

        const outcomes = results.map((result) => result.outcome);
        const coalescedCount = outcomes.filter((outcome) => outcome === "COALESCED").length;
        const enqueuedOutcomes = outcomes.filter(
          (outcome) => outcome === "ENQUEUED_SUPERVISED_TASK",
        ).length;

        expect(coalescedCount).toBeGreaterThanOrEqual(2);
        expect(enqueuedOutcomes).toBeLessThanOrEqual(1);
        expect(enqueued).toHaveLength(enqueuedOutcomes);

        const persistedRows = yield* sql<{
          readonly event_id: string;
          readonly coalesce_key: string | null;
        }>`
          SELECT event_id, coalesce_key FROM phase2_event_dedupe
          WHERE task_id = ${taskId} AND coalesce_key = ${coalesceKey}
          ORDER BY event_id
        `;
        expect(persistedRows.map((row) => row.event_id)).toEqual([...eventIds]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "D4-02: coalesces 5 missed slots inside graceMs per policy with deterministic spreadDelayMs and skips expired slots",
    () =>
      Effect.gen(function* () {
        const start = DateTime.makeUnsafe("2026-06-01T11:55:00.000Z");
        yield* TestClock.setTime(DateTime.toEpochMillis(start));
        const sql = yield* SqlClient.SqlClient;
        const taskId = ScheduledTaskId.make("task:d4-02-missed");
        yield* seedScheduledTask({ taskId, enabled: true });

        const { hooks } = makeHooksRecorder();
        yield* TestClock.adjust("5 minutes");
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        expect(nowIso).toBe("2026-06-01T12:00:00.000Z");

        const missedSlots = [
          "2026-06-01T11:51:00.000Z",
          "2026-06-01T11:53:00.000Z",
          "2026-06-01T11:55:00.000Z",
          "2026-06-01T11:57:00.000Z",
          "2026-06-01T11:59:00.000Z",
        ] as const;
        const unsortedMissedSlots = [
          missedSlots[2],
          missedSlots[4],
          missedSlots[0],
          missedSlots[3],
          missedSlots[1],
        ];
        const graceMs = 600_000;
        const spreadMs = 30_000;

        const { latest, zeroSpread, runOnce, skipped, expiredLatest, expiredRunOnce, mixed } =
          yield* withFreshAutomation(
            sql,
            hooks,
            Effect.gen(function* () {
              const automation = yield* AutomationService.AutomationTriggerService;
              const latestResult = yield* automation.evaluateMissedRuns({
                taskId,
                now: nowIso,
                scheduledSlots: unsortedMissedSlots,
                policy: { graceMs, spreadMs, coalescePolicy: "latest" },
              });
              const zeroSpreadResult = yield* automation.evaluateMissedRuns({
                taskId,
                now: nowIso,
                scheduledSlots: [...missedSlots],
                policy: { graceMs, spreadMs: 0, coalescePolicy: "latest" },
              });
              const runOnceResult = yield* automation.evaluateMissedRuns({
                taskId,
                now: nowIso,
                scheduledSlots: [...missedSlots],
                policy: { graceMs, spreadMs, coalescePolicy: "run_once" },
              });
              const skippedResult = yield* automation.evaluateMissedRuns({
                taskId,
                now: nowIso,
                scheduledSlots: [...missedSlots],
                policy: { graceMs, spreadMs, coalescePolicy: "skip" },
              });
              const expiredSlots = [
                "2026-06-01T11:30:00.000Z",
                "2026-06-01T11:40:00.000Z",
                "2026-06-01T11:49:59.000Z",
              ];
              const expiredLatestResult = yield* automation.evaluateMissedRuns({
                taskId,
                now: nowIso,
                scheduledSlots: expiredSlots,
                policy: { graceMs, spreadMs, coalescePolicy: "latest" },
              });
              const expiredRunOnceResult = yield* automation.evaluateMissedRuns({
                taskId,
                now: nowIso,
                scheduledSlots: expiredSlots,
                policy: { graceMs, spreadMs, coalescePolicy: "run_once" },
              });
              const mixedResult = yield* automation.evaluateMissedRuns({
                taskId,
                now: nowIso,
                scheduledSlots: [
                  "2026-06-01T11:20:00.000Z",
                  "2026-06-01T11:54:00.000Z",
                  "2026-06-01T11:58:00.000Z",
                  "2026-06-01T12:05:00.000Z",
                ],
                policy: { graceMs, spreadMs, coalescePolicy: "latest" },
              });
              return {
                latest: latestResult,
                zeroSpread: zeroSpreadResult,
                runOnce: runOnceResult,
                skipped: skippedResult,
                expiredLatest: expiredLatestResult,
                expiredRunOnce: expiredRunOnceResult,
                mixed: mixedResult,
              };
            }),
          );

        expect(latest.taskId).toBe(taskId);
        expect(latest.coalescedCount).toBe(5);
        expect(latest.selectedSlot).toBe("2026-06-01T11:59:00.000Z");
        expect(Number.isInteger(latest.spreadDelayMs)).toBe(true);
        expect(latest.spreadDelayMs).toBeGreaterThanOrEqual(0);
        expect(latest.spreadDelayMs).toBeLessThanOrEqual(spreadMs);
        expect(zeroSpread.spreadDelayMs).toBe(0);

        const latestAcrossRestart = yield* withFreshAutomation(
          sql,
          hooks,
          Effect.gen(function* () {
            const automation = yield* AutomationService.AutomationTriggerService;
            return yield* automation.evaluateMissedRuns({
              taskId,
              now: nowIso,
              scheduledSlots: [...missedSlots],
              policy: { graceMs, spreadMs, coalescePolicy: "latest" },
            });
          }),
        );
        expect(latestAcrossRestart.spreadDelayMs).toBe(latest.spreadDelayMs);

        expect(runOnce.taskId).toBe(taskId);
        expect(runOnce.coalescedCount).toBe(5);
        assert(runOnce.selectedSlot !== null);
        expect(missedSlots).toContain(runOnce.selectedSlot);
        expect(runOnce.spreadDelayMs).toBeGreaterThanOrEqual(0);
        expect(runOnce.spreadDelayMs).toBeLessThanOrEqual(spreadMs);

        expect(skipped.taskId).toBe(taskId);
        expect(skipped.coalescedCount).toBe(5);
        expect(skipped.selectedSlot).toBeNull();

        expect(expiredLatest.selectedSlot).toBeNull();
        expect(expiredRunOnce.selectedSlot).toBeNull();
        expect(mixed.selectedSlot).toBe("2026-06-01T11:58:00.000Z");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "D4-03: persists bounded <=32KB plain-Markdown job memory across restart and rejects overflows atomically",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const taskId = ScheduledTaskId.make("task:d4-03-memory");
        yield* seedScheduledTask({ taskId, enabled: true });

        const { hooks } = makeHooksRecorder();
        const initialMarkdown = "# Nightly Triage\n\n- Last check: green ✓ — no alerts\n";
        const initialBytes = utf8ByteLength(initialMarkdown);
        expect(initialBytes).toBeGreaterThan(initialMarkdown.length);

        const { emptyBefore, written } = yield* withFreshAutomation(
          sql,
          hooks,
          Effect.gen(function* () {
            const automation = yield* AutomationService.AutomationTriggerService;
            const before = yield* automation.readJobMemory({ taskId });
            const saved = yield* automation.writeJobMemory({
              taskId,
              contentMd: initialMarkdown,
            });
            return { emptyBefore: before, written: saved };
          }),
        );

        expect(emptyBefore.contentMd).toBe("");
        expect(emptyBefore.byteLen).toBe(0);
        expect(emptyBefore.maxBytes).toBe(PHASE2_JOB_MEMORY_MAX_BYTES);

        expect(written.taskId).toBe(taskId);
        expect(written.contentMd).toBe(initialMarkdown);
        expect(written.byteLen).toBe(initialBytes);
        expect(written.maxBytes).toBe(PHASE2_JOB_MEMORY_MAX_BYTES);

        const persistedRow = yield* sql<{
          readonly content_md: string;
          readonly byte_len: number;
        }>`
          SELECT content_md, byte_len FROM phase2_job_memories
          WHERE task_id = ${taskId}
        `;
        expect(persistedRow).toEqual([{ content_md: initialMarkdown, byte_len: initialBytes }]);

        const reloaded = yield* withFreshAutomation(
          sql,
          hooks,
          Effect.gen(function* () {
            const automation = yield* AutomationService.AutomationTriggerService;
            return yield* automation.readJobMemory({ taskId });
          }),
        );
        expect(reloaded.contentMd).toBe(initialMarkdown);
        expect(reloaded.byteLen).toBe(initialBytes);
        expect(reloaded.maxBytes).toBe(PHASE2_JOB_MEMORY_MAX_BYTES);

        const exactCapContent = "a".repeat(PHASE2_JOB_MEMORY_MAX_BYTES);
        const baselineMarkdown = "# Baseline\nPreserved across rejected writes.\n";
        const baselineBytes = utf8ByteLength(baselineMarkdown);
        const multiByteOverflow = "é".repeat(40);
        const multiByteOverflowBytes = utf8ByteLength(multiByteOverflow);
        expect(multiByteOverflow.length).toBe(40);
        expect(multiByteOverflowBytes).toBe(80);

        const { exactCapWritten, defaultOverflow, customOverflow, afterOverflows } =
          yield* withFreshAutomation(
            sql,
            hooks,
            Effect.gen(function* () {
              const automation = yield* AutomationService.AutomationTriggerService;
              const atCap = yield* automation.writeJobMemory({
                taskId,
                contentMd: exactCapContent,
              });
              yield* automation.writeJobMemory({
                taskId,
                contentMd: baselineMarkdown,
              });
              const overDefault = yield* Effect.result(
                automation.writeJobMemory({
                  taskId,
                  contentMd: "x".repeat(PHASE2_JOB_MEMORY_MAX_BYTES + 1),
                }),
              );
              const overCustom = yield* Effect.result(
                automation.writeJobMemory({
                  taskId,
                  contentMd: multiByteOverflow,
                  maxBytes: 64,
                }),
              );
              const after = yield* automation.readJobMemory({ taskId });
              return {
                exactCapWritten: atCap,
                defaultOverflow: overDefault,
                customOverflow: overCustom,
                afterOverflows: after,
              };
            }),
          );

        expect(exactCapWritten.byteLen).toBe(PHASE2_JOB_MEMORY_MAX_BYTES);

        assert(defaultOverflow._tag === "Failure");
        assert(defaultOverflow.failure._tag === "JobMemoryLimitError");
        expect(defaultOverflow.failure.taskId).toBe(taskId);
        expect(defaultOverflow.failure.byteLen).toBe(PHASE2_JOB_MEMORY_MAX_BYTES + 1);
        expect(defaultOverflow.failure.maxBytes).toBe(PHASE2_JOB_MEMORY_MAX_BYTES);

        assert(customOverflow._tag === "Failure");
        assert(customOverflow.failure._tag === "JobMemoryLimitError");
        expect(customOverflow.failure.taskId).toBe(taskId);
        expect(customOverflow.failure.byteLen).toBe(multiByteOverflowBytes);
        expect(customOverflow.failure.maxBytes).toBe(64);

        expect(afterOverflows.contentMd).toBe(baselineMarkdown);
        expect(afterOverflows.byteLen).toBe(baselineBytes);

        const persistedAfterRestart = yield* withFreshAutomation(
          sql,
          hooks,
          Effect.gen(function* () {
            const automation = yield* AutomationService.AutomationTriggerService;
            return yield* automation.readJobMemory({ taskId });
          }),
        );
        expect(persistedAfterRestart.contentMd).toBe(baselineMarkdown);
        expect(persistedAfterRestart.byteLen).toBe(baselineBytes);

        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name
        `;
        const tableNames = tables.map((row) => row.name);
        expect(
          tableNames.filter((name) => /memory_history|diff_history|bot_memory/i.test(name)),
        ).toEqual([]);
        expect(
          tableNames.filter((name) => name.startsWith("phase2_") && name.includes("memor")),
        ).toEqual(["phase2_job_memories"]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "D4-04: default-off unarmed and disabled tasks reject ingestEvent with AutomationDisabledError and 0 enqueues",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const missingTaskId = ScheduledTaskId.make("task:d4-04-missing");
        const disabledTaskId = ScheduledTaskId.make("task:d4-04-disabled");
        yield* seedScheduledTask({ taskId: disabledTaskId, enabled: false });

        const { enqueued, hooks } = makeHooksRecorder();
        const { missingResult, disabledResult } = yield* withFreshAutomation(
          sql,
          hooks,
          Effect.gen(function* () {
            const automation = yield* AutomationService.AutomationTriggerService;
            const missing = yield* Effect.result(
              automation.ingestEvent({
                taskId: missingTaskId,
                eventId: AutomationEventId.make("evt:d4-04-missing"),
                source: "git.push",
                occurredAt: DateTime.formatIso(BASE_TIME),
              }),
            );
            const disabled = yield* Effect.result(
              automation.ingestEvent({
                taskId: disabledTaskId,
                eventId: AutomationEventId.make("evt:d4-04-disabled"),
                source: "git.push",
                occurredAt: DateTime.formatIso(BASE_TIME),
              }),
            );
            return { missingResult: missing, disabledResult: disabled };
          }),
        );

        assert(missingResult._tag === "Failure");
        assert(missingResult.failure._tag === "AutomationDisabledError");
        expect(missingResult.failure.taskId).toBe(missingTaskId);

        assert(disabledResult._tag === "Failure");
        assert(disabledResult.failure._tag === "AutomationDisabledError");
        expect(disabledResult.failure.taskId).toBe(disabledTaskId);

        expect(enqueued).toHaveLength(0);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "D4-04: one-click disableAutomation cancels pending rows, persists enabled=0, and blocks events across restart",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const taskId = ScheduledTaskId.make("task:d4-04-one-click");
        yield* seedScheduledTask({ taskId, enabled: true });

        const { enqueued, hooks } = makeHooksRecorder();

        const { firstIngest, secondIngest, disabled, enqueuedAtDisable, afterDisable } =
          yield* withFreshAutomation(
            sql,
            hooks,
            Effect.gen(function* () {
              const automation = yield* AutomationService.AutomationTriggerService;
              const first = yield* automation.ingestEvent({
                taskId,
                eventId: AutomationEventId.make("evt:d4-04-armed-1"),
                source: "alert.disk",
                coalesceKey: "alerts:disk",
                occurredAt: DateTime.formatIso(yield* DateTime.now),
              });
              yield* TestClock.adjust("1 second");
              const second = yield* automation.ingestEvent({
                taskId,
                eventId: AutomationEventId.make("evt:d4-04-armed-2"),
                source: "alert.disk",
                coalesceKey: "alerts:disk",
                occurredAt: DateTime.formatIso(yield* DateTime.now),
              });
              const disableResult = yield* automation.disableAutomation({
                taskId,
                reason: "operator one-click disable",
              });
              const enqueuedCountAtDisable = enqueued.length;
              yield* TestClock.adjust("1 second");
              const blocked = yield* Effect.result(
                automation.ingestEvent({
                  taskId,
                  eventId: AutomationEventId.make("evt:d4-04-after-disable"),
                  source: "alert.disk",
                  occurredAt: DateTime.formatIso(yield* DateTime.now),
                }),
              );
              return {
                firstIngest: first,
                secondIngest: second,
                disabled: disableResult,
                enqueuedAtDisable: enqueuedCountAtDisable,
                afterDisable: blocked,
              };
            }),
          );

        expect(firstIngest.taskId).toBe(taskId);
        expect(secondIngest.outcome).toBe("COALESCED");
        expect(disabled.taskId).toBe(taskId);
        expect(disabled.enabled).toBe(false);
        expect(disabled.cancelledPendingCount).toBeGreaterThanOrEqual(1);

        assert(afterDisable._tag === "Failure");
        assert(afterDisable.failure._tag === "AutomationDisabledError");
        expect(afterDisable.failure.taskId).toBe(taskId);
        expect(enqueued).toHaveLength(enqueuedAtDisable);

        const taskRows = yield* sql<{ readonly enabled: number }>`
          SELECT enabled FROM scheduled_tasks WHERE task_id = ${taskId}
        `;
        expect(taskRows).toEqual([{ enabled: 0 }]);

        yield* TestClock.adjust("5 seconds");
        const afterRestart = yield* withFreshAutomation(
          sql,
          hooks,
          Effect.gen(function* () {
            const automation = yield* AutomationService.AutomationTriggerService;
            return yield* Effect.result(
              automation.ingestEvent({
                taskId,
                eventId: AutomationEventId.make("evt:d4-04-after-restart"),
                source: "alert.disk",
                occurredAt: DateTime.formatIso(yield* DateTime.now),
              }),
            );
          }),
        );

        assert(afterRestart._tag === "Failure");
        assert(afterRestart.failure._tag === "AutomationDisabledError");
        expect(afterRestart.failure.taskId).toBe(taskId);
        expect(enqueued).toHaveLength(enqueuedAtDisable);

        const taskRowsAfterRestart = yield* sql<{ readonly enabled: number }>`
          SELECT enabled FROM scheduled_tasks WHERE task_id = ${taskId}
        `;
        expect(taskRowsAfterRestart).toEqual([{ enabled: 0 }]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
