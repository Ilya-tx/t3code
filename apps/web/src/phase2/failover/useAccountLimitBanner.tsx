import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createPhase2ControlCommands } from "@t3tools/client-runtime/phase2/control";
import { createPhase2FailoverCommands } from "@t3tools/client-runtime/phase2/failover";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  FailoverStatus,
  FailoverStatusInput,
  SetAccountPinInput,
} from "@t3tools/contracts/phase2/failover";
import type {
  ListReviewEdgesInput,
  ListReviewEdgesResult,
} from "@t3tools/contracts/phase2/control";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useMessages } from "gt-react";
import { ArrowRightLeftIcon, PinIcon, TriangleAlertIcon } from "lucide-react";
import { useContext, useEffect, useState } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import type { ComposerBannerStackItem } from "../../components/chat/ComposerBannerStack";
import { Button } from "../../components/ui/button";
import { connectionAtomRuntime } from "../../connection/runtime";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { Phase2Command } from "../phase2UiState";

export interface AccountLimitCommands {
  readonly listReviewEdges: Phase2Command<ListReviewEdgesInput, ListReviewEdgesResult>;
  readonly getStatus: Phase2Command<FailoverStatusInput, FailoverStatus>;
  readonly setPin: Phase2Command<SetAccountPinInput, FailoverStatus>;
}

const liveCommands: AccountLimitCommands = {
  listReviewEdges: createPhase2ControlCommands(connectionAtomRuntime).listReviewEdges,
  ...createPhase2FailoverCommands(connectionAtomRuntime),
};

export interface AccountLimitScope {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The latest run, when it stopped at a usage limit. */
  readonly limitedRunId: RunId | null;
  readonly latestRunId: RunId | null;
  readonly runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "completedAt" | "userMessageId" | "providerInstanceId">
  >;
  /** An account handle is its instance id. */
  readonly providerInstances: ReadonlyArray<
    Pick<ProviderInstanceEntry, "instanceId" | "driverKind" | "displayName">
  >;
}

interface Loaded {
  readonly key: string;
  readonly childToReview: ThreadId | null;
  readonly status: FailoverStatus | null;
}

/** The server's resume message names the limited run it took over from. */
function takenOverRun({ threadId, latestRunId, runs }: AccountLimitScope) {
  const latest = runs.find((run) => run.id === latestRunId);
  if (latest === undefined || latest.completedAt !== null) return undefined;
  return runs.find((run) =>
    latest.userMessageId.startsWith(`failover-resume:${threadId}:${run.id}:`),
  );
}

/** A user-visible account name, never an id or an email address. */
function accountLabel(entries: AccountLimitScope["providerInstances"], status: FailoverStatus) {
  const entry = entries.find(
    (candidate) =>
      String(candidate.instanceId) === status.activeHandleId &&
      candidate.driverKind === status.providerDriver,
  );
  const label = entry?.displayName.trim();
  return label && !label.includes("@") && label !== entry?.instanceId ? label : undefined;
}

/** Adds what the account pool did about a usage limit to upstream's usage-limit banner. */
export function useAccountLimitBanner(
  banner: ComposerBannerStackItem | null,
  scope: AccountLimitScope | null,
  commands: AccountLimitCommands = liveCommands,
): ComposerBannerStackItem | null {
  const registry = useContext(RegistryContext);
  const navigate = useNavigate();
  const resolve = useMessages();
  const { listReviewEdges, getStatus } = commands;
  const setPin = useAtomCommand(commands.setPin);
  const environmentId = scope?.environmentId ?? null;
  const threadId = scope?.threadId ?? null;
  const limitedRun =
    scope === null
      ? undefined
      : scope.limitedRunId === null
        ? takenOverRun(scope)
        : scope.runs.find((run) => run.id === scope.limitedRunId);
  const runId = scope?.limitedRunId ?? limitedRun?.id ?? null;
  const providerDriver =
    scope?.providerInstances.find((entry) => entry.instanceId === limitedRun?.providerInstanceId)
      ?.driverKind ?? null;
  const mayList = useAtomValue(listReviewEdges.permissionAtom(environmentId));
  const mayStatus = useAtomValue(getStatus.permissionAtom(environmentId));
  const mayPin = useAtomValue(commands.setPin.permissionAtom(environmentId));
  // Permissions are part of the key, so a revoked read hides its result at once.
  const key = [environmentId, threadId, runId, providerDriver, mayList, mayStatus]
    .map(String)
    .join("\u0000");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [releasing, setReleasing] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one server read per limited run.
  useEffect(() => {
    if (environmentId === null || threadId === null || runId === null) return;
    const controller = new AbortController();
    const call = { reportFailure: false, reportDefect: false, signal: controller.signal } as const;
    void Promise.all([
      mayList
        ? runAtomCommand(registry, listReviewEdges, { environmentId, input: { threadId } }, call)
        : null,
      mayStatus && providerDriver !== null
        ? runAtomCommand(
            registry,
            getStatus,
            { environmentId, input: { threadId, providerDriver } },
            call,
          )
        : null,
    ]).then(([edges, status]) => {
      if (controller.signal.aborted) return;
      setLoaded({
        key,
        childToReview:
          edges && AsyncResult.isSuccess(edges)
            ? (edges.value.edges[0]?.childThreadId ?? null)
            : null,
        status: status && AsyncResult.isSuccess(status) ? status.value : null,
      });
    });
    return () => controller.abort();
  }, [
    registry,
    key,
    environmentId,
    threadId,
    runId,
    providerDriver,
    listReviewEdges,
    getStatus,
    mayList,
    mayStatus,
  ]);

  if (scope === null || runId === null || loaded?.key !== key) return banner;
  const { status, childToReview } = loaded;

  const reviewRow =
    childToReview === null ? null : (
      <ComposerBanner.Row layout="wrap-actions">
        <ComposerBanner.Icon>
          <TriangleAlertIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>
          <span className="font-medium">
            <T>Needs your check</T>
          </span>
          <ComposerBanner.Separator />
          <span className="min-w-0 text-muted-foreground">
            <T>A step may have run before the connection dropped. Review before resuming.</T>
          </span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(scope.environmentId, childToReview)),
              })
            }
          >
            <T>Review</T>
          </Button>
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    );

  const label =
    status?.rotatedFromRunId === runId ? accountLabel(scope.providerInstances, status) : undefined;
  if (label !== undefined) {
    return {
      id: `usage-limit-recovery:${runId}`,
      variant: "info",
      group: "environment",
      icon: <ArrowRightLeftIcon />,
      title: resolve(msg("Switched to another account")),
      description: resolve(msg`Continuing on ${{ accountLabel: label }} after a usage limit.`),
      children: reviewRow,
    };
  }
  if (banner === null) return null;

  const release = async (pinned: FailoverStatus) => {
    if (pinned.activeHandleId === null) return;
    setReleasing(true);
    const result = await setPin({
      environmentId: scope.environmentId,
      input: {
        threadId: scope.threadId,
        providerDriver: pinned.providerDriver,
        pinned: false,
        expectedHandleId: pinned.activeHandleId,
      },
    });
    setReleasing(false);
    if (AsyncResult.isSuccess(result)) setLoaded({ ...loaded, status: result.value });
  };
  const pinnedRow = !status?.pinned ? null : (
    <ComposerBanner.Row layout="wrap-actions">
      <ComposerBanner.Icon>
        <PinIcon />
      </ComposerBanner.Icon>
      <ComposerBanner.Content>
        <span className="font-medium">
          <T>Your pinned account reached its limit</T>
        </span>
        <ComposerBanner.Separator />
        <span className="min-w-0 text-muted-foreground">
          <T>This thread waits for the reset. Release it to use another account.</T>
        </span>
      </ComposerBanner.Content>
      <ComposerBanner.Actions>
        <Button
          size="xs"
          variant="outline"
          disabled={!mayPin || releasing}
          onClick={() => void release(status)}
        >
          <T>Release</T>
        </Button>
      </ComposerBanner.Actions>
    </ComposerBanner.Row>
  );
  return reviewRow === null && pinnedRow === null
    ? banner
    : {
        ...banner,
        children: (
          <>
            {banner.children}
            {pinnedRow}
            {reviewRow}
          </>
        ),
      };
}
