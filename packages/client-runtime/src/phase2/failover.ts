import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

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
    setPin: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:failover:set-pin",
      tag: WS_METHODS.phase2FailoverSetPin,
    }),
  };
}
