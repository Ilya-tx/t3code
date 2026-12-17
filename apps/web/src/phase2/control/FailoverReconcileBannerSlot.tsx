import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { type ReconcileEdgeInput, type ReconcileEdgeResult, type RunId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, Var } from "gt-react";
import { ArrowRightLeftIcon, TriangleAlertIcon } from "lucide-react";
import { useContext, useState } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { Button } from "../../components/ui/button";
import { useAtomCommand } from "../../state/use-atom-command";
import { phase2BannerNoticesAtom, type Phase2Command } from "../phase2UiState";
import { RecoveryNoticesContext, type RecoveryNotice } from "./useRecoveryNotices";

export interface ReconcileBannerCommands {
  readonly reconcileEdge: Phase2Command<ReconcileEdgeInput, ReconcileEdgeResult>;
}

export function FailoverReconcileBannerSlot(props: {
  readonly runId: RunId;
  readonly controlCommands: ReconcileBannerCommands;
}) {
  const registry = useContext(RegistryContext);
  const [reviewing, setReviewing] = useState(false);
  const reconcileEdge = useAtomCommand(props.controlCommands.reconcileEdge, {
    reportFailure: false,
  });
  const recovery = useContext(RecoveryNoticesContext);
  const notices: readonly RecoveryNotice[] = [
    ...useAtomValue(phase2BannerNoticesAtom),
    ...(recovery?.notices ?? []),
  ].filter((notice) => notice.runId === props.runId);
  // A step that may have run twice outranks a quiet account switch.
  const notice =
    notices.find((candidate) => candidate.kind === "reconcile") ??
    notices.find((candidate) => candidate.kind === "failover");
  // Review needs the owning environment and the lease it fences on; without either it stays off.
  const reviewTarget =
    notice?.kind === "reconcile" &&
    notice.environmentId !== undefined &&
    notice.expectedLeaseGeneration !== undefined
      ? {
          environmentId: notice.environmentId,
          input: {
            edgeId: notice.edgeId,
            expectedLeaseGeneration: notice.expectedLeaseGeneration,
            // An unknown effect fails closed to the guarded class, never to READ_ONLY.
            effectClass: notice.effectClass ?? ("EXTERNAL_SIDE_EFFECT" as const),
          },
        }
      : undefined;
  const mayReview = useAtomValue(
    props.controlCommands.reconcileEdge.permissionAtom(reviewTarget?.environmentId ?? null),
  );
  if (notice === undefined) return null;
  // Opening the child is read-only, so it needs no reconcile permission.
  const childThreadId =
    notice.kind === "reconcile" && notice.humanOnly && recovery !== null
      ? notice.childThreadId
      : undefined;

  if (notice.kind === "failover") {
    return (
      <ComposerBanner.Row>
        <ComposerBanner.Icon>
          <ArrowRightLeftIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>
          <span className="font-medium">
            <T>Switched to another account</T>
          </span>
          <ComposerBanner.Separator />
          <span className="min-w-0 truncate text-muted-foreground">
            <T>
              Continuing on <Var>{notice.accountLabel}</Var> after a usage limit.
            </T>
          </span>
        </ComposerBanner.Content>
      </ComposerBanner.Row>
    );
  }

  const review = async () => {
    if (childThreadId !== undefined) {
      recovery?.openChild(childThreadId);
      return;
    }
    if (reviewTarget === undefined) return;
    setReviewing(true);
    const result = await reconcileEdge(reviewTarget);
    setReviewing(false);
    // Only a settled edge clears the banner; a failure or a human-only edge keeps it.
    if (!AsyncResult.isSuccess(result)) return;
    const humanOnly = result.value.state === "NEEDS_HUMAN_RECONCILE";
    recovery?.settle(notice.edgeId, humanOnly);
    if (!humanOnly) {
      registry.set(
        phase2BannerNoticesAtom,
        registry.get(phase2BannerNoticesAtom).filter((candidate) => candidate !== notice),
      );
    }
  };
  return (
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
          disabled={
            childThreadId === undefined && (reviewTarget === undefined || !mayReview || reviewing)
          }
          onClick={() => void review()}
        >
          <T>Review</T>
        </Button>
      </ComposerBanner.Actions>
    </ComposerBanner.Row>
  );
}
