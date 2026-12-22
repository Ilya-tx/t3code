import { useAtomValue } from "@effect/atom-react";
import { type ReconcileEdgeInput, type ReconcileEdgeResult, type RunId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useContext, useState } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { Button } from "../../components/ui/button";
import { useAtomCommand } from "../../state/use-atom-command";
import type { Phase2Command } from "../phase2UiState";
import { RecoveryNoticesContext } from "./useRecoveryNotices";

export interface ReconcileBannerCommands {
  readonly reconcileEdge: Phase2Command<ReconcileEdgeInput, ReconcileEdgeResult>;
}

export function FailoverReconcileBannerSlot(props: {
  readonly runId: RunId;
  readonly controlCommands: ReconcileBannerCommands;
}) {
  const [reviewing, setReviewing] = useState(false);
  const reconcileEdge = useAtomCommand(props.controlCommands.reconcileEdge, {
    reportFailure: false,
  });
  const recovery = useContext(RecoveryNoticesContext);
  const notice = recovery?.notices
    .filter((candidate) => candidate.kind === "reconcile")
    .find((candidate) => candidate.runId === props.runId);
  const mayReview = useAtomValue(
    props.controlCommands.reconcileEdge.permissionAtom(notice?.environmentId ?? null),
  );
  if (recovery === null || notice === undefined) return null;

  const review = async () => {
    // Opening the child is read-only, so it needs no reconcile permission.
    if (notice.humanOnly) {
      recovery.openChild(notice.childThreadId);
      return;
    }
    setReviewing(true);
    const result = await reconcileEdge({
      environmentId: notice.environmentId,
      input: {
        edgeId: notice.edgeId,
        expectedLeaseGeneration: notice.expectedLeaseGeneration,
        // The effect is unknown here, so it fails closed to the guarded class, never READ_ONLY.
        effectClass: "EXTERNAL_SIDE_EFFECT",
      },
    });
    setReviewing(false);
    // Only a settled edge clears the banner; a failure or a human-only edge keeps it.
    if (AsyncResult.isSuccess(result)) {
      recovery.settle(notice.edgeId, result.value.state === "NEEDS_HUMAN_RECONCILE");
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
          disabled={!notice.humanOnly && (!mayReview || reviewing)}
          onClick={() => void review()}
        >
          <T>Review</T>
        </Button>
      </ComposerBanner.Actions>
    </ComposerBanner.Row>
  );
}
