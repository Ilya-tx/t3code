import { AccountHandleId } from "@t3tools/contracts/phase2/failover";
import { CommandId, MessageId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as FailoverService from "./service.ts";

/** A waiting thread is looked at again this often: another account can be signed in or freed. */
const RECHECK_MS = 60_000;

const affectsLimit = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated";

/**
 * Moves a thread that auto-resume is waiting on to another ready account of the same provider.
 * Upstream's recovery worker decides which threads wait and resumes them on their own account at
 * its reset; this only ever gets there sooner, through the same continuation command.
 */
const makeSweep = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const failover = yield* FailoverService.AccountFailoverService;
  const due = failover.limitDue;
  /** When a run may be tried again, so a refused continuation is not sent on every tick. */
  const retryAtMs = new Map<RunId, number>();

  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
      affectsLimit(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));

  const isReady = Effect.fnUntraced(function* (
    instance: ProviderInstance,
    thread: OrchestrationV2AppThread,
  ) {
    const enabled = yield* threads.isProviderInstanceEnabledForProject({
      projectId: thread.projectId,
      instanceId: instance.instanceId,
    });
    if (!enabled) return false;
    const snapshot = yield* instance.snapshot.getSnapshot;
    return (
      snapshot.enabled &&
      snapshot.installed &&
      snapshot.availability !== "unavailable" &&
      snapshot.auth.status !== "unauthenticated" &&
      (snapshot.models.length === 0 ||
        snapshot.modelsIncomplete === true ||
        snapshot.models.some((model) => model.slug === thread.modelSelection.model))
    );
  });

  const resume = (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly limitedRunId: RunId;
    readonly target: ProviderInstanceId;
    readonly messageId: MessageId;
    readonly nowMs: number;
  }) => {
    const requestId = input.thread.limitRecovery?.requestId;
    retryAtMs.set(input.limitedRunId, input.nowMs + RECHECK_MS);
    return threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${input.messageId}:${input.nowMs}`),
      messageId: input.messageId,
      threadId: input.thread.id,
      modelSelection: { ...input.thread.modelSelection, instanceId: input.target },
      usageLimitContinuationOfRunId: input.limitedRunId,
      ...(requestId === undefined ? {} : { usageLimitRecoveryRequestId: requestId }),
      text: "Continue where you left off.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    });
  };

  /** Switched threads whose continuation a restart dropped before the provider read it. */
  const droppedContinuations = (now: DateTime.Utc) =>
    sql<{ readonly thread_id: string }>`
      SELECT thread.thread_id
      FROM phase2_account_epochs AS binding
      INNER JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = binding.thread_id
        AND thread.provider_instance_id = binding.active_handle_id
      INNER JOIN orchestration_v2_projection_runs AS limited
        ON limited.run_id = binding.active_run_id
      WHERE thread.deleted_at IS NULL
        AND thread.archived_at IS NULL
        AND json_extract(thread.payload_json, '$.settledOverride') IS NOT 'settled'
        AND json_extract(thread.payload_json, '$.limitRecovery.runId') = binding.active_run_id
        AND json_extract(thread.payload_json, '$.limitRecovery.autoResume') = 1
        AND (
          json_extract(thread.payload_json, '$.snoozedUntil') IS NULL
          OR julianday(json_extract(thread.payload_json, '$.snoozedUntil')) <= julianday(${DateTime.formatIso(now)})
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS later
          WHERE later.thread_id = thread.thread_id
            AND later.ordinal > limited.ordinal
            AND NOT (
              later.status = 'cancelled'
              AND json_extract(later.payload_json, '$.startedAt') IS NULL
            )
        )
    `;

  return Effect.fn("LimitFailover.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    let wakeAtMs = Infinity;
    if ((yield* settings.getSettings).autoResumeLimitedThreads) {
      for (const [runId, atMs] of retryAtMs) if (atMs <= nowMs) retryAtMs.delete(runId);

      for (const { thread_id } of yield* droppedContinuations(now)) {
        const thread = yield* projections.getThread(ThreadId.make(thread_id));
        const recovery = thread.limitRecovery;
        if (recovery == null) continue;
        const retryAt = retryAtMs.get(recovery.runId);
        wakeAtMs = Math.min(wakeAtMs, retryAt ?? nowMs + RECHECK_MS);
        if (retryAt !== undefined) continue;
        yield* resume({
          thread,
          limitedRunId: recovery.runId,
          target: thread.providerInstanceId,
          messageId: MessageId.make(
            `limit-resume:${thread.id}:${recovery.runId}:${recovery.requestId ?? nowMs}`,
          ),
          nowMs,
        }).pipe(logFailure(thread.id));
      }

      // Without the two settings this lists only threads already waiting to resume.
      const waiting = yield* projections.getLimitRecoveryCandidates({
        now,
        includePendingResumes: true,
        autoResume: false,
        snooze: false,
      });
      for (const candidate of waiting) {
        const recovery = candidate.limitRecovery;
        const resetMs = Date.parse(recovery?.resetAt ?? "");
        // At the reset the account works again, and upstream resumes the thread on it.
        if (recovery == null || recovery.runId !== candidate.latestRunId || !(resetMs > nowMs)) {
          continue;
        }
        wakeAtMs = Math.min(wakeAtMs, nowMs + RECHECK_MS);
        yield* Effect.gen(function* () {
          const instances = yield* providerInstances.listInstances;
          const current = instances.find(
            (instance) => instance.instanceId === candidate.providerInstanceId,
          );
          if (current === undefined) return;
          const others = instances.filter(
            (instance) =>
              instance.enabled &&
              instance.driverKind === current.driverKind &&
              instance.instanceId !== current.instanceId,
          );
          if (others.length === 0) return;
          yield* failover.recordCooldown({
            handleId: AccountHandleId.make(current.instanceId),
            providerDriver: current.driverKind,
            resetsAt: recovery.resetAt,
          });
          const thread = yield* projections.getThread(candidate.id);
          const binding = yield* failover.getBinding(thread.id);
          const snoozedByUser =
            recovery.snooze !== true &&
            thread.snoozedUntil != null &&
            DateTime.toEpochMillis(thread.snoozedUntil) > nowMs;
          if (
            binding?.pinned === true ||
            snoozedByUser ||
            retryAtMs.has(recovery.runId) ||
            isProviderNativeSubagentThread(thread) ||
            (thread.handoff !== undefined && thread.handoff.state !== "failed")
          ) {
            return;
          }
          const cooldowns = yield* failover.activeCooldowns(current.driverKind);
          const cooling = new Set<string>(cooldowns.map((cooldown) => cooldown.handleId));
          const target = yield* Effect.findFirst(others, (instance) =>
            cooling.has(instance.instanceId) ? Effect.succeed(false) : isReady(instance, thread),
          );
          if (target._tag === "None") {
            const otherIds = new Set<string>(others.map((instance) => instance.instanceId));
            const next = cooldowns.find((cooldown) => otherIds.has(cooldown.handleId));
            if (next?.resetsAt != null) wakeAtMs = Math.min(wakeAtMs, Date.parse(next.resetsAt));
            return;
          }
          yield* resume({
            thread,
            limitedRunId: recovery.runId,
            target: target.value.instanceId,
            // The client reads the limited run and the epoch back out of this id.
            messageId: MessageId.make(
              `failover-resume:${thread.id}:${recovery.runId}:${(binding?.accountEpoch ?? 0) + 1}`,
            ),
            nowMs,
          });
        }).pipe(logFailure(candidate.id));
      }
    }
    yield* due.record(readVersion, wakeAtMs, nowMs);
  });
});

const logFailure = (threadId: ThreadId) =>
  Effect.catchCause((cause) =>
    Effect.logWarning("phase2.failover.limit-rotation-failed", { threadId, cause }),
  );

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-failover", sweep());
  }),
);
