import { createPhase2AutomationCommands } from "@t3tools/client-runtime/phase2/automation";
import { createPhase2ControlCommands } from "@t3tools/client-runtime/phase2/control";
import { createPhase2FailoverCommands } from "@t3tools/client-runtime/phase2/failover";
import { createPhase2SearchCommands } from "@t3tools/client-runtime/phase2/search";
import type { EnvironmentId, RunId, ScheduledTask, ThreadId } from "@t3tools/contracts";
import { lazy, Suspense, type ReactNode } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { ScheduledTaskMemoryBadge, TriggerBadgeSlot } from "./automation/TriggerBadgeSlot";
import type { AccountPoolInstance } from "./failover/AccountPoolSlot";
import { PaletteSearchSlot } from "./search/PaletteSearchSlot";

// The palette loads at startup; these slots load with the settings and chat chunks they sit in.
const AccountPoolSlot = lazy(() =>
  import("./failover/AccountPoolSlot").then((module) => ({ default: module.AccountPoolSlot })),
);
const FailoverReconcileBannerSlot = lazy(() =>
  import("./control/FailoverReconcileBannerSlot").then((module) => ({
    default: module.FailoverReconcileBannerSlot,
  })),
);

const phase2Commands = {
  control: createPhase2ControlCommands(connectionAtomRuntime),
  search: createPhase2SearchCommands(connectionAtomRuntime),
  failover: createPhase2FailoverCommands(connectionAtomRuntime),
  automation: createPhase2AutomationCommands(connectionAtomRuntime),
};

export interface Phase2CommandPaletteSlotProps {
  readonly query: string;
  /** Past sessions search runs live only with an environment to ask. */
  readonly environmentId?: EnvironmentId | null;
}

export interface Phase2ProviderSettingsSlotProps {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  /** Enabled provider instances in this environment; only drivers with two or more form a pool. */
  readonly instances?: readonly AccountPoolInstance[];
  /** An explicit thread in this environment; without one, live pools stay quiet. */
  readonly threadId?: ThreadId | undefined;
}

export interface Phase2ScheduledTasksSlotProps {
  readonly environmentIds: readonly EnvironmentId[];
}

export interface Phase2UsageLimitBannerSlotProps {
  readonly runId: RunId;
  readonly errorCode: string | null;
}

interface Phase2SlotRenderers {
  readonly commandPalette?: (
    props: Phase2CommandPaletteSlotProps & {
      readonly commands: typeof phase2Commands.search;
    },
  ) => ReactNode;
  readonly providerSettings?: (
    props: Phase2ProviderSettingsSlotProps & {
      readonly commands: typeof phase2Commands.failover;
    },
  ) => ReactNode;
  readonly scheduledTasks?: (
    props: Phase2ScheduledTasksSlotProps & {
      readonly commands: typeof phase2Commands.automation;
    },
  ) => ReactNode;
  readonly usageLimitBanner?: (
    props: Phase2UsageLimitBannerSlotProps & {
      readonly controlCommands: typeof phase2Commands.control;
      readonly failoverCommands: typeof phase2Commands.failover;
    },
  ) => ReactNode;
}

// Pods plug inline renderers into these slots without adding top-level tabs or touching hubs.
const phase2SlotRenderers: Phase2SlotRenderers = {
  commandPalette: ({ query, environmentId, commands }) => (
    <PaletteSearchSlot query={query} environmentId={environmentId ?? null} commands={commands} />
  ),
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
  scheduledTasks: ({ environmentIds, commands }) => (
    <TriggerBadgeSlot environmentIds={environmentIds} commands={commands} />
  ),
  usageLimitBanner: ({ runId, controlCommands }) => (
    <Suspense fallback={null}>
      <FailoverReconcileBannerSlot runId={runId} controlCommands={controlCommands} />
    </Suspense>
  ),
};

export function Phase2CommandPaletteSlot(props: Phase2CommandPaletteSlotProps): ReactNode {
  return (
    phase2SlotRenderers.commandPalette?.({
      ...props,
      commands: phase2Commands.search,
    }) ?? null
  );
}

export function Phase2ProviderSettingsSlot(props: Phase2ProviderSettingsSlotProps): ReactNode {
  return (
    phase2SlotRenderers.providerSettings?.({
      ...props,
      commands: phase2Commands.failover,
    }) ?? null
  );
}

export function Phase2ScheduledTasksSlot(props: Phase2ScheduledTasksSlotProps): ReactNode {
  return (
    phase2SlotRenderers.scheduledTasks?.({
      ...props,
      commands: phase2Commands.automation,
    }) ?? null
  );
}

export function renderPhase2UsageLimitBannerSlot(
  props: Phase2UsageLimitBannerSlotProps,
): ReactNode {
  return (
    phase2SlotRenderers.usageLimitBanner?.({
      ...props,
      controlCommands: phase2Commands.control,
      failoverCommands: phase2Commands.failover,
    }) ?? null
  );
}

/** A listed scheduled task's own job memory badge; only webhook tasks render one. */
export function Phase2ScheduledTaskMemoryBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly task: Pick<ScheduledTask, "id" | "schedule">;
}): ReactNode {
  return <ScheduledTaskMemoryBadge {...props} commands={phase2Commands.automation} />;
}
