import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";

export function createPhase2SearchCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    queryScoped: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:search:query-scoped",
      tag: WS_METHODS.phase2SearchQueryScoped,
    }),
    grantScope: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:search:grant-scope",
      tag: WS_METHODS.phase2SearchGrantScope,
    }),
    reclassifyScope: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:search:reclassify-scope",
      tag: WS_METHODS.phase2SearchReclassifyScope,
    }),
  };
}
