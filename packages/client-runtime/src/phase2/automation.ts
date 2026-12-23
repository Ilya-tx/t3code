import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";

export function createPhase2AutomationCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    ingestEvent: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:automation:ingest-event",
      tag: WS_METHODS.phase2AutomationIngestEvent,
    }),
    readJobMemory: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:automation:read-job-memory",
      tag: WS_METHODS.phase2AutomationReadJobMemory,
    }),
    writeJobMemory: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:automation:write-job-memory",
      tag: WS_METHODS.phase2AutomationWriteJobMemory,
    }),
    disable: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:automation:disable",
      tag: WS_METHODS.phase2AutomationDisable,
    }),
  };
}
