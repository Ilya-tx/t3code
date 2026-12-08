import { useGT } from "gt-react";
import { ImageIcon } from "lucide-react";
import { useState } from "react";

import type { AgentChatSlotContext } from "./AgentChatPage";
import {
  ExternalImagePlaceholder,
  imageSourceOf,
  safeWebUrl,
  useImageAllowed,
} from "./InlineCards";
import { MemberAvatar } from "./MessageRow";
import {
  ProofBadges,
  ProofKindIcon,
  ProofLightbox,
  ProofLines,
  type VisualProof,
} from "./ProofLightbox";
import type { AgentChatMessage } from "./types";

const DIFF_PREVIEW_LINES = 8;

/** Media first; a pointer counts when it carries preview lines. Newest proof last, like the chat. */
export function visualProofs(
  messages: ReadonlyArray<AgentChatMessage>,
): ReadonlyArray<VisualProof> {
  return messages.flatMap((message): ReadonlyArray<VisualProof> => {
    const exitCode = message.verifier?.exitCode;
    if (message.media) {
      const media = message.media;
      return [
        {
          id: message.id,
          kind: media.kind,
          title: media.title,
          caption: media.caption,
          image: media.kind === "image" ? imageSourceOf(media.url) : null,
          link: safeWebUrl(media.url),
          path: media.path,
          badge: media.badge,
          exitCode,
          lines: media.diffPreview ?? [],
          message,
        },
      ];
    }
    const pointer = message.pointer;
    if (!pointer || pointer.summaryLines.length === 0) return [];
    return [
      {
        id: message.id,
        kind: "artifact",
        title: pointer.title,
        caption: undefined,
        image: null,
        link: null,
        path: pointer.path,
        badge: undefined,
        exitCode,
        lines: pointer.summaryLines,
        message,
      },
    ];
  });
}

function ProofTile({
  proof,
  onOpen,
  onOpenProfile,
}: {
  readonly proof: VisualProof;
  readonly onOpen: () => void;
  readonly onOpenProfile: (memberId: string) => void;
}) {
  const gt = useGT();
  const { message } = proof;
  const [imageAllowed] = useImageAllowed(proof.image);
  return (
    <li
      data-testid="visual-proof"
      className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card text-card-foreground"
    >
      <button
        type="button"
        aria-label={gt`Open proof: ${{ title: proof.title }}`}
        onClick={onOpen}
        className="block h-40 w-full cursor-zoom-in overflow-hidden border-b border-border/60 bg-muted/30 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {proof.image && imageAllowed ? (
          <img
            src={proof.image.url}
            alt={proof.title}
            loading="lazy"
            referrerPolicy="no-referrer"
            className="size-full object-cover object-top"
          />
        ) : proof.image?.kind === "external" ? (
          <ExternalImagePlaceholder host={proof.image.host} />
        ) : proof.lines.length > 0 ? (
          <ProofLines proof={proof} limit={DIFF_PREVIEW_LINES} className="h-full" />
        ) : (
          <span className="flex size-full items-center justify-center text-muted-foreground">
            <ProofKindIcon kind={proof.kind} className="size-6" />
          </span>
        )}
      </button>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
          <ProofKindIcon kind={proof.kind} className="text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{proof.title}</span>
          <ProofBadges proof={proof} />
        </div>
        {proof.caption ? (
          <p className="line-clamp-2 text-xs text-muted-foreground">{proof.caption}</p>
        ) : null}
        <div className="mt-auto flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <MemberAvatar
            initials={message.senderInitials}
            tier={message.senderTier}
            isSelf={message.isSelf}
            size="sm"
            label={gt`Open ${{ name: message.senderName }}'s profile`}
            onClick={() => onOpenProfile(message.senderId)}
          />
          <button
            type="button"
            onClick={() => onOpenProfile(message.senderId)}
            className="min-w-0 truncate rounded font-medium text-foreground/85 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {message.senderName}
          </button>
          <time dateTime={message.ts} className="ml-auto shrink-0 tabular-nums">
            {message.timeLabel}
          </time>
        </div>
      </div>
    </li>
  );
}

/** The Visuals tab: every screenshot, diff, and artifact posted in the room, as a grid. */
export function VisualProofGallery({ context }: { readonly context: AgentChatSlotContext }) {
  const gt = useGT();
  const proofs = visualProofs(context.messages);
  const [openId, setOpenId] = useState<string | null>(null);
  const openIndex = openId === null ? -1 : proofs.findIndex((proof) => proof.id === openId);

  if (proofs.length === 0) {
    return (
      <div
        data-testid="visual-proof-empty"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
      >
        <ImageIcon aria-hidden className="size-6 text-muted-foreground/60" />
        <p className="text-sm text-foreground">{gt`No visual proof in this room yet.`}</p>
        <p className="max-w-sm text-xs text-muted-foreground">
          {gt`Screenshots, diffs, and artifacts agents post show up here.`}
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <ul
        aria-label={gt`Visual proof`}
        className="grid grid-cols-1 gap-3 p-3 sm:grid-cols-2 xl:grid-cols-3"
      >
        {proofs.map((proof) => (
          <ProofTile
            key={proof.id}
            proof={proof}
            onOpen={() => setOpenId(proof.id)}
            onOpenProfile={context.openProfile}
          />
        ))}
      </ul>
      {openIndex >= 0 ? (
        <ProofLightbox
          proofs={proofs}
          index={openIndex}
          onIndexChange={(index) => setOpenId(proofs[index]?.id ?? null)}
          onClose={() => setOpenId(null)}
          onOpenProfile={(memberId) => {
            setOpenId(null);
            context.openProfile(memberId);
          }}
        />
      ) : null}
    </div>
  );
}
