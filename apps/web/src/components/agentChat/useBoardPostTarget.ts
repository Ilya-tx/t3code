import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";

/**
 * The host a board post lands on, and whether this client may post there. An entry with no
 * host falls back to the primary host only, never to a guessed remote one.
 */
export function useBoardPostTarget(environmentId: EnvironmentId | undefined) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const target = environmentId ?? primaryEnvironmentId;
  const permitted = useEnvironmentScope(target, AuthOrchestrationOperateScope);
  return target === null
    ? { environmentId: undefined, canPost: false }
    : { environmentId: target, canPost: permitted };
}
