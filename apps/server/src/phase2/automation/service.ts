import {
  AutomationDisabledError,
  type AutomationTriggerError,
  type DisableAutomationInput,
  type DisableAutomationResult,
  type EvaluateMissedRunsInput,
  type EvaluateMissedRunsResult,
  type IngestAutomationEventInput,
  type IngestAutomationEventResult,
  JobMemoryLimitError,
  type JobMemorySpec,
  PHASE2_JOB_MEMORY_MAX_BYTES,
  type ReadJobMemoryInput,
  type WriteJobMemoryInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
  }
>()("t3/phase2/automation/service/AutomationTriggerService") {}

// Default-off: no automation enqueues work until explicitly armed in Wave 1 Pod D.
const ingestEvent = Effect.fn("Phase2Automation.ingestEvent")(function* (
  input: IngestAutomationEventInput,
) {
  return yield* new AutomationDisabledError({ taskId: input.taskId });
});

const evaluateMissedRuns = Effect.fn("Phase2Automation.evaluateMissedRuns")(function* (
  input: EvaluateMissedRunsInput,
) {
  yield* Effect.void;
  return {
    taskId: input.taskId,
    coalescedCount: 0,
    selectedSlot: null,
    spreadDelayMs: 0,
  };
});

const readJobMemory = Effect.fn("Phase2Automation.readJobMemory")(function* (
  input: ReadJobMemoryInput,
) {
  return {
    taskId: input.taskId,
    contentMd: "",
    byteLen: 0,
    maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
    updatedAt: DateTime.formatIso(yield* DateTime.now),
  };
});

const writeJobMemory = Effect.fn("Phase2Automation.writeJobMemory")(function* (
  input: WriteJobMemoryInput,
) {
  const maxBytes = input.maxBytes ?? PHASE2_JOB_MEMORY_MAX_BYTES;
  const byteLen = Buffer.byteLength(input.contentMd, "utf8");
  if (byteLen > maxBytes) {
    return yield* new JobMemoryLimitError({
      taskId: input.taskId,
      byteLen,
      maxBytes,
    });
  }
  return {
    taskId: input.taskId,
    contentMd: input.contentMd,
    byteLen,
    maxBytes,
    updatedAt: DateTime.formatIso(yield* DateTime.now),
  };
});

const disableAutomation = Effect.fn("Phase2Automation.disableAutomation")(function* (
  input: DisableAutomationInput,
) {
  yield* Effect.void;
  return {
    taskId: input.taskId,
    enabled: false as const,
    cancelledPendingCount: 0,
  };
});

export const layer = Layer.succeed(
  AutomationTriggerService,
  AutomationTriggerService.of({
    ingestEvent,
    evaluateMissedRuns,
    readJobMemory,
    writeJobMemory,
    disableAutomation,
  }),
);
