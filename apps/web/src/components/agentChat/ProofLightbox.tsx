import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FileTextIcon,
  GitCompareArrowsIcon,
  ImageIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "../ui/dialog";
import {
  diffLineClass,
  ExitBadge,
  ExternalImagePlaceholder,
  type ImageSource,
  keyedStrings,
  useImageAllowed,
} from "./InlineCards";
import { MemberAvatar } from "./MessageRow";
import type { AgentChatMessage } from "./types";

/** One screenshot, diff, or artifact an agent posted, ready to show. */
export interface VisualProof {
  readonly id: string;
  readonly kind: "image" | "diff" | "artifact";
  readonly title: string;
  readonly caption: string | undefined;
  /** An external image shows a placeholder until the user loads it. */
  readonly image: ImageSource | null;
  readonly link: string | null;
  readonly path: string | undefined;
  readonly badge: string | undefined;
  readonly exitCode: number | undefined;
  readonly lines: ReadonlyArray<string>;
  readonly message: AgentChatMessage;
}

export function ProofKindIcon({
  kind,
  className,
}: {
  readonly kind: VisualProof["kind"];
  readonly className?: string | undefined;
}) {
  const Icon = kind === "image" ? ImageIcon : kind === "diff" ? GitCompareArrowsIcon : FileTextIcon;
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", className)} />;
}

export function ProofBadges({ proof }: { readonly proof: VisualProof }) {
  return (
    <>
      {proof.exitCode === undefined ? null : <ExitBadge code={proof.exitCode} />}
      {proof.badge ? (
        <span className="shrink-0 rounded bg-success/12 px-1.5 py-px font-mono text-2xs font-semibold tracking-wide text-success-foreground">
          {proof.badge}
        </span>
      ) : null}
    </>
  );
}

/** A diff or artifact's lines as a preview; diff lines keep their +/- tint. */
export function ProofLines({
  proof,
  limit,
  className,
}: {
  readonly proof: VisualProof;
  readonly limit?: number | undefined;
  readonly className?: string | undefined;
}) {
  const lines = limit === undefined ? proof.lines : proof.lines.slice(0, limit);
  return (
    <div className={cn("bg-muted/30 py-1.5 font-mono text-xs leading-normal", className)}>
      {keyedStrings(lines).map((line) => (
        <div
          key={line.key}
          className={cn(
            "truncate px-3",
            proof.kind === "diff" ? diffLineClass(line.value) : "text-foreground/75",
          )}
        >
          {line.value.length > 0 ? line.value : " "}
        </div>
      ))}
    </div>
  );
}

export interface ProofLightboxProps {
  readonly proofs: ReadonlyArray<VisualProof>;
  readonly index: number;
  readonly onIndexChange: (index: number) => void;
  readonly onClose: () => void;
  readonly onOpenProfile: (memberId: string) => void;
}

/** One proof at full size, with arrow keys to step through the room's other proofs. */
export function ProofLightbox({
  proofs,
  index,
  onIndexChange,
  onClose,
  onOpenProfile,
}: ProofLightboxProps) {
  const gt = useGT();
  const proof = proofs[index];
  const [imageAllowed, allowImage] = useImageAllowed(proof?.image ?? null);
  if (!proof) return null;
  const { message } = proof;
  const hasPrevious = index > 0;
  const hasNext = index < proofs.length - 1;
  const step = (delta: number) => {
    const next = index + delta;
    if (next >= 0 && next < proofs.length) onIndexChange(next);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup
        data-testid="proof-lightbox"
        showCloseButton={false}
        className="w-full sm:max-w-4xl"
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") step(-1);
          else if (event.key === "ArrowRight") step(1);
          else return;
          event.preventDefault();
        }}
      >
        <div className="flex min-h-0 flex-col">
          <header className="flex min-w-0 items-center gap-2 border-b border-border px-4 py-3">
            <ProofKindIcon kind={proof.kind} className="text-muted-foreground" />
            <DialogTitle className="min-w-0 flex-1">{proof.title}</DialogTitle>
            <ProofBadges proof={proof} />
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {gt`${{ position: index + 1 }} of ${{ total: proofs.length }}`}
            </span>
          </header>

          <div className="min-h-0 overflow-auto bg-background scrollbar-gutter-both">
            {proof.image && imageAllowed ? (
              <img
                src={proof.image.url}
                alt={proof.title}
                referrerPolicy="no-referrer"
                className="mx-auto max-h-[65vh] w-full object-contain"
              />
            ) : proof.image?.kind === "external" ? (
              <ExternalImagePlaceholder
                host={proof.image.host}
                onLoad={allowImage}
                className="min-h-48"
              />
            ) : proof.lines.length > 0 ? (
              <ProofLines proof={proof} className="max-h-[65vh] overflow-auto py-2" />
            ) : (
              <p className="px-4 py-10 text-center text-sm text-muted-foreground">
                {gt`This proof has no preview. Open its file to see it.`}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1.5 border-t border-border px-4 py-3">
            {proof.caption ? <DialogDescription>{proof.caption}</DialogDescription> : null}
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <MemberAvatar
                initials={message.senderInitials}
                tier={message.senderTier}
                isSelf={message.isSelf}
                size="sm"
              />
              <span className="font-medium text-foreground">{message.senderName}</span>
              <span>{message.senderRoleLabel}</span>
              <span className="font-mono">{message.hostLabel}</span>
              <time dateTime={message.ts} className="tabular-nums">
                {message.timeLabel}
              </time>
              {proof.link ? (
                <a
                  href={proof.link}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-0.5 hover:text-foreground"
                >
                  {gt`Open`}
                  <ArrowUpRightIcon className="size-3" />
                </a>
              ) : proof.path ? (
                <span className="min-w-0 truncate font-mono">{proof.path}</span>
              ) : null}
            </div>
          </div>

          <footer className="flex items-center gap-2 border-t border-border px-4 py-2.5">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt`Previous proof`}
              disabled={!hasPrevious}
              onClick={() => step(-1)}
            >
              <ChevronLeftIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt`Next proof`}
              disabled={!hasNext}
              onClick={() => step(1)}
            >
              <ChevronRightIcon />
            </Button>
            <div className="ml-auto flex items-center gap-2">
              {message.isSelf ? null : (
                <Button variant="outline" size="sm" onClick={() => onOpenProfile(message.senderId)}>
                  {gt`Open profile`}
                </Button>
              )}
              <Button variant="secondary" size="sm" onClick={onClose}>
                {gt({ context: "button, closes the dialog" })`Close`}
              </Button>
            </div>
          </footer>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
