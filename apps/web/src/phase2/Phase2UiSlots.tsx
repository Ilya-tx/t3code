import { createPhase2AutomationCommands } from "@t3tools/client-runtime/phase2/automation";
import { createPhase2ControlCommands } from "@t3tools/client-runtime/phase2/control";
import { createPhase2FailoverCommands } from "@t3tools/client-runtime/phase2/failover";
import { createPhase2SearchCommands } from "@t3tools/client-runtime/phase2/search";
import type { EnvironmentId, RunId } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { connectionAtomRuntime } from "../connection/runtime";

const phase2Commands = {
  control: createPhase2ControlCommands(connectionAtomRuntime),
  search: createPhase2SearchCommands(connectionAtomRuntime),
  failover: createPhase2FailoverCommands(connectionAtomRuntime),
  automation: createPhase2AutomationCommands(connectionAtomRuntime),
};

export interface Phase2CommandPaletteSlotProps {
  readonly query: string;
}

export interface Phase2ProviderSettingsSlotProps {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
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

// Wave 1 pods plug inline renderers into these slots without adding top-level tabs or touching hubs.
const phase2SlotRenderers: Phase2SlotRenderers = {};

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
