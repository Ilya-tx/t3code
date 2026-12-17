import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type FailoverStatus,
  type FailoverStatusInput,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type SwitchHumanAccountInput,
  type SwitchHumanAccountResult,
  type ThreadId,
  AccountEpoch,
  AccountHandleId,
} from "@t3tools/contracts";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useContext, useEffect, useEffectEvent, useState } from "react";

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

/** An enabled provider instance in the slot's environment; its id is the failover handle. */
export interface AccountPoolInstance {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  /** Opaque, user-facing name; never an email or instance id. */
  readonly label: string;
  /** The shown thread's current instance; Release stays off unless live status pins this one. */
  readonly active?: boolean;
}

type ReleaseGuard = Pick<SwitchHumanAccountInput, "expectedEpoch" | "expectedHandleId">;

interface AccountPoolSlotProps {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  readonly commands: AccountPoolCommands;
  readonly instances?: readonly AccountPoolInstance[];
  /** The explicit thread live status describes; without it derived pools stay quiet. */
  readonly threadId?: ThreadId | undefined;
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
  const seededDrivers = new Set(pools.map((pool) => pool.providerDriver));
  const groups = new Map<ProviderDriverKind, AccountPoolInstance[]>();
  for (const instance of props.instances ?? []) {
    if (seededDrivers.has(instance.driver)) continue;
    groups.set(instance.driver, [...(groups.get(instance.driver) ?? []), instance]);
  }
  // Derived rows unmount on revocation so a status read under an old grant is never shown again.
  const mayRead = useAtomValue(props.commands.getStatus.permissionAtom(props.environmentId));
  const threadId = mayRead ? props.threadId : undefined;
  const derived =
    threadId === undefined ? [] : [...groups.values()].filter((group) => group.length >= 2);
  const soleActive = (props.instances ?? []).filter((instance) => instance.active).length === 1;
  if (pools.length === 0 && derived.length === 0) return null;

  return (
    <>
      {pools.map((pool) => (
        <SeededAccountPoolRow
          key={pool.providerDriver}
          pool={pool}
          readOnly={props.readOnly}
          commands={props.commands}
        />
      ))}
      {threadId === undefined
        ? null
        : derived.map((group) => (
            <DerivedAccountPoolRow
              key={`${props.environmentId}:${threadId}:${group[0]!.driver}`}
              environmentId={props.environmentId}
              threadId={threadId}
              instances={group}
              soleActive={soleActive}
              readOnly={props.readOnly}
              commands={props.commands}
            />
          ))}
    </>
  );
}

function useFailoverStatus(
  getStatus: AccountPoolCommands["getStatus"],
  environmentId: EnvironmentId,
  threadId: ThreadId | undefined,
  providerDriver: ProviderDriverKind,
  onStatus: (status: FailoverStatus) => void,
) {
  const registry = useContext(RegistryContext);
  const mayRead = useAtomValue(getStatus.permissionAtom(environmentId));
  const statusThreadId = mayRead ? threadId : undefined;
  const handleStatus = useEffectEvent(onStatus);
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
      if (result.value.threadId !== statusThreadId) return;
      if (result.value.providerDriver !== providerDriver) return;
      handleStatus(result.value);
    });
    return () => controller.abort();
  }, [environmentId, getStatus, providerDriver, registry, statusThreadId]);
}

function SeededAccountPoolRow(props: {
  readonly pool: Phase2AccountPool;
  readonly readOnly: boolean;
  readonly commands: AccountPoolCommands;
}) {
  const registry = useContext(RegistryContext);
  const { pool } = props;
  useFailoverStatus(
    props.commands.getStatus,
    pool.environmentId,
    pool.threadId,
    pool.providerDriver,
    (status) =>
      updatePool(registry, pool, { state: status.state, activeRunId: status.activeRunId }),
  );
  return (
    <AccountPoolRow
      pool={pool}
      readOnly={props.readOnly}
      commands={props.commands}
      currentHandleId={pool.pinnedHandleId}
      onReleased={(_target, { activeHandleId }) =>
        // The server binds the thread to the target as the new human pin, so mirror that.
        updatePool(registry, pool, {
          state: "BOUND",
          pinnedHandleId: activeHandleId,
          accounts: pool.accounts.map((account) =>
            account.handleId === activeHandleId
              ? { ...account, status: "active" as const, resetsAt: null }
              : account,
          ),
        })
      }
    />
  );
}

/** Builds a pool only from live status and the enabled instance list; nothing renders before it answers. */
function poolFromStatus(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  instances: readonly AccountPoolInstance[],
  status: FailoverStatus,
): Phase2AccountPool {
  const accounts = instances.map((instance): Phase2PoolAccount => {
    const handleId = AccountHandleId.make(instance.instanceId);
    const cooldown = status.cooldowns.find((entry) => entry.handleId === handleId);
    return cooldown === undefined
      ? { handleId, label: instance.label, status: "active", resetsAt: null }
      : cooldown.exhaustedUntil !== null
        ? {
            handleId,
            label: instance.label,
            status: "exhausted",
            resetsAt: cooldown.exhaustedUntil,
          }
        : { handleId, label: instance.label, status: "cooling_down", resetsAt: cooldown.resetsAt };
  });
  const humanPinned =
    status.state === "BOUND" &&
    status.humanFloorEpoch > 0 &&
    status.humanFloorEpoch === status.accountEpoch &&
    accounts.some((account) => account.handleId === status.activeHandleId);
  return {
    environmentId,
    providerDriver: status.providerDriver,
    state: status.state,
    accounts,
    pinnedHandleId: humanPinned ? status.activeHandleId : null,
    pausedUntil: null,
    threadId,
    activeRunId: status.activeRunId,
  };
}

function DerivedAccountPoolRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly instances: readonly AccountPoolInstance[];
  /** Exactly one listed instance is the thread's current one, so Pin never guesses. */
  readonly soleActive: boolean;
  readonly readOnly: boolean;
  readonly commands: AccountPoolCommands;
}) {
  const [status, setStatus] = useState<FailoverStatus | null>(null);
  useFailoverStatus(
    props.commands.getStatus,
    props.environmentId,
    props.threadId,
    props.instances[0]!.driver,
    setStatus,
  );
  if (status === null) return null;
  const pool = poolFromStatus(props.environmentId, props.threadId, props.instances, status);
  const activeInstance = props.instances.find((instance) => instance.active);
  const activeHandleId =
    activeInstance === undefined ? undefined : AccountHandleId.make(activeInstance.instanceId);
  const pinMatchesThread = activeHandleId === undefined || activeHandleId === pool.pinnedHandleId;
  // Held, queued, unpermitted, or older hosts omit or clear this, leaving the pool read-only.
  const canSwitch = status.canSwitchAccount === true;
  // A first pin binds only a never-bound thread; later unpinned epochs have no fence to pin on.
  const pinHandleId =
    props.soleActive &&
    activeHandleId !== undefined &&
    !props.readOnly &&
    canSwitch &&
    status.state === "BOUND" &&
    status.activeHandleId === null &&
    status.accountEpoch === 0 &&
    status.humanFloorEpoch === 0 &&
    status.activeRunId === null &&
    pool.pinnedHandleId === null &&
    pool.accounts.find((account) => account.handleId === activeHandleId)?.status === "active"
      ? activeHandleId
      : undefined;
  return (
    <AccountPoolRow
      pool={pool}
      // A running turn, or a pin other than the thread's current instance, disables Release.
      readOnly={props.readOnly || !canSwitch || status.activeRunId !== null || !pinMatchesThread}
      commands={props.commands}
      currentHandleId={status.activeHandleId}
      guard={
        pool.pinnedHandleId === null
          ? undefined
          : { expectedEpoch: status.accountEpoch, expectedHandleId: pool.pinnedHandleId }
      }
      pin={
        pinHandleId === undefined
          ? undefined
          : {
              handleId: pinHandleId,
              onPinned: (result) => {
                if (
                  result.threadId !== props.threadId ||
                  result.activeHandleId !== pinHandleId ||
                  result.accountEpoch <= status.accountEpoch ||
                  result.humanFloorEpoch !== result.accountEpoch
                ) {
                  return;
                }
                setStatus((current) =>
                  current !== status
                    ? current
                    : {
                        ...status,
                        state: "BOUND",
                        activeHandleId: result.activeHandleId,
                        accountEpoch: result.accountEpoch,
                        humanFloorEpoch: result.humanFloorEpoch,
                      },
                );
              },
            }
      }
      onReleased={(target, result) => {
        // Only a fresh answer for this thread on the requested account changes what is shown.
        if (
          result.threadId !== props.threadId ||
          result.activeHandleId !== target ||
          result.accountEpoch <= status.accountEpoch ||
          result.humanFloorEpoch > result.accountEpoch
        ) {
          return;
        }
        setStatus({
          ...status,
          state: "BOUND",
          activeHandleId: result.activeHandleId,
          accountEpoch: result.accountEpoch,
          humanFloorEpoch: result.humanFloorEpoch,
        });
      }}
    />
  );
}

function AccountPoolRow(props: {
  readonly pool: Phase2AccountPool;
  readonly readOnly: boolean;
  readonly commands: AccountPoolCommands;
  /** The account live status says the thread is bound to; unbound pools mark none. */
  readonly currentHandleId: AccountHandleId | null;
  /** Live pools fence Release on the pin they showed so a moved pin is never released blind. */
  readonly guard?: ReleaseGuard | undefined;
  readonly onReleased: (target: AccountHandleId, result: SwitchHumanAccountResult) => void;
  /** The thread's current instance a live, never-bound pool may pin on an explicit click. */
  readonly pin?:
    | {
        readonly handleId: AccountHandleId;
        readonly onPinned: (result: SwitchHumanAccountResult) => void;
      }
    | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const { pool, commands } = props;
  const switchHumanAccount = useAtomCommand(commands.switchHumanAccount, { reportFailure: false });
  const maySwitch = useAtomValue(commands.switchHumanAccount.permissionAtom(pool.environmentId));
  const threadId = pool.threadId;
  const target = releaseTarget(pool);
  const canRelease =
    !props.readOnly && maySwitch && threadId !== undefined && target !== undefined && !busy;
  const pin = maySwitch && threadId !== undefined ? props.pin : undefined;

  const switchTo = async (
    targetHandleId: AccountHandleId,
    guard: ReleaseGuard | undefined,
    onSwitched: (result: SwitchHumanAccountResult) => void,
  ) => {
    if (threadId === undefined) return;
    setBusy(true);
    const result = await switchHumanAccount({
      environmentId: pool.environmentId,
      input: {
        threadId,
        providerDriver: pool.providerDriver,
        targetHandleId,
        activeRunId: pool.activeRunId ?? null,
        ...guard,
      },
    });
    setBusy(false);
    if (!AsyncResult.isSuccess(result)) return;
    onSwitched(result.value);
  };
  const release = () =>
    target === undefined
      ? undefined
      : switchTo(target, props.guard, (result) => props.onReleased(target, result));
  // The server binds a first pin only from epoch 0 on the instance the thread already uses.
  const pinCurrent = (
    handleId: AccountHandleId,
    onPinned: (result: SwitchHumanAccountResult) => void,
  ) =>
    switchTo(
      handleId,
      { expectedEpoch: AccountEpoch.make(0), expectedHandleId: handleId },
      onPinned,
    );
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
                  {account.handleId === props.currentHandleId ? (
                    <Badge variant="info">
                      <T>Current</T>
                    </Badge>
                  ) : null}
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
                  {!pinned && pin?.handleId === account.handleId ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void pinCurrent(pin.handleId, pin.onPinned)}
                    >
                      <T>Pin</T>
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
