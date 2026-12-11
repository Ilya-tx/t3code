import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  formatModelSelectionEffort,
  readSelectedEffortValue,
} from "@t3tools/client-runtime/state/thread-execution";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { projectSlugOf } from "../components/agentChat/agentChat.logic";
import {
  frontDoorTag,
  isFrontDoor,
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
    // One repository open on two machines is one job.
    const job: SeatJob = shell.group
      ? { key: `group:${shell.group.id}`, label: shell.group.name }
      : project
        ? { key: `project:${projectSlugOf(project) || project.id}`, label: project.title }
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

/** Marks one thread as the front door and unmarks any other; null only unmarks. */
export function useSetFrontDoor() {
  const gt = useGT();
  const m = useMessages();
  const setTag = useOrchestrationCommand(threadEnvironment.setTag, {
    label: "agent map front door",
    reportFailure: false,
  });
  return async (next: Pick<SeatThread, "environmentId" | "threadId"> | null) => {
    const mark = (thread: Pick<SeatThread, "environmentId" | "threadId">, tagged: boolean) =>
      setTag({
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId, tag: frontDoorTag(thread.threadId), tagged },
      });
    const others = readThreadShells().filter(
      (shell) =>
        isFrontDoor(shell) &&
        !(shell.environmentId === next?.environmentId && shell.id === next.threadId),
    );
    const marked = next === null ? [] : [await mark(next, true)];
    // A mark that did not land leaves the old front door in place.
    const results = marked.some((result) => result._tag === "Failure")
      ? marked
      : await Promise.all(
          others.map((shell) =>
            mark({ environmentId: shell.environmentId, threadId: shell.id }, false),
          ),
        );
    const failed = results.find((result) => result._tag === "Failure");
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
