import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ScheduledTaskId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

export const PHASE2_JOB_MEMORY_MAX_BYTES = 32_768;

export const AutomationEventId = TrimmedNonEmptyString.pipe(Schema.brand("AutomationEventId"));
export type AutomationEventId = typeof AutomationEventId.Type;

export const AutomationTriggerState = Schema.Literals([
  "DISABLED",
  "ARMED",
  "EVENT_INGEST",
  "DEDUPED",
  "COALESCED",
  "ENQUEUED_SUPERVISED_TASK",
]);
export type AutomationTriggerState = typeof AutomationTriggerState.Type;

export const MissedRunCoalescePolicy = Schema.Literals(["skip", "latest", "run_once"]);
export type MissedRunCoalescePolicy = typeof MissedRunCoalescePolicy.Type;

export const MissedRunPolicy = Schema.Struct({
  graceMs: NonNegativeInt,
  spreadMs: NonNegativeInt,
  coalescePolicy: MissedRunCoalescePolicy,
});
export type MissedRunPolicy = typeof MissedRunPolicy.Type;

export const EventTriggerRule = Schema.Struct({
  taskId: ScheduledTaskId,
  source: TrimmedNonEmptyString,
  filter: Schema.optionalKey(TrimmedNonEmptyString),
  coalesceWindowSeconds: NonNegativeInt,
  dedupeTtlSeconds: NonNegativeInt,
  missedRunPolicy: MissedRunPolicy,
  enabled: Schema.Boolean,
});
export type EventTriggerRule = typeof EventTriggerRule.Type;

export const JobMemorySpec = Schema.Struct({
  taskId: ScheduledTaskId,
  contentMd: Schema.String,
  byteLen: NonNegativeInt,
  maxBytes: NonNegativeInt,
  updatedAt: IsoDateTime,
});
export type JobMemorySpec = typeof JobMemorySpec.Type;

export const IngestAutomationEventInput = Schema.Struct({
  taskId: ScheduledTaskId,
  eventId: AutomationEventId,
  source: TrimmedNonEmptyString,
  coalesceKey: Schema.optionalKey(TrimmedNonEmptyString),
  occurredAt: IsoDateTime,
  payloadSummary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
});
export type IngestAutomationEventInput = typeof IngestAutomationEventInput.Type;

export const IngestAutomationEventResult = Schema.Struct({
  taskId: ScheduledTaskId,
  eventId: AutomationEventId,
  outcome: Schema.Literals(["DEDUPED", "COALESCED", "ENQUEUED_SUPERVISED_TASK"]),
});
export type IngestAutomationEventResult = typeof IngestAutomationEventResult.Type;

export const EvaluateMissedRunsInput = Schema.Struct({
  taskId: ScheduledTaskId,
  now: IsoDateTime,
  scheduledSlots: Schema.Array(IsoDateTime),
  policy: MissedRunPolicy,
});
export type EvaluateMissedRunsInput = typeof EvaluateMissedRunsInput.Type;

export const EvaluateMissedRunsResult = Schema.Struct({
  taskId: ScheduledTaskId,
  coalescedCount: NonNegativeInt,
  selectedSlot: Schema.NullOr(IsoDateTime),
  spreadDelayMs: NonNegativeInt,
});
export type EvaluateMissedRunsResult = typeof EvaluateMissedRunsResult.Type;

export const ReadJobMemoryInput = Schema.Struct({
  taskId: ScheduledTaskId,
  metadataOnly: Schema.optionalKey(Schema.Boolean),
});
export type ReadJobMemoryInput = typeof ReadJobMemoryInput.Type;

export const WriteJobMemoryInput = Schema.Struct({
  taskId: ScheduledTaskId,
  contentMd: Schema.String,
  maxBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PHASE2_JOB_MEMORY_MAX_BYTES })),
  ),
});
export type WriteJobMemoryInput = typeof WriteJobMemoryInput.Type;

export const DisableAutomationInput = Schema.Struct({
  taskId: ScheduledTaskId,
  reason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type DisableAutomationInput = typeof DisableAutomationInput.Type;

export const DisableAutomationResult = Schema.Struct({
  taskId: ScheduledTaskId,
  enabled: Schema.Literal(false),
  cancelledPendingCount: NonNegativeInt,
});
export type DisableAutomationResult = typeof DisableAutomationResult.Type;

export class DuplicateEventError extends Schema.TaggedError<DuplicateEventError>()(
  "DuplicateEventError",
  {
    taskId: ScheduledTaskId,
    eventId: AutomationEventId,
  },
) {
  override get message(): string {
    return `Automation event ${this.eventId} was already ingested for task ${this.taskId}.`;
  }
}

export class JobMemoryLimitError extends Schema.TaggedError<JobMemoryLimitError>()(
  "JobMemoryLimitError",
  {
    taskId: ScheduledTaskId,
    byteLen: NonNegativeInt,
    maxBytes: NonNegativeInt,
  },
) {
  override get message(): string {
    return `Job memory for task ${this.taskId} exceeds limit (${this.byteLen} > ${this.maxBytes} bytes).`;
  }
}

export class AutomationDisabledError extends Schema.TaggedError<AutomationDisabledError>()(
  "AutomationDisabledError",
  {
    taskId: ScheduledTaskId,
  },
) {
  override get message(): string {
    return `Automation task ${this.taskId} is disabled.`;
  }
}

export const AutomationTriggerError = Schema.Union([
  DuplicateEventError,
  JobMemoryLimitError,
  AutomationDisabledError,
]);
export type AutomationTriggerError = typeof AutomationTriggerError.Type;
