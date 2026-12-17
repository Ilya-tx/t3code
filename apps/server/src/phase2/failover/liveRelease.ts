import {
  AccountHandleId,
  type FailoverStatusInput,
  isProviderNativeSubagentThread,
  type ProviderDriverKind,
  type SwitchHumanAccountInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isActiveRun } from "../../orchestration-v2/CommandPolicy.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as FailoverService from "./service.ts";

interface CapturedLiveFailoverDeps {
  readonly orchestrator: Option.Option<Orchestrator.OrchestratorV2["Service"]>;
  readonly serverSettings: Option.Option<ServerSettings.ServerSettingsService["Service"]>;
  readonly providerInstances: Option.Option<
    ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]
  >;
}

export const captureLiveFailoverDeps: Effect.Effect<CapturedLiveFailoverDeps> = Effect.all({
  orchestrator: Effect.serviceOption(Orchestrator.OrchestratorV2),
  serverSettings: Effect.serviceOption(ServerSettings.ServerSettingsService),
  providerInstances: Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry),
});

const resolveLiveFailoverDeps = Effect.fn("Phase2Failover.resolveLiveDeps")(function* (
  captured: CapturedLiveFailoverDeps,
) {
  const orchestrator = Option.orElse(
    yield* Effect.serviceOption(Orchestrator.OrchestratorV2),
    () => captured.orchestrator,
  );
  const serverSettings = Option.orElse(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
    () => captured.serverSettings,
  );
  const providerInstances = Option.orElse(
    yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry),
    () => captured.providerInstances,
  );
  return { orchestrator, serverSettings, providerInstances };
});

const readAccountThread = Effect.fn("Phase2Failover.readAccountThread")(function* (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
) {
  const { thread, runs, runtimeRequests } = yield* orchestrator.getThreadRecords(
    threadId,
    ["runs", "runtimeRequests"],
    {
      runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
      runtimeRequestStatuses: ["pending"],
    },
  );
  return {
    projectId: thread.projectId,
    modelSelection: thread.modelSelection,
    providerInstanceId: thread.providerInstanceId,
    isEligible:
      thread.id === threadId &&
      thread.deletedAt === null &&
      thread.archivedAt === null &&
      !isProviderNativeSubagentThread(thread) &&
      (thread.handoff === undefined || thread.handoff.state === "failed"),
    isIdle:
      !Orchestrator.threadHasUnfinishedWork({ runs, runtimeRequests }) &&
      thread.limitRecovery == null,
    activeRunId: runs.findLast(isActiveRun)?.id ?? null,
  };
});

const makeReleaseRuntime = (
  deps: CapturedLiveFailoverDeps,
): FailoverService.LiveHumanAccountReleaseRuntime | undefined => {
  if (Option.isNone(deps.orchestrator) || Option.isNone(deps.serverSettings)) {
    return undefined;
  }

  const orchestrator = deps.orchestrator.value;
  const withOrchestratorThreadLock = orchestrator.withThreadLock;
  if (withOrchestratorThreadLock === undefined) return undefined;
  const serverSettings = deps.serverSettings.value;
  const providerInstances = Option.getOrUndefined(deps.providerInstances);

  return {
    withThreadLock: (threadId, run) =>
      withOrchestratorThreadLock(threadId, (locked) =>
        run({
          getThreadState: readAccountThread(orchestrator, threadId).pipe(
            Effect.orElseSucceed(() => undefined),
          ),
          getProviderInstanceInfo: locked.getProviderInstanceInfo,
          setModelSelection: (input) =>
            locked.setModelSelection(input).pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("phase2.failover.live-release-model-dispatch-failed", {
                      threadId,
                      commandName: input.commandName,
                      failureKind: Cause.hasDies(cause) ? "defect" : "failure",
                    }).pipe(Effect.as(false)),
              ),
            ),
        }),
      ),
    getServerSettings: serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
    ...(providerInstances === undefined
      ? {}
      : {
          hasLiveProviderInstances: providerInstances.listInstances.pipe(
            Effect.map((instances) => instances.length > 0),
          ),
          getLiveProviderInstance: Effect.fn("Phase2Failover.getLiveProviderInstance")(
            function* (instanceId) {
              const instance = yield* providerInstances.getInstance(instanceId);
              if (instance === undefined) return undefined;
              const snapshot = yield* instance.snapshot.getSnapshot.pipe(
                Effect.map((snap) => ({
                  driver: snap.driver,
                  enabled: snap.enabled,
                  installed: snap.installed,
                  authStatus: snap.auth.status,
                  ...(snap.availability === undefined ? {} : { availability: snap.availability }),
                  models: snap.models,
                  ...(snap.modelsIncomplete === undefined
                    ? {}
                    : { modelsIncomplete: snap.modelsIncomplete }),
                })),
                Effect.orElseSucceed(() => undefined),
              );
              return {
                driverKind: instance.driverKind,
                enabled: instance.enabled,
                snapshot,
              };
            },
          ),
        }),
  };
};

export const getLiveStatus = Effect.fn("Phase2Failover.getLiveStatus")(function* (
  failover: FailoverService.AccountFailoverService["Service"],
  input: FailoverStatusInput,
  captured: CapturedLiveFailoverDeps,
) {
  const stored = yield* failover.getStatus(input);
  const status = {
    ...stored,
    canSwitchAccount: false,
    rotatedFromRunId: stored.state === "ROTATED" ? stored.activeRunId : null,
  };
  const deps = yield* resolveLiveFailoverDeps(captured);
  if (Option.isNone(deps.orchestrator)) {
    return status;
  }

  const records = yield* readAccountThread(deps.orchestrator.value, input.threadId).pipe(
    Effect.option,
  );
  if (Option.isNone(records)) return { ...status, activeRunId: null };
  const thread = records.value;
  const threadInstanceId = thread.modelSelection.instanceId;
  let threadDriver: ProviderDriverKind | undefined;
  if (Option.isSome(deps.providerInstances)) {
    const liveInstance = yield* deps.providerInstances.value.getInstance(threadInstanceId);
    threadDriver = liveInstance?.driverKind;
  }
  if (threadDriver === undefined && Option.isSome(deps.serverSettings)) {
    const settings = yield* deps.serverSettings.value.getSettings.pipe(Effect.option);
    if (
      Option.isSome(settings) &&
      Object.hasOwn(settings.value.providerInstances, threadInstanceId)
    ) {
      threadDriver = settings.value.providerInstances[threadInstanceId]?.driver;
    }
  }
  if (
    threadDriver === undefined &&
    status.activeHandleId !== null &&
    AccountHandleId.make(threadInstanceId) === status.activeHandleId
  ) {
    threadDriver = input.providerDriver;
  }

  if (threadDriver !== input.providerDriver) {
    return { ...status, activeRunId: null };
  }

  return {
    ...status,
    activeRunId: thread.activeRunId,
    canSwitchAccount:
      thread.isEligible &&
      thread.isIdle &&
      thread.providerInstanceId === threadInstanceId &&
      deps.orchestrator.value.withThreadLock !== undefined &&
      Option.isSome(deps.serverSettings) &&
      (status.activeHandleId === null ||
        status.activeHandleId === AccountHandleId.make(threadInstanceId)),
  };
});

export const releaseLiveHumanAccount = Effect.fn("Phase2Failover.releaseLiveHumanAccount")(
  function* (
    failover: FailoverService.AccountFailoverService["Service"],
    input: SwitchHumanAccountInput,
    captured: CapturedLiveFailoverDeps,
  ) {
    const deps = yield* resolveLiveFailoverDeps(captured);
    return yield* failover.releaseHumanAccount(input, makeReleaseRuntime(deps));
  },
);
