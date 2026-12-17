import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  JobMemorySpec,
  ScheduledTask,
  ScheduledTaskId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useContext, useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { formatBytes } from "../../lib/formatBytes";
import {
  phase2AutomationEventsAtom,
  type Phase2Command,
  type Phase2ReadJobMemoryInput,
} from "../phase2UiState";

export interface TriggerBadgeCommands {
  readonly readJobMemory: Phase2Command<Phase2ReadJobMemoryInput, JobMemorySpec>;
}

export function TriggerBadgeSlot(props: {
  readonly environmentIds: readonly EnvironmentId[];
  readonly commands: TriggerBadgeCommands;
}) {
  const gt = useGT();
  const triggers = useAtomValue(phase2AutomationEventsAtom).filter((trigger) =>
    props.environmentIds.includes(trigger.environmentId),
  );
  if (triggers.length === 0) return null;

  // Badges only: the host task row's Switch stays the one-click disable.
  return (
    <ul className="space-y-1 px-3 sm:px-4">
      {triggers.map((trigger) => (
        <li
          key={`${trigger.environmentId}:${trigger.kind === "event" ? trigger.rule.taskId : trigger.taskId}`}
          className="flex min-w-0 items-center gap-2 text-sm"
        >
          <span className="min-w-0 truncate">{trigger.taskTitle}</span>
          <Badge variant="outline">
            {trigger.kind === "event" ? (
              gt`On ${{ event: trigger.rule.source }}`
            ) : (
              <T>Trigger unavailable</T>
            )}
          </Badge>
          {trigger.kind === "event" ? (
            <JobMemoryBadge
              environmentId={trigger.environmentId}
              taskId={trigger.rule.taskId}
              readJobMemory={props.commands.readJobMemory}
            />
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** A listed webhook task's memory badge for its own row; other schedules render nothing. */
export function ScheduledTaskMemoryBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly task: Pick<ScheduledTask, "id" | "schedule">;
  readonly commands: TriggerBadgeCommands;
}) {
  if (props.task.schedule.type !== "webhook") return null;
  return (
    <JobMemoryBadge
      environmentId={props.environmentId}
      taskId={props.task.id}
      readJobMemory={props.commands.readJobMemory}
    />
  );
}

/** What the task remembers between runs; hidden while empty, unreadable or not permitted. */
function JobMemoryBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly taskId: ScheduledTaskId;
  readonly readJobMemory: TriggerBadgeCommands["readJobMemory"];
}) {
  const allowed = useAtomValue(props.readJobMemory.permissionAtom(props.environmentId));
  // Remount per environment and grant so no read outlives the scope that answered it.
  return allowed ? (
    <PermittedJobMemoryBadge key={`${props.environmentId}:${props.taskId}`} {...props} />
  ) : null;
}

function PermittedJobMemoryBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly taskId: ScheduledTaskId;
  readonly readJobMemory: TriggerBadgeCommands["readJobMemory"];
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [memory, setMemory] = useState<JobMemorySpec | null>(null);
  const { environmentId, taskId, readJobMemory } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the task's memory from the external automation RPC
  useEffect(() => {
    const controller = new AbortController();
    void runAtomCommand(
      registry,
      readJobMemory,
      // The badge shows only sizes, so the task's memory text never crosses the wire.
      { environmentId, input: { taskId, metadataOnly: true } },
      { signal: controller.signal, reportFailure: false },
    ).then((result) => {
      if (!controller.signal.aborted && AsyncResult.isSuccess(result)) setMemory(result.value);
    });
    return () => controller.abort();
  }, [environmentId, readJobMemory, registry, taskId]);

  if (memory === null || memory.taskId !== taskId || memory.byteLen === 0) return null;
  return (
    <Badge variant="outline">
      {gt`Memory ${{ used: formatBytes(memory.byteLen) }} of ${{ max: formatBytes(memory.maxBytes) }}`}
    </Badge>
  );
}
