import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type FailoverStatus,
  type FailoverStatusInput,
  type SwitchHumanAccountInput,
  type SwitchHumanAccountResult,
} from "@t3tools/contracts";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useContext, useEffect, useState } from "react";

import { SettingsGroup } from "../../components/settings/SettingsGroup";
import { SettingsRow } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { useClientSettings } from "../../hooks/useSettings";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import {
  phase2FailoverPoolsAtom,
  type Phase2AccountPool,
  type Phase2Command,
  type Phase2PoolAccount,
} from "../phase2UiState";

export interface AccountPoolCommands {
  readonly getStatus: Phase2Command<FailoverStatusInput, FailoverStatus>;
  readonly switchHumanAccount: Phase2Command<SwitchHumanAccountInput, SwitchHumanAccountResult>;
}

interface AccountPoolSlotProps {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  readonly commands: AccountPoolCommands;
}

function updatePool(
  registry: AtomRegistry.AtomRegistry,
  key: Pick<Phase2AccountPool, "environmentId" | "providerDriver">,
  patch: Partial<Phase2AccountPool>,
) {
  registry.set(
    phase2FailoverPoolsAtom,
    registry
      .get(phase2FailoverPoolsAtom)
      .map((pool) =>
        pool.environmentId === key.environmentId && pool.providerDriver === key.providerDriver
          ? { ...pool, ...patch }
          : pool,
      ),
  );
}

/** The account Release hands the thread to: the chosen fallback, else the first other ready one. */
function releaseTarget(pool: Phase2AccountPool) {
  return (
    pool.fallbackHandleId ??
    pool.accounts.find(
      (account) => account.status === "active" && account.handleId !== pool.pinnedHandleId,
    )?.handleId
  );
}

export function AccountPoolSlot(props: AccountPoolSlotProps) {
  const pools = useAtomValue(phase2FailoverPoolsAtom).filter(
    (pool) => pool.environmentId === props.environmentId && pool.accounts.length > 0,
  );
  if (pools.length === 0) return null;

  return pools.map((pool) => (
    <AccountPoolRow
      key={pool.providerDriver}
      pool={pool}
      readOnly={props.readOnly}
      commands={props.commands}
    />
  ));
}

function AccountPoolRow(props: {
  readonly pool: Phase2AccountPool;
  readonly readOnly: boolean;
  readonly commands: AccountPoolCommands;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [expanded, setExpanded] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const { pool, commands } = props;
  const switchHumanAccount = useAtomCommand(commands.switchHumanAccount, { reportFailure: false });
  const mayRead = useAtomValue(commands.getStatus.permissionAtom(pool.environmentId));
  const maySwitch = useAtomValue(commands.switchHumanAccount.permissionAtom(pool.environmentId));
  const threadId = pool.threadId;
  const target = releaseTarget(pool);
  const canRelease =
    !props.readOnly && maySwitch && threadId !== undefined && target !== undefined && !releasing;

  const statusThreadId = mayRead ? threadId : undefined;
  const getStatus = commands.getStatus;
  const environmentId = pool.environmentId;
  const providerDriver = pool.providerDriver;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh the pool from the external failover RPC
  useEffect(() => {
    if (statusThreadId === undefined) return;
    const controller = new AbortController();
    void runAtomCommand(
      registry,
      getStatus,
      { environmentId, input: { threadId: statusThreadId, providerDriver } },
      { signal: controller.signal, reportFailure: false },
    ).then((result) => {
      if (controller.signal.aborted || !AsyncResult.isSuccess(result)) return;
      updatePool(
        registry,
        { environmentId, providerDriver },
        {
          state: result.value.state,
          activeRunId: result.value.activeRunId,
        },
      );
    });
    return () => controller.abort();
  }, [environmentId, getStatus, providerDriver, registry, statusThreadId]);

  const release = async () => {
    if (threadId === undefined || target === undefined) return;
    setReleasing(true);
    const result = await switchHumanAccount({
      environmentId: pool.environmentId,
      input: {
        threadId,
        providerDriver: pool.providerDriver,
        targetHandleId: target,
        activeRunId: pool.activeRunId ?? null,
      },
    });
    setReleasing(false);
    if (!AsyncResult.isSuccess(result)) return;
    // The server binds the thread to the target as the new human pin, so mirror that.
    const { activeHandleId } = result.value;
    updatePool(registry, pool, {
      state: "BOUND",
      pinnedHandleId: activeHandleId,
      accounts: pool.accounts.map((account) =>
        account.handleId === activeHandleId
          ? { ...account, status: "active" as const, resetsAt: null }
          : account,
      ),
    });
  };
  const formatReset = (iso: string) =>
    formatUpcomingTimestamp(iso, timestampFormat, undefined, undefined, resolve);

  const ready = pool.accounts.filter((account) => account.status === "active").length;
  const total = pool.accounts.length;
  const pausedUntil =
    pool.state === "PAUSED_EXHAUSTED" || pool.accounts.every((a) => a.status === "exhausted")
      ? (pool.pausedUntil ??
        pool.accounts
          .map((account) => account.resetsAt)
          .filter((resetsAt) => resetsAt !== null)
          .toSorted()[0] ??
        null)
      : undefined;
  // The server pauses an exhausted pool until a reset, so there is deliberately no retry here.
  const summary =
    pausedUntil === undefined
      ? gt`${{ ready }} of ${{ total }} ready`
      : pausedUntil === null
        ? gt`All accounts paused`
        : gt`All accounts paused until ${{ time: formatReset(pausedUntil) }}`;

  const statusLabel = (account: Phase2PoolAccount) =>
    account.status === "active"
      ? gt`Active`
      : account.status === "exhausted"
        ? gt`Exhausted`
        : account.resetsAt === null
          ? gt`Cooling down`
          : gt`Cooling down · resets ${{ time: formatReset(account.resetsAt) }}`;

  return (
    <SettingsGroup>
      <SettingsRow
        title={<T>Accounts</T>}
        description={PROVIDER_DISPLAY_NAMES[pool.providerDriver] ?? pool.providerDriver}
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
          <ul className="divide-y divide-border/50 pb-2">
            {pool.accounts.map((account) => {
              const pinned = account.handleId === pool.pinnedHandleId;
              return (
                <li key={account.handleId} className="flex min-w-0 items-center gap-2 py-2 text-sm">
                  <span className="min-w-0 truncate">{account.label}</span>
                  {pinned ? (
                    <Badge variant="outline">
                      <T>Pinned by you</T>
                    </Badge>
                  ) : null}
                  <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                    {statusLabel(account)}
                  </span>
                  {pinned ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canRelease}
                      onClick={() => void release()}
                    >
                      <T>Release</T>
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </SettingsRow>
    </SettingsGroup>
  );
}
