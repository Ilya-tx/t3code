import type {
  EvaluateMissedRunsInput,
  EvaluateMissedRunsResult,
} from "@t3tools/contracts/phase2/automation";
import type { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  type ScheduledTaskSchedule,
} from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const MAX_MISSED_RUN_SLOTS = 256;
const FIXED_TIME_LOOKBACK_BUFFER_WEEKS = 3;
const MAX_FIXED_TIME_SCAN = MAX_MISSED_RUN_SLOTS + 64;
// Covers the 5s scheduler tick plus minor jitter so normal on-time runs bypass missed-run handling.
export const NORMAL_DUE_TOLERANCE_MS = 6_000;

type NonWebhookScheduledTaskSchedule = Exclude<ScheduledTaskSchedule, { readonly type: "webhook" }>;

export function parseTimeOfDay(value: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function effectiveIntervalMs(everyMs: number): number {
  return Math.max(everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS);
}

export function nextScheduledRunAt(
  schedule: ScheduledTaskSchedule,
  from: DateTime.DateTime,
  intervalDueAt?: DateTime.DateTime,
): DateTime.DateTime | null {
  if (schedule.type === "webhook") return null;
  if (schedule.type === "once") {
    const runAt = DateTime.make(schedule.runAt);
    return Option.isSome(runAt) &&
      DateTime.toEpochMillis(runAt.value) > DateTime.toEpochMillis(from)
      ? runAt.value
      : null;
  }
  if (schedule.type === "interval") {
    // Intervals advance elapsed time, including across daylight-saving changes.
    const interval = effectiveIntervalMs(schedule.everyMs);
    if (intervalDueAt === undefined) return DateTime.addDuration(from, interval);
    // Count from the slot that was due, so a late poll or a slow dispatch does not push
    // every later occurrence back; slots that already passed are skipped.
    const elapsed = DateTime.toEpochMillis(from) - DateTime.toEpochMillis(intervalDueAt);
    if (elapsed < 0) return intervalDueAt;
    return DateTime.addDuration(from, interval - (elapsed % interval));
  }

  const time = parseTimeOfDay(schedule.timeOfDay);
  if (time === null) return null;
  const weekdays =
    schedule.weekdays && schedule.weekdays.length > 0 ? new Set(schedule.weekdays) : null;
  const fromWeekday = DateTime.toParts(from).weekDay;
  for (let offset = -1; offset <= 7; offset += 1) {
    if (weekdays !== null && !weekdays.has((fromWeekday + offset + 7) % 7)) continue;
    // Set day and time together so the zone resolves once, for the final wall time: an
    // intermediate time in a DST gap could shift the weekday, and keeping the offset of
    // `from` would pick the repeated fall-back hour twice.
    const candidate = DateTime.mutate(from, (date) => {
      date.setUTCDate(date.getUTCDate() + offset);
      date.setUTCHours(time.hour, time.minute, 0, 0);
    });
    if (DateTime.toEpochMillis(candidate) <= DateTime.toEpochMillis(from)) continue;
    return candidate;
  }
  return null;
}

const HALF_DAY_MS = 12 * 60 * MINUTE_MS;
// The widest gap between two zones, from UTC-12 to UTC+14.
const MAX_ZONE_SHIFT_MS = 26 * 60 * MINUTE_MS;

/**
 * Where a fixed-time slot saved in another time zone belongs in the zone of `now`: the
 * scheduled time nearest to it, so the runs before and after stay about half a day away or
 * more. Null when the slot already fits this zone, or when it should stand because the
 * nearest time has passed or is another occurrence.
 */
export function rezonedFixedTimeSlot(
  schedule: ScheduledTaskSchedule,
  slot: DateTime.DateTime,
  now: DateTime.Zoned,
): DateTime.DateTime | null {
  if (schedule.type !== "fixed_time") return null;
  const slotMs = DateTime.toEpochMillis(slot);
  const nearest = nextScheduledRunAt(
    schedule,
    DateTime.setZone(DateTime.makeUnsafe(slotMs - HALF_DAY_MS), now.zone),
  );
  if (nearest === null) return null;
  const nearestMs = DateTime.toEpochMillis(nearest);
  return nearestMs !== slotMs &&
    nearestMs > DateTime.toEpochMillis(now) &&
    nearestMs - slotMs <= MAX_ZONE_SHIFT_MS
    ? nearest
    : null;
}

function weekdayKey(weekdays: ReadonlyArray<number> | undefined): string {
  const unique = [...new Set(weekdays ?? [])].toSorted((x, y) => x - y);
  if (unique.length === 0 || unique.length === 7) return "daily";
  return unique.join(",");
}

export function isSameSchedule(a: ScheduledTaskSchedule, b: ScheduledTaskSchedule): boolean {
  if (a.type === "interval") {
    return (
      b.type === "interval" && effectiveIntervalMs(a.everyMs) === effectiveIntervalMs(b.everyMs)
    );
  }
  if (a.type === "webhook") return b.type === "webhook";
  if (a.type === "once") return b.type === "once" && Date.parse(a.runAt) === Date.parse(b.runAt);
  if (b.type !== "fixed_time") return false;
  // Compare parsed times so padded-hour edits do not reschedule pending runs.
  const aTime = parseTimeOfDay(a.timeOfDay);
  const bTime = parseTimeOfDay(b.timeOfDay);
  return (
    aTime !== null &&
    bTime !== null &&
    aTime.hour === bTime.hour &&
    aTime.minute === bTime.minute &&
    weekdayKey(a.weekdays) === weekdayKey(b.weekdays)
  );
}

const MISSED_FIXED_TIME_GRACE_MS = 10 * MINUTE_MS;

export function isMissedFixedTimeRun(
  schedule: ScheduledTaskSchedule,
  dueAt: DateTime.DateTime,
  now: DateTime.DateTime,
): boolean {
  if (schedule.type !== "fixed_time") return false;
  return DateTime.toEpochMillis(now) - DateTime.toEpochMillis(dueAt) > MISSED_FIXED_TIME_GRACE_MS;
}

/**
 * The fixed-time slot that `now` is no more than the grace period past, if any. A server
 * back after missing one slot can still be on time for a later one.
 */
export function currentFixedTimeSlot(
  schedule: ScheduledTaskSchedule,
  now: DateTime.DateTime,
  graceMs = MISSED_FIXED_TIME_GRACE_MS,
): DateTime.DateTime | null {
  if (schedule.type !== "fixed_time") return null;
  const effectiveGraceMs = Number.isFinite(graceMs) ? Math.max(0, graceMs) : 0;
  const nowMs = DateTime.toEpochMillis(now);
  if (!Number.isFinite(nowMs)) return null;
  // A fixed-time schedule recurs at least once every 7 days, so the latest slot <= now
  // always falls within the last 8 days (even across DST transitions).
  const lookbackMs = Math.min(effectiveGraceMs, 8 * DAY_MS);
  let cursor = nextScheduledRunAt(
    schedule,
    DateTime.subtract(now, { milliseconds: lookbackMs + 1 }),
  );
  let latest: DateTime.DateTime | null = null;
  for (let steps = 0; steps < 16 && cursor !== null; steps += 1) {
    const cursorMs = DateTime.toEpochMillis(cursor);
    if (cursorMs > nowMs) break;
    if (nowMs - cursorMs <= effectiveGraceMs) {
      latest = cursor;
    }
    const next = nextScheduledRunAt(schedule, cursor);
    if (next === null || DateTime.toEpochMillis(next) <= cursorMs) break;
    cursor = next;
  }
  return latest;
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

/** Bounded list of overdue occurrences up to `now`, keeping the newest 256 slots. */
export function computeMissedSlots(input: {
  readonly schedule: NonWebhookScheduledTaskSchedule;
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
    const stepMs = effectiveIntervalMs(input.schedule.everyMs);
    const totalSlots = Math.floor((nowMs - dueAtMs) / stepMs) + 1;
    const startIndex = Math.max(0, totalSlots - MAX_MISSED_RUN_SLOTS);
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
    Math.ceil(MAX_MISSED_RUN_SLOTS / slotsPerWeek) + FIXED_TIME_LOOKBACK_BUFFER_WEEKS;
  const windowStartMs = nowMs - lookbackWeeks * 7 * DAY_MS;
  const nowZoned = DateTime.setZone(input.now, DateTime.zoneMakeLocal());
  const earliestRelevantMs = Math.max(
    dueAtMs,
    nowMs - Math.max(input.graceMs, NORMAL_DUE_TOLERANCE_MS),
    windowStartMs,
  );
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
  return slots.length > MAX_MISSED_RUN_SLOTS
    ? slots.slice(slots.length - MAX_MISSED_RUN_SLOTS)
    : slots;
}

export function evaluateMissedRunSlots(input: EvaluateMissedRunsInput): EvaluateMissedRunsResult {
  const nowMs = Date.parse(input.now);
  const eligible = input.scheduledSlots
    .map((slotIso) => ({ iso: slotIso, ms: Date.parse(slotIso) }))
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
    selectedSlot = eligible[coalescedCount - 1]?.iso ?? null;
  }

  return {
    taskId: input.taskId,
    coalescedCount,
    selectedSlot,
    spreadDelayMs: deterministicSpreadDelayMs(input.taskId, input.policy.spreadMs),
  };
}

export function isNormalDueRun(
  dueAt: DateTime.DateTime,
  now: DateTime.DateTime,
  scheduledSlots?: ReadonlyArray<IsoDateTime>,
): boolean {
  const latenessMs = DateTime.toEpochMillis(now) - DateTime.toEpochMillis(dueAt);
  if (!Number.isFinite(latenessMs) || latenessMs < 0 || latenessMs > NORMAL_DUE_TOLERANCE_MS) {
    return false;
  }
  return scheduledSlots === undefined || scheduledSlots.length === 1;
}
