import {
  AutomationDisabledError,
  type AutomationEventId,
  type AutomationTriggerError,
  type DisableAutomationInput,
  type DisableAutomationResult,
  type EvaluateMissedRunsInput,
  type EvaluateMissedRunsResult,
  type IngestAutomationEventInput,
  type IngestAutomationEventResult,
  type IsoDateTime,
  JobMemoryLimitError,
  type JobMemorySpec,
  PHASE2_JOB_MEMORY_MAX_BYTES,
  type ReadJobMemoryInput,
  type ScheduledTaskId,
  type WriteJobMemoryInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { AutomationTestHooks } from "./testHooks.ts";

const DEFAULT_DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_COALESCE_WINDOW_MS = 60_000;
const MAX_TRACKED_TRIGGER_CONTEXTS = 500;
const textEncoder = new TextEncoder();

export interface AutomationTriggerContext {
  readonly taskId: ScheduledTaskId;
  readonly eventId: AutomationEventId;
  readonly source: string;
  readonly occurredAt: IsoDateTime;
  readonly coalesceKey?: string | undefined;
  readonly payloadSummary?: string | undefined;
  readonly recordedAt: IsoDateTime;
}

export class AutomationTriggerService extends Context.Service<
  AutomationTriggerService,
  {
    readonly ingestEvent: (
      input: IngestAutomationEventInput,
    ) => Effect.Effect<IngestAutomationEventResult, AutomationTriggerError>;
    readonly evaluateMissedRuns: (
      input: EvaluateMissedRunsInput,
    ) => Effect.Effect<EvaluateMissedRunsResult, AutomationTriggerError>;
    readonly readJobMemory: (
      input: ReadJobMemoryInput,
    ) => Effect.Effect<JobMemorySpec, AutomationTriggerError>;
    readonly writeJobMemory: (
      input: WriteJobMemoryInput,
    ) => Effect.Effect<JobMemorySpec, AutomationTriggerError>;
    readonly disableAutomation: (
      input: DisableAutomationInput,
    ) => Effect.Effect<DisableAutomationResult, AutomationTriggerError>;
    readonly getLatestTriggerContext: (input: {
      readonly taskId: ScheduledTaskId;
    }) => Effect.Effect<AutomationTriggerContext | null>;
  }
>()("t3/phase2/automation/service/AutomationTriggerService") {}

function resolveDedupeTtlMs(scheduleJson: string): number {
  try {
    const parsed: unknown = JSON.parse(scheduleJson);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "dedupeTtlSeconds" in parsed &&
      typeof parsed.dedupeTtlSeconds === "number" &&
      Number.isFinite(parsed.dedupeTtlSeconds) &&
      parsed.dedupeTtlSeconds > 0
    ) {
      return Math.floor(parsed.dedupeTtlSeconds * 1000);
    }
  } catch {
    // Ignore malformed schedule metadata and use the default retention window.
  }
  return DEFAULT_DEDUPE_TTL_MS;
}

function resolveCoalesceWindowMs(scheduleJson: string, dedupeTtlMs: number): number {
  try {
    const parsed: unknown = JSON.parse(scheduleJson);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "coalesceWindowSeconds" in parsed &&
      typeof parsed.coalesceWindowSeconds === "number" &&
      Number.isFinite(parsed.coalesceWindowSeconds) &&
      parsed.coalesceWindowSeconds >= 0
    ) {
      return Math.min(Math.floor(parsed.coalesceWindowSeconds * 1000), dedupeTtlMs);
    }
  } catch {
    // Ignore malformed schedule metadata and use the default burst coalesce window.
  }
  return Math.min(DEFAULT_COALESCE_WINDOW_MS, dedupeTtlMs);
}

function deterministicSpreadDelayMs(taskId: string, spreadMs: number): number {
  if (spreadMs <= 0) return 0;
  let hash = 0x811c9dc5;
  for (let index = 0; index < taskId.length; index += 1) {
    hash ^= taskId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % (spreadMs + 1);
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const hooks = yield* Effect.serviceOption(AutomationTestHooks);
  // Serialize SQLite write transactions so concurrent event ingests cannot race BEGIN/INSERT.
  const writeLock = yield* Semaphore.make(1);
  const triggerContexts = yield* Ref.make(new Map<ScheduledTaskId, AutomationTriggerContext>());

  const recordTriggerContext = (context: AutomationTriggerContext) =>
    Ref.modify(triggerContexts, (current) => {
      const previous = current.get(context.taskId);
      const next = new Map(current);
      next.delete(context.taskId);
      next.set(context.taskId, context);
      while (next.size > MAX_TRACKED_TRIGGER_CONTEXTS) {
        const oldestKey = next.keys().next().value;
        if (oldestKey === undefined) break;
        next.delete(oldestKey);
      }
      return [previous, next] as const;
    });

  const rollbackTriggerContext = (
    taskId: ScheduledTaskId,
    eventId: AutomationEventId,
    previous: AutomationTriggerContext | undefined,
  ) =>
    Ref.update(triggerContexts, (current) => {
      if (current.get(taskId)?.eventId !== eventId) return current;
      const next = new Map(current);
      if (previous === undefined) {
        next.delete(taskId);
      } else {
        next.set(taskId, previous);
      }
      return next;
    });

  const ingestEvent = Effect.fn("Phase2Automation.ingestEvent")(function* (
    input: IngestAutomationEventInput,
  ) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);

    const outcome = yield* writeLock.withPermits(1)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const taskRows = yield* sql<{
              readonly enabled: number;
              readonly schedule_json: string;
            }>`
              SELECT enabled, schedule_json
              FROM scheduled_tasks
              WHERE task_id = ${input.taskId}
              LIMIT 1
            `;
            const task = taskRows[0];
            if (task === undefined || task.enabled !== 1) {
              return yield* new AutomationDisabledError({ taskId: input.taskId });
            }

            yield* sql`
              DELETE FROM phase2_event_dedupe
              WHERE expires_at <= ${nowIso}
            `;

            const existingEvent = yield* sql<{ readonly event_id: string }>`
              SELECT event_id
              FROM phase2_event_dedupe
              WHERE task_id = ${input.taskId} AND event_id = ${input.eventId}
              LIMIT 1
            `;
            if (existingEvent.length > 0) {
              return "DEDUPED" as const;
            }

            const dedupeTtlMs = resolveDedupeTtlMs(task.schedule_json);
            const coalesceWindowMs = resolveCoalesceWindowMs(task.schedule_json, dedupeTtlMs);
            const expiresAtIso = DateTime.formatIso(DateTime.addDuration(now, dedupeTtlMs));
            const coalesceKey = input.coalesceKey ?? null;

            if (coalesceKey !== null) {
              const activeCoalesce = yield* sql<{
                readonly event_id: string;
                readonly expires_at: string;
              }>`
                SELECT event_id, expires_at
                FROM phase2_event_dedupe
                WHERE task_id = ${input.taskId}
                  AND coalesce_key = ${coalesceKey}
                  AND state IN ('ENQUEUED', 'PENDING')
                  AND expires_at > ${nowIso}
                ORDER BY expires_at DESC
                LIMIT 1
              `;
              const activeRow = activeCoalesce[0];
              if (activeRow !== undefined) {
                const enqueuedAtMs = Date.parse(activeRow.expires_at) - dedupeTtlMs;
                const withinCoalesceWindow =
                  coalesceWindowMs > 0 &&
                  Number.isFinite(enqueuedAtMs) &&
                  nowMs < enqueuedAtMs + coalesceWindowMs;
                if (withinCoalesceWindow) {
                  yield* sql`
                    INSERT OR IGNORE INTO phase2_event_dedupe (
                      task_id, event_id, coalesce_key, state, expires_at
                    )
                    VALUES (
                      ${input.taskId}, ${input.eventId}, ${coalesceKey}, 'COALESCED', ${expiresAtIso}
                    )
                  `;
                  return "COALESCED" as const;
                }
                yield* sql`
                  UPDATE phase2_event_dedupe
                  SET state = 'COALESCE_EXPIRED'
                  WHERE task_id = ${input.taskId}
                    AND coalesce_key = ${coalesceKey}
                    AND state IN ('ENQUEUED', 'PENDING')
                `;
              }
            }

            const inserted = yield* sql<{ readonly event_id: string }>`
              INSERT OR IGNORE INTO phase2_event_dedupe (
                task_id, event_id, coalesce_key, state, expires_at
              )
              VALUES (
                ${input.taskId}, ${input.eventId}, ${coalesceKey}, 'ENQUEUED', ${expiresAtIso}
              )
              RETURNING event_id
            `;
            return inserted.length === 0
              ? ("DEDUPED" as const)
              : ("ENQUEUED_SUPERVISED_TASK" as const);
          }),
        )
        .pipe(Effect.catchTags({ SqlError: Effect.die })),
    );

    if (outcome === "ENQUEUED_SUPERVISED_TASK") {
      const nextContext: AutomationTriggerContext = {
        taskId: input.taskId,
        eventId: input.eventId,
        source: input.source,
        occurredAt: input.occurredAt,
        ...(input.coalesceKey === undefined ? {} : { coalesceKey: input.coalesceKey }),
        ...(input.payloadSummary === undefined ? {} : { payloadSummary: input.payloadSummary }),
        recordedAt: nowIso,
      };
      const previousContext = yield* recordTriggerContext(nextContext);
      if (Option.isSome(hooks) && hooks.value.onEnqueueSupervisedTask !== undefined) {
        yield* hooks.value.onEnqueueSupervisedTask(input);
      } else {
        const scheduledTasks = yield* Effect.serviceOption(
          ScheduledTaskService.ScheduledTaskService,
        );
        if (Option.isSome(scheduledTasks)) {
          yield* Effect.logInfo("Phase2Automation dispatching supervised task", {
            taskId: input.taskId,
            eventId: input.eventId,
            source: input.source,
            hasPayloadSummary: input.payloadSummary !== undefined,
            payloadSummaryBytes:
              input.payloadSummary === undefined
                ? 0
                : textEncoder.encode(input.payloadSummary).byteLength,
          });
          yield* scheduledTasks.value.runNow({ id: input.taskId }).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                // Roll back the ENQUEUED claim and trigger context so failed dispatches neither drop nor leak stale context.
                yield* rollbackTriggerContext(input.taskId, input.eventId, previousContext);
                yield* writeLock.withPermits(1)(
                  sql`
                    DELETE FROM phase2_event_dedupe
                    WHERE task_id = ${input.taskId}
                      AND event_id = ${input.eventId}
                      AND state = 'ENQUEUED'
                  `.pipe(Effect.catchTags({ SqlError: Effect.die })),
                );
                yield* Effect.logWarning("Phase2Automation supervised task dispatch failed", {
                  taskId: input.taskId,
                  eventId: input.eventId,
                  source: input.source,
                  reason: error.message,
                });
                return yield* new AutomationDisabledError({ taskId: input.taskId });
              }),
            ),
          );
        }
      }
    }

    return {
      taskId: input.taskId,
      eventId: input.eventId,
      outcome,
    };
  });

  const evaluateMissedRuns = Effect.fn("Phase2Automation.evaluateMissedRuns")(function* (
    input: EvaluateMissedRunsInput,
  ) {
    yield* Effect.void;
    const nowMs = Date.parse(input.now);
    const eligible = input.scheduledSlots
      .map((iso) => ({ iso, ms: Date.parse(iso) }))
      .filter(
        ({ ms }) =>
          Number.isFinite(ms) &&
          Number.isFinite(nowMs) &&
          ms <= nowMs &&
          nowMs - ms <= input.policy.graceMs,
      )
      .toSorted((left, right) => left.ms - right.ms);

    const coalescedCount = eligible.length;
    let selectedSlot: IsoDateTime | null = null;
    if (coalescedCount > 0 && input.policy.coalescePolicy !== "skip") {
      selectedSlot =
        input.policy.coalescePolicy === "latest"
          ? eligible[coalescedCount - 1]!.iso
          : eligible[0]!.iso;
    }

    return {
      taskId: input.taskId,
      coalescedCount,
      selectedSlot,
      spreadDelayMs: deterministicSpreadDelayMs(input.taskId, input.policy.spreadMs),
    };
  });

  const readJobMemory = Effect.fn("Phase2Automation.readJobMemory")(function* (
    input: ReadJobMemoryInput,
  ) {
    const rows = yield* sql<{
      readonly content_md: string;
      readonly byte_len: number;
      readonly updated_at: IsoDateTime;
    }>`
      SELECT content_md, byte_len, updated_at
      FROM phase2_job_memories
      WHERE task_id = ${input.taskId}
      LIMIT 1
    `.pipe(Effect.catchTags({ SqlError: Effect.die }));

    const row = rows[0];
    if (row === undefined) {
      return {
        taskId: input.taskId,
        contentMd: "",
        byteLen: 0,
        maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      };
    }

    return {
      taskId: input.taskId,
      contentMd: row.content_md,
      byteLen: row.byte_len,
      maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
      updatedAt: row.updated_at,
    };
  });

  const writeJobMemory = Effect.fn("Phase2Automation.writeJobMemory")(function* (
    input: WriteJobMemoryInput,
  ) {
    const maxBytes = Math.min(
      input.maxBytes ?? PHASE2_JOB_MEMORY_MAX_BYTES,
      PHASE2_JOB_MEMORY_MAX_BYTES,
    );
    const byteLen = textEncoder.encode(input.contentMd).byteLength;
    if (byteLen > maxBytes || maxBytes < 1) {
      return yield* new JobMemoryLimitError({
        taskId: input.taskId,
        byteLen,
        maxBytes: Math.max(0, maxBytes),
      });
    }

    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* writeLock.withPermits(1)(
      sql
        .withTransaction(
          sql`
            INSERT INTO phase2_job_memories (task_id, content_md, byte_len, updated_at)
            VALUES (${input.taskId}, ${input.contentMd}, ${byteLen}, ${updatedAt})
            ON CONFLICT(task_id) DO UPDATE SET
              content_md = excluded.content_md,
              byte_len = excluded.byte_len,
              updated_at = excluded.updated_at
          `,
        )
        .pipe(Effect.catchTags({ SqlError: Effect.die })),
    );

    return {
      taskId: input.taskId,
      contentMd: input.contentMd,
      byteLen,
      maxBytes,
      updatedAt,
    };
  });

  const disableAutomation = Effect.fn("Phase2Automation.disableAutomation")(function* (
    input: DisableAutomationInput,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const scheduledTasks = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
    const cancelledPendingCount = yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        if (Option.isSome(scheduledTasks)) {
          // Call setEnabled before forcing enabled=0 in SQL so ScheduledTaskService emits notifyChanged.
          yield* scheduledTasks.value.setEnabled({ id: input.taskId, enabled: false }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Phase2Automation disable setEnabled broadcast failed", {
                taskId: input.taskId,
                reason: error.message,
              }),
            ),
          );
        }
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                UPDATE scheduled_tasks
                SET enabled = 0, next_run_at = NULL, updated_at = ${nowIso}
                WHERE task_id = ${input.taskId}
              `;
              const cancelled = yield* sql<{ readonly event_id: string }>`
                UPDATE phase2_event_dedupe
                SET state = 'CANCELLED'
                WHERE task_id = ${input.taskId} AND state IN ('ENQUEUED', 'PENDING')
                RETURNING event_id
              `;
              return cancelled.length;
            }),
          )
          .pipe(Effect.catchTags({ SqlError: Effect.die }));
      }),
    );

    return {
      taskId: input.taskId,
      enabled: false as const,
      cancelledPendingCount,
    };
  });

  const getLatestTriggerContext = Effect.fn("Phase2Automation.getLatestTriggerContext")(
    function* (input: { readonly taskId: ScheduledTaskId }) {
      const map = yield* Ref.get(triggerContexts);
      return map.get(input.taskId) ?? null;
    },
  );

  return AutomationTriggerService.of({
    ingestEvent,
    evaluateMissedRuns,
    readJobMemory,
    writeJobMemory,
    disableAutomation,
    getLatestTriggerContext,
  });
});

export const layer = Layer.effect(AutomationTriggerService, make);
