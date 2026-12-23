import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";

export function createPhase2ControlCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    respondApproval: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:control:respond-approval",
      tag: WS_METHODS.phase2ControlRespondApproval,
    }),
    reconcileEdge: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:control:reconcile-edge",
      tag: WS_METHODS.phase2ControlReconcileEdge,
    }),
    listReviewEdges: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:phase2:control:list-review-edges",
      tag: WS_METHODS.phase2ControlListReviewEdges,
    }),
  };
}
