import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  formatModelSelectionEffort,
  readSelectedEffortValue,
} from "@t3tools/client-runtime/state/thread-execution";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import {
  frontDoorTag,
  isFrontDoor,
  moveFrontDoor,
  projectJob,
  type SeatJob,
  seatThread,
  type SeatThread,
} from "../components/agentChat/agentSeats.logic";
import { getTriggerDisplayModelName } from "../components/chat/providerIconUtils";
import { toastManager } from "../components/ui/toast";
import { readThreadShells, useProjects, useQuietThreadShells } from "./entities";
import { useEnvironmentProviders, useEnvironments } from "./environments";
import { useEnvironmentsWithScope } from "./session";
import { threadEnvironment } from "./threads";
import { useOrchestrationCommand } from "./use-orchestration-command";

/** Every thread on every connected machine, as the seat map reads them. */
export function useSeatThreads(): ReadonlyArray<SeatThread> {
  const shells = useQuietThreadShells();
  const providers = useEnvironmentProviders();
  const projects = useProjects();
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}\u0000${project.id}`, project]),
  );
  return shells.flatMap((shell) => {
    const instanceId = shell.runtime?.providerInstanceId ?? shell.modelSelection.instanceId;
    const provider = providers
      .get(shell.environmentId)
      ?.find((entry) => entry.instanceId === instanceId);
    const model = provider?.models.find((entry) => entry.slug === shell.modelSelection.model);
    const project = projectByKey.get(`${shell.environmentId}\u0000${shell.projectId}`);
    const job: SeatJob = shell.group
      ? { key: `group:${shell.group.id}`, label: shell.group.name }
      : project
        ? projectJob(project)
        : { key: `project:${shell.projectId}`, label: "" };
    return (
      seatThread(shell, {
        job,
        model: model
          ? getTriggerDisplayModelName(model, provider?.driver)
          : shell.modelSelection.model.trim(),
        effort:
          formatModelSelectionEffort(shell.modelSelection, provider?.models) ??
          readSelectedEffortValue(shell.modelSelection),
      }) ?? []
    );
  });
}

/** Machines whose threads this client may mark. */
export function useFrontDoorEnvironments() {
  return useEnvironmentsWithScope(useEnvironments().environments, AuthOrchestrationOperateScope);
}

/** Unmarks every front door there is, then marks this one; null only unmarks. */
export function useSetFrontDoor() {
  const gt = useGT();
  const m = useMessages();
  const setTag = useOrchestrationCommand(threadEnvironment.setTag, {
    label: "agent map front door",
    reportFailure: false,
  });
  return async (next: Pick<SeatThread, "environmentId" | "threadId"> | null) => {
    const failed = await moveFrontDoor(
      readThreadShells()
        .filter(isFrontDoor)
        .map((shell) => ({ environmentId: shell.environmentId, threadId: shell.id })),
      next,
      async ({ environmentId, threadId }, tagged) => {
        const result = await setTag({
          environmentId,
          input: { threadId, tag: frontDoorTag(threadId), tagged },
        });
        return result._tag === "Failure" ? result : null;
      },
    );
    if (failed) {
      toastManager.add({
        type: "error",
        title: gt`The front door could not be changed`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(failed), m) ??
          gt`Check the connection and try again.`,
      });
    }
  };
}
