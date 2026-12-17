import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";

export function createPhase2FailoverCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    getStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:failover:get-status",
      tag: WS_METHODS.phase2FailoverGetStatus,
    }),
    switchHumanAccount: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:failover:switch-human-account",
      tag: WS_METHODS.phase2FailoverSwitchHumanAccount,
    }),
  };
}
