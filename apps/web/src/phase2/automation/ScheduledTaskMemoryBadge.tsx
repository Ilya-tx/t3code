import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { JobMemorySpec, ReadJobMemoryInput } from "@t3tools/contracts/phase2/automation";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { formatBytes } from "../../lib/formatBytes";
import type { Phase2Command } from "../phase2UiState";

export interface JobMemoryCommands {
  readonly readJobMemory: Phase2Command<ReadJobMemoryInput, JobMemorySpec>;
}

/** A listed task's memory badge for its own row. */
export function ScheduledTaskMemoryBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly task: Pick<ScheduledTask, "id">;
  readonly commands: JobMemoryCommands;
}) {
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
  readonly readJobMemory: JobMemoryCommands["readJobMemory"];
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
  readonly readJobMemory: JobMemoryCommands["readJobMemory"];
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
