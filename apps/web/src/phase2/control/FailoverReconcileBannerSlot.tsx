import { useAtomValue } from "@effect/atom-react";
import type { RunId } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { ArrowRightLeftIcon, TriangleAlertIcon } from "lucide-react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { Button } from "../../components/ui/button";
import { phase2BannerNoticesAtom, type Phase2BannerNotice } from "../phase2UiState";

export function FailoverReconcileBannerSlot(props: {
  readonly runId: RunId;
  /** Opens the step for review; the Review button stays disabled until a host provides it. */
  readonly onReview?: (notice: Extract<Phase2BannerNotice, { kind: "reconcile" }>) => void;
}) {
  const notices = useAtomValue(phase2BannerNoticesAtom).filter(
    (notice) => notice.runId === props.runId,
  );
  // A step that may have run twice outranks a quiet account switch.
  const notice =
    notices.find((candidate) => candidate.kind === "reconcile") ??
    notices.find((candidate) => candidate.kind === "failover");
  if (notice === undefined) return null;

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

  const onReview = props.onReview;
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
          disabled={onReview === undefined}
          onClick={() => onReview?.(notice)}
        >
          <T>Review</T>
        </Button>
      </ComposerBanner.Actions>
    </ComposerBanner.Row>
  );
}
