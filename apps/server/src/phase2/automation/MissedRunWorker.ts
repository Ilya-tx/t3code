import {
  AutomationEventId,
  type IsoDateTime,
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  MissedRunPolicy,
  type ScheduledTaskId,
  ScheduledTaskSchedule,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { nextScheduledRunAt } from "../../scheduledTasks/Schedule.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as AutomationService from "./service.ts";

const MAX_MISSED_SLOTS = 256;
const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_TIME_LOOKBACK_BUFFER_WEEKS = 3;
const MAX_FIXED_TIME_SCAN = MAX_MISSED_SLOTS + 64;
const MISSED_RUN_SOURCE = "scheduler.missed_run";

const decodeMissedRunPolicy = Schema.decodeUnknownOption(MissedRunPolicy);
const decodeSchedule = Schema.decodeUnknownOption(ScheduledTaskSchedule);

type NonWebhookSchedule = Exclude<ScheduledTaskSchedule, { readonly type: "webhook" }>;

function parseOptedInSchedule(
  scheduleJson: string,
): { readonly schedule: NonWebhookSchedule; readonly policy: MissedRunPolicy } | null {
  try {
    const parsed: unknown = JSON.parse(scheduleJson);
    if (typeof parsed !== "object" || parsed === null || !("missedRunPolicy" in parsed)) {
      return null;
    }
    const policy = decodeMissedRunPolicy(parsed.missedRunPolicy);
    if (Option.isNone(policy)) {
      return null;
    }
    const schedule = decodeSchedule(parsed);
    if (Option.isNone(schedule) || schedule.value.type === "webhook") {
      return null;
    }
    return { schedule: schedule.value, policy: policy.value };
  } catch {
    return null;
  }
}

function computeMissedSlots(input: {
  readonly schedule: NonWebhookSchedule;
  readonly dueAt: DateTime.DateTime;
  readonly now: DateTime.DateTime;
  readonly graceMs: number;
}): ReadonlyArray<IsoDateTime> {
  const dueAtMs = DateTime.toEpochMillis(input.dueAt);
  const nowMs = DateTime.toEpochMillis(input.now);
  if (!Number.isFinite(dueAtMs) || !Number.isFinite(nowMs) || dueAtMs > nowMs) {
    return [];
  }

  if (input.schedule.type === "once") {
    return [DateTime.formatIso(DateTime.toUtc(input.dueAt))];
  }

  if (input.schedule.type === "interval") {
    const stepMs = Math.max(input.schedule.everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS);
    const totalSlots = Math.floor((nowMs - dueAtMs) / stepMs) + 1;
    const startIndex = Math.max(0, totalSlots - MAX_MISSED_SLOTS);
    const slots: Array<IsoDateTime> = [];
    for (let index = startIndex; index < totalSlots; index += 1) {
      slots.push(DateTime.formatIso(DateTime.makeUnsafe(dueAtMs + index * stepMs)));
    }
    return slots;
  }

  const uniqueWeekdays =
    input.schedule.weekdays && input.schedule.weekdays.length > 0
      ? new Set(input.schedule.weekdays)
      : null;
  const slotsPerWeek = uniqueWeekdays === null ? 7 : uniqueWeekdays.size;
  const lookbackWeeks =
    Math.ceil(MAX_MISSED_SLOTS / slotsPerWeek) + FIXED_TIME_LOOKBACK_BUFFER_WEEKS;
  const windowStartMs = nowMs - lookbackWeeks * 7 * DAY_MS;
  const nowZoned = DateTime.setZone(input.now, DateTime.zoneMakeLocal());
  const earliestRelevantMs = Math.max(dueAtMs, nowMs - input.graceMs, windowStartMs);
  let cursor: DateTime.DateTime | null =
    dueAtMs >= earliestRelevantMs
      ? DateTime.setZone(input.dueAt, nowZoned.zone)
      : nextScheduledRunAt(
          input.schedule,
          DateTime.setZone(DateTime.makeUnsafe(earliestRelevantMs - 1), nowZoned.zone),
        );
  const slots: Array<IsoDateTime> = [];
  let steps = 0;
  while (
    cursor !== null &&
    DateTime.toEpochMillis(cursor) <= nowMs &&
    steps < MAX_FIXED_TIME_SCAN
  ) {
    slots.push(DateTime.formatIso(DateTime.toUtc(cursor)));
    steps += 1;
    const next = nextScheduledRunAt(input.schedule, cursor);
    if (next === null || DateTime.toEpochMillis(next) <= DateTime.toEpochMillis(cursor)) {
      break;
    }
    cursor = next;
  }
  return slots.length > MAX_MISSED_SLOTS ? slots.slice(slots.length - MAX_MISSED_SLOTS) : slots;
}

const makeSweep = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const automationOption = yield* Effect.serviceOption(AutomationService.AutomationTriggerService);
  if (Option.isNone(automationOption)) {
    return null;
  }
  const automation = automationOption.value;
  const scheduledTasksOption = yield* Effect.serviceOption(
    ScheduledTaskService.ScheduledTaskService,
  );
  const workerScope = yield* Effect.scope;
  const pendingDispatches = yield* Ref.make(new Set<ScheduledTaskId>());

  const dispatchMissedRun = Effect.fn("Phase2AutomationMissedRunWorker.dispatch")(
    function* (input: {
      readonly taskId: ScheduledTaskId;
      readonly selectedSlot: IsoDateTime;
      readonly coalescedCount: number;
      readonly expectedNextRunAt: string;
      readonly expectedScheduleJson: string;
    }) {
      const dispatchedAtIso = DateTime.formatIso(yield* DateTime.now);
      const currentRows = yield* sql<{
        readonly enabled: number;
        readonly schedule_json: string;
        readonly next_run_at: string | null;
        readonly last_run_status: string;
      }>`
        SELECT enabled, schedule_json, next_run_at, last_run_status
        FROM scheduled_tasks
        WHERE task_id = ${input.taskId}
        LIMIT 1
      `;
      const current = currentRows[0];
      const parsedCurrent =
        current === undefined ? null : parseOptedInSchedule(current.schedule_json);
      const ageMs = Date.parse(dispatchedAtIso) - Date.parse(input.selectedSlot);
      const stillEligible =
        current !== undefined &&
        current.enabled === 1 &&
        current.next_run_at !== null &&
        current.next_run_at === input.expectedNextRunAt &&
        current.next_run_at <= dispatchedAtIso &&
        current.last_run_status !== "running" &&
        current.schedule_json === input.expectedScheduleJson &&
        parsedCurrent !== null &&
        ageMs >= 0 &&
        ageMs <= parsedCurrent.policy.graceMs &&
        parsedCurrent.policy.coalescePolicy !== "skip";
      if (!stillEligible) {
        return;
      }

      const eventId = AutomationEventId.make(`missed:${input.taskId}:${input.selectedSlot}`);
      const ingest = automation.ingestEvent({
        taskId: input.taskId,
        eventId,
        source: MISSED_RUN_SOURCE,
        occurredAt: dispatchedAtIso,
        payloadSummary: `Coalesced ${input.coalescedCount} missed run(s); selected slot ${input.selectedSlot}.`,
      });
      const withScheduledTasks = Option.isSome(scheduledTasksOption)
        ? Effect.provideService(
            ingest,
            ScheduledTaskService.ScheduledTaskService,
            scheduledTasksOption.value,
          )
        : ingest;
      yield* withScheduledTasks;
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("phase2.automation.missed-runs.dispatch-failed", {
              taskId: input.taskId,
              eventId: AutomationEventId.make(`missed:${input.taskId}:${input.selectedSlot}`),
              cause,
            }),
        ),
      ),
  );

  return Effect.fn("Phase2AutomationMissedRunWorker.sweep", { attributes: routineSpan })(
    function* () {
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const rows = yield* sql<{
        readonly task_id: ScheduledTaskId;
        readonly schedule_json: string;
        readonly next_run_at: string;
      }>`
        SELECT task_id, schedule_json, next_run_at
        FROM scheduled_tasks
        WHERE enabled = 1
          AND next_run_at IS NOT NULL
          AND next_run_at <= ${nowIso}
          AND last_run_status <> 'running'
        ORDER BY next_run_at ASC, task_id ASC
      `;

      for (const row of rows) {
        const parsed = parseOptedInSchedule(row.schedule_json);
        if (parsed === null) continue;
        const dueAt = DateTime.make(row.next_run_at);
        if (Option.isNone(dueAt)) continue;
        const scheduledSlots = computeMissedSlots({
          schedule: parsed.schedule,
          dueAt: dueAt.value,
          now,
          graceMs: parsed.policy.graceMs,
        });
        if (scheduledSlots.length === 0) continue;

        const evaluation = yield* automation.evaluateMissedRuns({
          taskId: row.task_id,
          now: nowIso,
          scheduledSlots,
          policy: parsed.policy,
        });
        if (evaluation.selectedSlot === null) continue;

        const selectedSlot = evaluation.selectedSlot;
        if (evaluation.spreadDelayMs <= 0) {
          yield* dispatchMissedRun({
            taskId: row.task_id,
            selectedSlot,
            coalescedCount: evaluation.coalescedCount,
            expectedNextRunAt: row.next_run_at,
            expectedScheduleJson: row.schedule_json,
          });
          continue;
        }

        const eventId = AutomationEventId.make(`missed:${row.task_id}:${selectedSlot}`);
        const alreadyRecorded = yield* sql<{ readonly event_id: string }>`
          SELECT event_id
          FROM phase2_event_dedupe
          WHERE task_id = ${row.task_id}
            AND event_id = ${eventId}
            AND expires_at > ${nowIso}
          LIMIT 1
        `;
        if (alreadyRecorded.length > 0) continue;

        const claimed = yield* Ref.modify(pendingDispatches, (current) => {
          if (current.has(row.task_id)) return [false, current] as const;
          const next = new Set(current);
          next.add(row.task_id);
          return [true, next] as const;
        });
        if (!claimed) continue;

        yield* Effect.sleep(Duration.millis(evaluation.spreadDelayMs)).pipe(
          Effect.andThen(
            dispatchMissedRun({
              taskId: row.task_id,
              selectedSlot,
              coalescedCount: evaluation.coalescedCount,
              expectedNextRunAt: row.next_run_at,
              expectedScheduleJson: row.schedule_json,
            }),
          ),
          Effect.ensuring(
            Ref.update(pendingDispatches, (current) => {
              const next = new Set(current);
              next.delete(row.task_id);
              return next;
            }),
          ),
          Effect.forkIn(workerScope, { startImmediately: true }),
        );
      }
    },
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    if (sweep === null) return;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("phase2.automation.missed-runs", sweep());
  }),
);
