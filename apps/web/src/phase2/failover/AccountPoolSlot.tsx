import { useAtomValue } from "@effect/atom-react";
import { PROVIDER_DISPLAY_NAMES, type EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { SettingsGroup } from "../../components/settings/SettingsGroup";
import { SettingsRow } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import {
  phase2FailoverPoolsAtom,
  type Phase2AccountPool,
  type Phase2PoolAccount,
} from "../phase2UiState";

interface AccountPoolSlotProps {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  /** Hands the pinned account back to automatic rotation; Release stays disabled without it. */
  readonly onRelease?: (pool: Phase2AccountPool, account: Phase2PoolAccount) => void;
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
      {...(props.onRelease ? { onRelease: props.onRelease } : {})}
    />
  ));
}

function AccountPoolRow(props: {
  readonly pool: Phase2AccountPool;
  readonly readOnly: boolean;
  readonly onRelease?: (pool: Phase2AccountPool, account: Phase2PoolAccount) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [expanded, setExpanded] = useState(false);
  const { pool, onRelease } = props;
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
                      disabled={props.readOnly || onRelease === undefined}
                      onClick={() => onRelease?.(pool, account)}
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
