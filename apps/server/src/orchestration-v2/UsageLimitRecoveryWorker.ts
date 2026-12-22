import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  AccountHandleId,
  CommandId,
  MessageId,
  ProviderInstanceId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as FailoverService from "../phase2/failover/service.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const layerFailover = yield* Effect.serviceOption(FailoverService.AccountFailoverService);
  const due = DueHint.make();
  const tryFailoverCandidate = Effect.fn("UsageLimitRecoveryWorker.tryFailoverCandidate")(
    function* (thread: ProjectionStore.ProjectionLimitRecoveryCandidate) {
      if (thread.latestRunId === null) return false;
      const failover = Option.orElse(
        yield* Effect.serviceOption(FailoverService.AccountFailoverService),
        () => layerFailover,
      );
      if (Option.isNone(failover)) return false;
      const binding = yield* failover.value.getThreadBinding(thread.id);
      if (
        binding === undefined ||
        binding.activeHandleId === null ||
        binding.accountEpoch < binding.humanFloorEpoch ||
        binding.activeHandleId !== AccountHandleId.make(thread.providerInstanceId)
      ) {
        return false;
      }
      const shell = yield* projections.getThreadShell(thread.id);
      if (shell === null) return false;
      const allowedHandleIds = yield* Effect.filter(binding.poolHandleIds, (handleId) =>
        threads.isProviderInstanceEnabledForProject({
          projectId: shell.projectId,
          instanceId: ProviderInstanceId.make(handleId),
        }),
      );
      const scopedBinding = yield* failover.value.getThreadBinding(thread.id, {
        allowedHandleIds,
      });
      if (
        scopedBinding === undefined ||
        scopedBinding.activeHandleId === null ||
        scopedBinding.nextReadyHandleId === null ||
        !scopedBinding.hasSecondaryReady ||
        scopedBinding.accountEpoch < scopedBinding.humanFloorEpoch ||
        scopedBinding.activeHandleId !== AccountHandleId.make(thread.providerInstanceId)
      ) {
        return false;
      }
      const rotated = yield* failover.value
        .failoverBetweenTurns({
          threadId: thread.id,
          runId: thread.latestRunId,
          providerDriver: scopedBinding.providerDriver,
          failedHandleId: scopedBinding.activeHandleId,
          expectedEpoch: scopedBinding.accountEpoch,
          resetsAt: thread.usageLimitResetAt ?? null,
          allowedHandleIds,
        })
        .pipe(
          Effect.catchTags({
            FailoverExhaustedError: () => Effect.undefined,
            HumanFloorBlockedError: () => Effect.undefined,
            StaleAccountFencedError: () => Effect.undefined,
          }),
        );
      if (rotated === undefined || rotated.state !== "ROTATED" || rotated.activeHandleId === null) {
        return false;
      }
      const nextModelSelection = {
        ...shell.modelSelection,
        instanceId: ProviderInstanceId.make(rotated.activeHandleId),
      };
      const switchIdentity = `${thread.id}:${thread.latestRunId}:${rotated.accountEpoch}`;
      yield* threads.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`failover-switch:${switchIdentity}`),
        threadId: thread.id,
        modelSelection: nextModelSelection,
      });
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`failover-resume:${switchIdentity}`),
        messageId: MessageId.make(`failover-resume:${switchIdentity}`),
        threadId: thread.id,
        modelSelection: nextModelSelection,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });
      return true;
    },
  );
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    let acted = false;
    for (const thread of candidates) {
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (yield* tryFailoverCandidate(thread)) {
          return;
        }
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
