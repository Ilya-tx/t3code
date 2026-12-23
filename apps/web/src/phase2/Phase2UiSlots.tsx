import { createPhase2AutomationCommands } from "@t3tools/client-runtime/phase2/automation";
import { createPhase2FailoverCommands } from "@t3tools/client-runtime/phase2/failover";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { lazy, Suspense, type ReactNode } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { ScheduledTaskMemoryBadge } from "./automation/ScheduledTaskMemoryBadge";
import type { AccountPoolInstance } from "./failover/AccountPoolSlot";

// The palette loads at startup; this slot loads with the settings chunk it sits in.
const AccountPoolSlot = lazy(() =>
  import("./failover/AccountPoolSlot").then((module) => ({ default: module.AccountPoolSlot })),
);
const phase2Commands = {
  failover: createPhase2FailoverCommands(connectionAtomRuntime),
  automation: createPhase2AutomationCommands(connectionAtomRuntime),
};

export interface Phase2ProviderSettingsSlotProps {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  /** The thread's provider accounts; fewer than two show nothing. */
  readonly instances?: readonly AccountPoolInstance[];
  /** The thread whose accounts show; without one the slot stays empty. */
  readonly threadId?: ThreadId | undefined;
}

interface Phase2SlotRenderers {
  readonly providerSettings?: (
    props: Phase2ProviderSettingsSlotProps & {
      readonly commands: typeof phase2Commands.failover;
    },
  ) => ReactNode;
}

// Pods plug inline renderers into these slots without adding top-level tabs or touching hubs.
const phase2SlotRenderers: Phase2SlotRenderers = {
  providerSettings: ({ environmentId, readOnly, instances, threadId, commands }) => (
    <Suspense fallback={null}>
      <AccountPoolSlot
        environmentId={environmentId}
        readOnly={readOnly}
        commands={commands}
        instances={instances ?? []}
        threadId={threadId}
      />
    </Suspense>
  ),
};

export function Phase2ProviderSettingsSlot(props: Phase2ProviderSettingsSlotProps): ReactNode {
  return (
    phase2SlotRenderers.providerSettings?.({
      ...props,
      commands: phase2Commands.failover,
    }) ?? null
  );
}

/** A listed scheduled task's own job memory badge; only webhook tasks render one. */
export function Phase2ScheduledTaskMemoryBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly task: Pick<ScheduledTask, "id">;
}): ReactNode {
  return <ScheduledTaskMemoryBadge {...props} commands={phase2Commands.automation} />;
}
