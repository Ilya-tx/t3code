import { useAtomValue } from "@effect/atom-react";
import { mSource, useMessages, T, msg, useGT } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { MessageResolver } from "~/i18n/messages";
import {
  type AccountEpoch,
  type EnvironmentId,
  type OrchestrationV2LimitRecovery,
  type OrchestrationV2LimitRecoveryUpdate,
  type ProviderDriverKind,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import { limitRecoveryOwnsSnooze } from "@t3tools/client-runtime/state/thread-execution";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import { ArrowRightLeftIcon, GaugeIcon } from "lucide-react";
import { useState } from "react";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { OpenAI } from "../Icons";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { Button, InlineButton } from "../ui/button";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { renderPhase2UsageLimitBannerSlot } from "../../phase2/Phase2UiSlots";
import { phase2BannerNoticesAtom, type Phase2BannerNotice } from "../../phase2/phase2UiState";
import {
  RecoveryNoticesContext,
  useRecoveryNotices,
  type RecoveryNoticeCommands,
  type RecoveryNotices,
  type RecoveryScope,
} from "../../phase2/control/useRecoveryNotices";
import { copyAdminRequest } from "./ThreadErrorBanner";

type RecoveryProps = {
  runId: RunId;
  environmentId?: EnvironmentId;
  threadId?: ThreadId;
  providerDriver?: ProviderDriverKind | null;
  providerInstances?: RecoveryScope["providerInstances"];
  /** Set on the server's failover continuation, which shows only the account notice. */
  resumeEpoch?: AccountEpoch;
  errorCode: string | null;
  resetAt: string | null;
  isRetry: boolean;
  stoppedAt: string;
  settled: boolean;
  requestPending: boolean;
  snoozedUntil: string | null;
  recovery: OrchestrationV2LimitRecovery | null;
  timestampFormat: TimestampFormat;
  resetPassed?: boolean;
  displayPassed?: boolean;
  onChange: (recovery: OrchestrationV2LimitRecoveryUpdate) => Promise<void>;
};

function parseEpochMs(isoDate: string | null): number | null {
  if (isoDate === null) return null;
  const parsed = Date.parse(isoDate);
  return Number.isFinite(parsed) ? parsed : null;
}

function limitRecoveryScheduleState(
  props: Pick<
    RecoveryProps,
    "runId" | "resetAt" | "stoppedAt" | "settled" | "requestPending" | "recovery" | "snoozedUntil"
  >,
) {
  // The server refuses recovery changes while a request is pending.
  const canSchedule =
    !props.settled &&
    !props.requestPending &&
    props.resetAt !== null &&
    Date.parse(props.resetAt) > Date.parse(props.stoppedAt);
  const resumes =
    canSchedule &&
    props.recovery?.runId === props.runId &&
    props.recovery.resetAt === props.resetAt &&
    props.recovery.autoResume;
  const displayAt =
    resumes &&
    props.resetAt &&
    props.snoozedUntil &&
    Date.parse(props.snoozedUntil) > Date.parse(props.resetAt)
      ? props.snoozedUntil
      : props.resetAt;
  return { canSchedule, resumes, displayAt };
}

export function useUsageLimitRecoveryBannerItem(
  props: RecoveryProps | null,
  providedResolve?: MessageResolver,
  recoveryCommands?: RecoveryNoticeCommands,
): ComposerBannerStackItem | null {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  const displayAt = props === null ? null : limitRecoveryScheduleState(props).displayAt;
  const resetPassed = useDeadlinePassed(props === null ? null : parseEpochMs(props.resetAt));
  const displayPassed = useDeadlinePassed(parseEpochMs(displayAt));
  const phase2Notices = useAtomValue(phase2BannerNoticesAtom);
  const recoveryNotices = useRecoveryNotices(
    props?.environmentId !== undefined && props.threadId !== undefined
      ? {
          environmentId: props.environmentId,
          threadId: props.threadId,
          runId: props.runId,
          providerDriver: props.providerDriver ?? null,
          providerInstances: props.providerInstances ?? [],
          resumeEpoch: props.resumeEpoch ?? null,
        }
      : null,
    recoveryCommands,
  );
  if (props === null) return null;
  const runNotices = [...phase2Notices, ...recoveryNotices.notices].filter(
    (notice) => notice.runId === props.runId,
  );
  if (props.resumeEpoch !== undefined && !runNotices.some((notice) => notice.kind === "failover")) {
    return null;
  }
  return usageLimitRecoveryBannerItem(
    { ...props, resetPassed, displayPassed },
    runNotices,
    recoveryNotices,
    resolve,
  );
}

function usageLimitRecoveryBannerItem(
  props: RecoveryProps,
  phase2Notices: readonly Phase2BannerNotice[],
  recoveryNotices: RecoveryNotices,
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const { runId, errorCode, resetAt, timestampFormat } = props;
  // The slot renders only the reconcile row here; a failover notice replaces the whole item.
  const phase2BannerSlot = phase2Notices.some((notice) => notice.kind === "reconcile") ? (
    <RecoveryNoticesContext value={recoveryNotices}>
      {renderPhase2UsageLimitBannerSlot({ runId, errorCode })}
    </RecoveryNoticesContext>
  ) : null;
  const failover = phase2Notices.find((notice) => notice.kind === "failover");
  if (failover !== undefined) {
    return {
      id: `usage-limit-recovery:${runId}`,
      variant: "info",
      group: "environment",
      icon: <ArrowRightLeftIcon />,
      title: resolve(msg("Switched to another account")),
      description: resolve(
        msg`Continuing on ${{ accountLabel: failover.accountLabel }} after a usage limit.`,
      ),
      ...(phase2BannerSlot ? { children: phase2BannerSlot } : {}),
    };
  }
  const { canSchedule, resumes, displayAt } = limitRecoveryScheduleState(props);
  const resetAtMs = parseEpochMs(resetAt);
  const displayAtMs = parseEpochMs(displayAt);
  const resetPassed = props.resetPassed ?? (resetAtMs !== null && resetAtMs <= Date.now());
  const displayPassed = props.displayPassed ?? (displayAtMs !== null && displayAtMs <= Date.now());
  const workspaceLimit = errorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || errorCode === CHATGPT_USAGE_LIMIT_CODE;
  const recoveryActions = canSchedule ? (
    <RecoveryActions key={`${runId}:${resetAt}`} {...props} />
  ) : null;
  const resumesUpcoming = resumes && !displayPassed;
  const shownAt = resumesUpcoming ? displayAt : resetAt;
  const formattedTime = shownAt
    ? formatUpcomingTimestamp(shownAt, timestampFormat, undefined, undefined, resolve)
    : null;
  const resetDescription =
    props.isRetry && displayPassed
      ? resolve(msg("Waiting to retry"))
      : formattedTime !== null
        ? resumesUpcoming
          ? resolve(msg`Resumes ${{ time: formattedTime }}`)
          : resetPassed
            ? resolve(msg`Reset ${{ time: formattedTime }}`)
            : resolve(msg`Resets ${{ time: formattedTime }}`)
        : resolve(msg("Reset time unavailable; retry manually"));
  if (!chatGptLimit) {
    return {
      id: `usage-limit-recovery:${runId}`,
      variant: "warning",
      group: "environment",
      icon: <GaugeIcon />,
      title: resolve(msg("Usage limit reached")),
      description: resetDescription,
      actions: recoveryActions,
      ...(phase2BannerSlot ? { children: phase2BannerSlot } : {}),
    };
  }
  // OpenAI's partner guidelines specify this ChatGPT notice and its actions.
  return {
    id: `usage-limit-recovery:${runId}`,
    variant: "warning",
    group: "environment",
    icon: <OpenAI aria-hidden="true" />,
    title: resolve(msg("ChatGPT usage limit reached")),
    description: workspaceLimit
      ? resolve(
          msg("You've reached your workspace's limit for using your ChatGPT plan in other apps."),
        )
      : resetDescription,
    actions: (
      <>
        {workspaceLimit && props.isRetry && resumes ? (
          <span className="text-muted-foreground">{resetDescription}</span>
        ) : null}
        {recoveryActions}
        {workspaceLimit ? (
          <Button size="xs" variant="ghost" onClick={copyAdminRequest}>
            <T>Copy request for admin</T>
          </Button>
        ) : (
          <ChatGptUsageButton size="xs" variant="ghost" />
        )}
      </>
    ),
    ...(phase2BannerSlot ? { children: phase2BannerSlot } : {}),
  };
}

function RecoveryActions({ runId, resetAt, recovery, snoozedUntil, onChange }: RecoveryProps) {
  const m = useMessages();
  const gt = useGT();
  const [pendingAction, setPendingAction] = useState<"resume" | "snooze" | null>(null);
  const pending = pendingAction !== null;

  const scheduled =
    recovery?.runId === runId && recovery.resetAt === resetAt && recovery.autoResume;
  // The server leaves snoozedUntil in place after the timer wakes the thread,
  // so a snooze whose reset has passed is no longer active.
  const resetPassed = useDeadlinePassed(resetAt === null ? null : Date.parse(resetAt));
  const snoozed =
    limitRecoveryOwnsSnooze({ runId, resetAt, recovery, snoozedUntil }) && !resetPassed;
  async function toggle(action: "resume" | "snooze") {
    if (resetAt === null) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not snooze thread")),
        description: m(msg("The reset time has passed. Retry the thread manually.")),
      });
      // The deadline timer can lag after a throttled tab or sleep; disable now.
      deadlineStore(Date.parse(resetAt)).refresh();
      return;
    }
    setPendingAction(action);
    try {
      await onChange({
        runId,
        resetAt,
        ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title:
          action === "resume"
            ? m(msg("Could not change auto-resume"))
            : m(msg("Could not snooze thread")),
        description: thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")),
      });
    }
    setPendingAction(null);
  }
  // Inline errors would widen the actions column and crush the title.
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1">
      <InlineButton touchTarget="padded" disabled={pending} onClick={() => void toggle("resume")}>
        {pendingAction === "resume"
          ? gt`Saving...`
          : scheduled
            ? gt`Cancel auto-resume`
            : resetPassed
              ? gt`Resume now`
              : gt`Resume at reset`}
      </InlineButton>
      <InlineButton
        touchTarget="padded"
        disabled={pending || (!snoozed && resetPassed)}
        onClick={() => void toggle("snooze")}
      >
        {pendingAction === "snooze"
          ? gt`Saving...`
          : snoozed
            ? gt`Wake now`
            : gt`Snooze until reset`}
      </InlineButton>
    </span>
  );
}
