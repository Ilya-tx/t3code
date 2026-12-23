import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AccountHandleId,
  type FailoverStatus,
  type FailoverStatusInput,
  type SetAccountPinInput,
} from "@t3tools/contracts/phase2/failover";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useContext, useEffect, useState } from "react";

import { SettingsGroup } from "../../components/settings/SettingsGroup";
import { SettingsRow } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import type { Phase2Command } from "../phase2UiState";

export interface AccountPoolCommands {
  readonly getStatus: Phase2Command<FailoverStatusInput, FailoverStatus>;
  readonly setPin: Phase2Command<SetAccountPinInput, FailoverStatus>;
}

/** An enabled provider instance in the slot's environment; its id is the failover handle. */
export interface AccountPoolInstance {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  /** User-facing name; never an email or instance id. */
  readonly label: string;
  /** The account the shown thread is on. */
  readonly active?: boolean;
}

interface AccountPoolSlotProps {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  readonly commands: AccountPoolCommands;
  readonly instances: readonly AccountPoolInstance[];
  readonly threadId?: ThreadId | undefined;
}

/** The accounts a thread can use, with the switch that keeps it on its own. */
export function AccountPoolSlot(props: AccountPoolSlotProps) {
  // Unmounts on revocation, so a status read under an old grant is never shown again.
  const mayRead = useAtomValue(props.commands.getStatus.permissionAtom(props.environmentId));
  const active = props.instances.find((instance) => instance.active);
  const accounts = props.instances.filter((instance) => instance.driver === active?.driver);
  if (!mayRead || props.threadId === undefined || active === undefined || accounts.length < 2) {
    return null;
  }
  return (
    <AccountPoolRow
      key={`${props.environmentId}:${props.threadId}:${active.instanceId}`}
      environmentId={props.environmentId}
      readOnly={props.readOnly}
      commands={props.commands}
      threadId={props.threadId}
      active={active}
      accounts={accounts}
    />
  );
}

function AccountPoolRow(props: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  readonly commands: AccountPoolCommands;
  readonly threadId: ThreadId;
  readonly active: AccountPoolInstance;
  readonly accounts: readonly AccountPoolInstance[];
}) {
  const gt = useGT();
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [status, setStatus] = useState<FailoverStatus | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const { environmentId, threadId, commands, active } = props;
  const { getStatus } = commands;
  const providerDriver = active.driver;
  const setPin = useAtomCommand(commands.setPin);
  const mayPin = useAtomValue(commands.setPin.permissionAtom(environmentId));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one read of the external failover RPC per thread
  useEffect(() => {
    const controller = new AbortController();
    void runAtomCommand(
      registry,
      getStatus,
      { environmentId, input: { threadId, providerDriver } },
      { signal: controller.signal, reportFailure: false },
    ).then((result) => {
      if (!controller.signal.aborted && AsyncResult.isSuccess(result)) setStatus(result.value);
    });
    return () => controller.abort();
  }, [environmentId, getStatus, providerDriver, registry, threadId]);

  if (status === null) return null;

  const togglePin = async () => {
    setBusy(true);
    const result = await setPin({
      environmentId,
      input: {
        threadId,
        providerDriver,
        pinned: !status.pinned,
        expectedHandleId: AccountHandleId.make(active.instanceId),
      },
    });
    setBusy(false);
    if (AsyncResult.isSuccess(result)) setStatus(result.value);
  };
  const formatReset = (iso: string) =>
    formatUpcomingTimestamp(iso, timestampFormat, undefined, undefined, resolve);
  const accounts = props.accounts.map((account) => ({
    ...account,
    limit: status.cooldowns.find((cooldown) => cooldown.handleId === String(account.instanceId)),
  }));
  const ready = accounts.filter((account) => account.limit === undefined).length;
  const summary =
    status.nextResetAt !== null
      ? gt`All accounts paused until ${{ time: formatReset(status.nextResetAt) }}`
      : gt`${{ ready }} of ${{ total: accounts.length }} ready`;

  return (
    <SettingsGroup>
      <SettingsRow
        title={<T>Accounts</T>}
        description={PROVIDER_DISPLAY_NAMES[providerDriver] ?? providerDriver}
        status={summary}
        control={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-expanded={expanded}
            aria-label={expanded ? gt`Hide accounts` : gt`Show accounts`}
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronDownIcon className={cn(expanded && "rotate-180")} />
          </Button>
        }
      >
        {expanded ? (
          <>
            <ul className="divide-y divide-border/50">
              {accounts.map((account) => (
                <li
                  key={account.instanceId}
                  className="flex min-w-0 items-center gap-2 py-2 text-sm"
                >
                  <span className="min-w-0 truncate">{account.label}</span>
                  {account.active ? (
                    <Badge variant="info">
                      <T>Current</T>
                    </Badge>
                  ) : null}
                  {account.active && status.pinned ? (
                    <Badge variant="outline">
                      <T>Pinned by you</T>
                    </Badge>
                  ) : null}
                  <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                    {account.limit === undefined
                      ? gt`Ready`
                      : account.limit.resetsAt === null
                        ? gt`Limit reached`
                        : gt`Limit reached · resets ${{ time: formatReset(account.limit.resetsAt) }}`}
                  </span>
                  {account.active ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || props.readOnly || !mayPin}
                      onClick={() => void togglePin()}
                    >
                      {status.pinned ? <T>Release</T> : <T>Pin</T>}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="pb-2 text-xs text-muted-foreground">
              {status.pinned
                ? gt`This thread stays on its account and waits when a usage limit is reached.`
                : gt`When a usage limit is reached, this thread continues on another ready account if “Resume after usage limits” is on.`}
            </p>
          </>
        ) : null}
      </SettingsRow>
    </SettingsGroup>
  );
}
