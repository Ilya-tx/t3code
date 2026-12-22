import {
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ThreadId,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";

import { providerClients } from "../../components/settings/providerDriverMeta";
import type { AccountPoolInstance } from "./AccountPoolSlot";

/** The thread an account pool describes; only a present, unarchived one is passed. */
export interface AccountPoolThread {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly activeInstanceId: ProviderInstanceId;
}

interface ProviderRow {
  readonly instanceId: ProviderInstanceId;
  readonly explicitInstance?: ProviderInstanceConfig | undefined;
  readonly driver: ProviderDriverKind;
}

/** Never an instance id or an email-like custom name. */
function accountLabel({ explicitInstance, driver }: ProviderRow) {
  const custom = explicitInstance?.displayName?.trim();
  return custom && !custom.includes("@")
    ? custom
    : (providerClients.get(driver)?.label ?? PROVIDER_DISPLAY_NAMES[driver] ?? String(driver));
}

/** The accounts of the thread's provider that its project may use, with its own marked. */
export function accountPoolInstances(
  rows: ReadonlyArray<ProviderRow>,
  settings: UnifiedSettings,
  thread: AccountPoolThread | undefined,
): ReadonlyArray<AccountPoolInstance> {
  const driver = rows.find((row) => row.instanceId === thread?.activeInstanceId)?.driver;
  if (thread === undefined || driver === undefined) return [];
  const seen = new Map<string, number>();
  return rows
    .filter(
      (row) =>
        row.driver === driver &&
        resolveProjectProviderInstanceEnabled(settings, thread.projectId, row.instanceId),
    )
    .map((row) => {
      const label = accountLabel(row);
      const count = (seen.get(label) ?? 0) + 1;
      seen.set(label, count);
      return {
        instanceId: row.instanceId,
        driver,
        label: count === 1 ? label : `${label} ${count}`,
        active: row.instanceId === thread.activeInstanceId,
      };
    });
}
