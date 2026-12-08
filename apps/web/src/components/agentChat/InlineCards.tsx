import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  BoardAuditFinding,
  BoardAuditMeta,
  BoardBestOfTwoMeta,
  BoardBreakerMeta,
  BoardHandoffMeta,
  BoardMediaMeta,
  BoardPointerMeta,
  BoardVerifierMeta,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  CheckIcon,
  FileTextIcon,
  GitCompareArrowsIcon,
  HandIcon,
  ImageIcon,
  Loader2Icon,
  OctagonAlertIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { type ReactNode, useState, useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button, type ButtonSize, type ButtonVariant } from "../ui/button";
import { toastManager } from "../ui/toast";
import type { AgentChatActions, AgentChatApprovalAction, AgentChatMessage } from "./types";

export type GT = ReturnType<typeof useGT>;

/** Stable keys for a list of strings that may repeat. */
export function keyedStrings(values: ReadonlyArray<string>) {
  const seen = new Map<string, number>();
  return values.map((value) => {
    const count = seen.get(value) ?? 0;
    seen.set(value, count + 1);
    return { key: `${value}#${count}`, value };
  });
}

export function reportActionError(gt: GT, error: unknown) {
  toastManager.add({
    type: "error",
    title: gt`That action did not go through`,
    description: error instanceof Error ? error.message : String(error),
  });
}

/** A button that runs an async action, shows progress, and reports a failure as a toast. */
export function ActionButton({
  onAction,
  children,
  variant = "outline",
  size = "xs",
  disabled = false,
  className,
  ariaLabel,
}: {
  readonly onAction: () => Promise<unknown>;
  readonly children: ReactNode;
  readonly variant?: ButtonVariant | undefined;
  readonly size?: ButtonSize | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
  readonly ariaLabel?: string | undefined;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant={variant}
      size={size}
      className={className}
      aria-label={ariaLabel}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      onClick={() => {
        setBusy(true);
        onAction()
          .catch((error: unknown) => reportActionError(gt, error))
          .finally(() => setBusy(false));
      }}
    >
      {busy ? <Loader2Icon className="animate-spin" /> : null}
      {children}
    </Button>
  );
}

export function ExitBadge({ code }: { readonly code: number }) {
  return (
    <span
      className={cn(
        "shrink-0 rounded px-1.5 py-px font-mono text-2xs font-semibold tracking-wide",
        code === 0 ? "bg-success/12 text-success-foreground" : "bg-destructive/12 text-destructive",
      )}
    >
      EXIT {code}
    </span>
  );
}

/** Only web links open from a card; board entries are not trusted to carry other schemes. */
export function safeWebUrl(url: string | undefined): string | null {
  if (!url) return null;
  return /^https?:\/\//iu.test(url) ? url : null;
}

/** An image a board entry points at: shown at once, or only after the user asks for it. */
export type ImageSource =
  | { readonly kind: "inline"; readonly url: string }
  | { readonly kind: "external"; readonly url: string; readonly host: string };

const RASTER_DATA_URL = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/iu;
const SAME_ORIGIN_API_PATH = /^\/api\/(?!.*\.\.)/u;

function currentOrigin(): string | null {
  return typeof window === "undefined" ? null : window.location.origin;
}

/**
 * Raster data URLs and this server's `/api/` paths render at once. Any other web image is a
 * request to someone else's server, so it waits for a click; SVG, `//host` and other schemes
 * never render.
 */
export function imageSourceOf(
  url: string | undefined,
  origin: string | null = currentOrigin(),
): ImageSource | null {
  const value = url?.trim();
  if (!value) return null;
  if (RASTER_DATA_URL.test(value) || SAME_ORIGIN_API_PATH.test(value)) {
    return { kind: "inline", url: value };
  }
  if (!/^https?:\/\//iu.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (origin !== null && parsed.origin === origin && SAME_ORIGIN_API_PATH.test(parsed.pathname)) {
    return { kind: "inline", url: parsed.href };
  }
  return { kind: "external", url: parsed.href, host: parsed.host };
}

/** External images the user chose to load this session, shared by every card that shows one. */
const loadedExternalImages = new Set<string>();
const externalImageListeners = new Set<() => void>();

function subscribeExternalImages(listener: () => void) {
  externalImageListeners.add(listener);
  return () => {
    externalImageListeners.delete(listener);
  };
}

export function useImageAllowed(source: ImageSource | null): readonly [boolean, () => void] {
  const external = source?.kind === "external" ? source.url : null;
  const loaded = useSyncExternalStore(subscribeExternalImages, () =>
    external === null ? true : loadedExternalImages.has(external),
  );
  const allow = () => {
    if (external === null || loadedExternalImages.has(external)) return;
    loadedExternalImages.add(external);
    for (const listener of externalImageListeners) listener();
  };
  return [source !== null && loaded, allow] as const;
}

/** Where an external image would load from, and, when `onLoad` is given, the button to load it. */
export function ExternalImagePlaceholder({
  host,
  onLoad,
  className,
}: {
  readonly host: string;
  readonly onLoad?: (() => void) | undefined;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  return (
    <div
      data-testid="external-image-placeholder"
      className={cn(
        "flex size-full min-h-24 flex-col items-center justify-center gap-1.5 bg-muted/30 px-3 py-4 text-center",
        className,
      )}
    >
      <ImageIcon aria-hidden className="size-4 text-muted-foreground/70" />
      <span className="max-w-full truncate font-mono text-2xs text-muted-foreground">{host}</span>
      {onLoad ? (
        <Button variant="outline" size="xs" onClick={onLoad}>
          {gt`Load external image`}
          <ArrowUpRightIcon />
        </Button>
      ) : null}
    </div>
  );
}

/** Opens the thread, where the full request is shown before anything is approved. */
export function ReviewInThreadButton({
  environmentId,
  threadId,
  size = "xs",
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly size?: ButtonSize | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  return (
    <Button
      variant="default"
      size={size}
      onClick={() => {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
        });
      }}
    >
      {gt`Review & approve in thread`}
      <ArrowUpRightIcon />
    </Button>
  );
}

const CARD = "rounded-md border border-border/70 px-3 py-2.5";

function CardLabel({
  icon,
  children,
  className,
}: {
  readonly icon: ReactNode;
  readonly children: ReactNode;
  readonly className?: string | undefined;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-1.5 text-xs font-medium [&_svg]:size-3.5 [&_svg]:shrink-0",
        className,
      )}
    >
      {icon}
      {children}
    </div>
  );
}

export function PointerCard({ pointer }: { readonly pointer: BoardPointerMeta }) {
  const gt = useGT();
  return (
    <section className={cn(CARD, "border-l-2 border-l-info bg-muted/30")}>
      <CardLabel icon={<FileTextIcon />} className="text-info-foreground">
        {gt({ context: "a short digest that points at a file on disk" })`Pointer`}
      </CardLabel>
      <div className="mt-0.5 text-sm font-medium text-foreground">{pointer.title}</div>
      {pointer.summaryLines.length > 0 ? (
        <ul className="mt-1 space-y-0.5 text-sm leading-snug text-muted-foreground">
          {keyedStrings(pointer.summaryLines.slice(0, 3)).map((line) => (
            <li key={line.key} className="break-words">
              {line.value}
            </li>
          ))}
        </ul>
      ) : null}
      <footer className="mt-1.5 flex min-w-0 gap-2 font-mono text-2xs text-muted-foreground/80">
        {pointer.sha256 ? (
          <span className="shrink-0">sha256 {pointer.sha256.slice(0, 12)}</span>
        ) : null}
        <span className="min-w-0 truncate">{pointer.path}</span>
      </footer>
    </section>
  );
}

function VerifierLine({ verifier }: { readonly verifier: BoardVerifierMeta }) {
  const counts =
    verifier.passedCount !== undefined && verifier.totalCount !== undefined
      ? ` · ${verifier.passedCount}/${verifier.totalCount}`
      : "";
  const duration =
    verifier.durationMs === undefined ? "" : ` · ${(verifier.durationMs / 1000).toFixed(1)}s`;
  return (
    <div className="flex min-w-0 items-center gap-2 font-mono text-2xs text-muted-foreground">
      <span className="min-w-0 truncate">
        $ {verifier.command}
        {counts}
        {duration}
      </span>
    </div>
  );
}

function SeverityPill({ severity }: { readonly severity: BoardAuditFinding["severity"] }) {
  return (
    <span
      className={cn(
        "inline-flex h-4.5 shrink-0 items-center rounded px-1.5 font-mono text-2xs font-semibold",
        severity === "P0"
          ? "bg-destructive/14 text-destructive"
          : severity === "P1"
            ? "bg-warning/18 text-warning-foreground"
            : "bg-muted text-muted-foreground",
      )}
    >
      {severity}
    </span>
  );
}

export function AuditCard({
  audit,
  onAssignFix,
}: {
  readonly audit: BoardAuditMeta;
  readonly onAssignFix: (draft: string) => void;
}) {
  const gt = useGT();
  const pass = audit.verdict === "PASS";
  return (
    <section className="rounded-lg border border-dashed border-success/60 px-3 py-2.5">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <CardLabel icon={<ShieldCheckIcon />} className="text-success-foreground">
          {audit.blindContext
            ? gt`Blind audit · Round ${{ round: audit.round }}/${{ max: audit.maxRounds }}`
            : gt`Audit · Round ${{ round: audit.round }}/${{ max: audit.maxRounds }}`}
        </CardLabel>
        <span
          className={cn(
            "rounded px-1.5 py-px font-mono text-2xs font-semibold",
            pass ? "bg-success/12 text-success-foreground" : "bg-destructive/12 text-destructive",
          )}
        >
          {audit.verdict}
        </span>
        <span className="font-mono text-2xs text-muted-foreground">
          {audit.counts.p0} P0 · {audit.counts.p1} P1 · {audit.counts.p2} P2
        </span>
      </header>
      {audit.findings.length > 0 ? (
        <ul className="mt-2 divide-y divide-border/60">
          {audit.findings.map((finding) => (
            <li
              key={finding.id}
              className="flex flex-col gap-1.5 py-1.5 first:pt-0 last:pb-0 sm:flex-row sm:items-start sm:gap-2.5"
            >
              <SeverityPill severity={finding.severity} />
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-2xs text-muted-foreground">
                  {finding.location}
                </div>
                <p className="text-sm leading-snug text-foreground/90">{finding.summary}</p>
              </div>
              {finding.assignedTo ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  → {finding.assignedTo}
                </span>
              ) : (
                <Button
                  variant="outline"
                  size="xs"
                  className="self-start"
                  onClick={() =>
                    onAssignFix(
                      `Fix ${finding.id} (${finding.severity}) at ${finding.location}: ${finding.summary}`,
                    )
                  }
                >
                  {gt`Assign fix`}
                  <ArrowRightIcon />
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function ResolvedPill({ resolved }: { readonly resolved: "approved" | "declined" | "answered" }) {
  const gt = useGT();
  const label =
    resolved === "approved"
      ? gt`Approved`
      : resolved === "declined"
        ? gt`Declined`
        : gt({ context: "a question the user already answered" })`Answered`;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium",
        resolved === "declined"
          ? "bg-muted text-muted-foreground"
          : "bg-success/12 text-success-foreground",
      )}
    >
      <CheckIcon className="size-3" />
      {label}
    </span>
  );
}

export function ApprovalCard({
  approval,
  actions,
}: {
  readonly approval: AgentChatApprovalAction;
  readonly actions: AgentChatActions;
}) {
  const gt = useGT();
  const [localResolved, setResolved] = useState<AgentChatApprovalAction["resolved"]>(undefined);
  const resolved = approval.resolved ?? localResolved;
  const [answer, setAnswer] = useState("");
  const [sending, setSending] = useState(false);
  const ref = {
    environmentId: approval.environmentId,
    threadId: approval.threadId,
    requestId: approval.requestId,
  };
  const detail = approval.detail?.trim() ?? "";
  const canDecideHere = detail.length > 0 && approval.requestId.length > 0;
  const sendAnswer = () => {
    const text = answer.trim();
    if (text.length === 0 || sending) return;
    setSending(true);
    actions
      .respondToUserInput({ ...ref, answer: text })
      .then(() => setResolved("answered"))
      .catch((error: unknown) => reportActionError(gt, error))
      .finally(() => setSending(false));
  };
  return (
    <section className={cn(CARD, "border-l-2 border-l-primary bg-primary/4")}>
      <CardLabel icon={<HandIcon />} className="text-primary">
        {approval.kind === "approval" ? gt`Needs your approval` : gt`Needs your answer`}
      </CardLabel>
      <p className="mt-1 text-sm leading-snug text-foreground">{approval.summary}</p>
      {detail.length > 0 ? (
        <pre
          data-testid="approval-detail"
          className="mt-1.5 max-h-40 overflow-auto rounded bg-muted/60 px-2 py-1.5 font-mono text-xs break-words whitespace-pre-wrap text-foreground/85"
        >
          {detail}
        </pre>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {resolved ? (
          <ResolvedPill resolved={resolved} />
        ) : approval.kind === "approval" && !canDecideHere ? (
          <ReviewInThreadButton
            environmentId={approval.environmentId}
            threadId={approval.threadId}
          />
        ) : approval.kind === "approval" ? (
          <>
            <ActionButton
              variant="default"
              onAction={() =>
                actions
                  .respondToApproval({ ...ref, decision: "accept" })
                  .then(() => setResolved("approved"))
              }
            >
              {gt`Approve`}
            </ActionButton>
            <ActionButton
              onAction={() =>
                actions
                  .respondToApproval({ ...ref, decision: "decline" })
                  .then(() => setResolved("declined"))
              }
            >
              {gt`Decline`}
            </ActionButton>
          </>
        ) : (
          <form
            className="flex w-full min-w-0 items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              sendAnswer();
            }}
          >
            <input
              value={answer}
              onChange={(event) => setAnswer(event.target.value)}
              aria-label={gt`Your answer`}
              placeholder={gt`Type your answer`}
              className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring"
            />
            <Button
              type="submit"
              size="xs"
              disabled={sending || answer.trim().length === 0}
              aria-busy={sending || undefined}
            >
              {sending ? <Loader2Icon className="animate-spin" /> : null}
              {gt`Send answer`}
            </Button>
          </form>
        )}
      </div>
    </section>
  );
}

function breakerKindLabel(gt: GT, kind: BoardBreakerMeta["kind"]): string {
  switch (kind) {
    case "runtime-cap":
      return gt`Runtime cap`;
    case "identical-fail":
      return gt`Repeated failure`;
    case "audit-cap":
      return gt`Audit round cap`;
    case "context-cap":
      return gt`Context cap`;
  }
}

export function BreakerCard({
  breaker,
  message,
  mission,
  actions,
}: {
  readonly breaker: BoardBreakerMeta;
  readonly message: AgentChatMessage;
  readonly mission: string;
  readonly actions: AgentChatActions;
}) {
  const gt = useGT();
  const agent = breaker.agentRef ?? message.senderName;
  const ratio = breaker.limit > 0 ? Math.min(1, breaker.current / breaker.limit) : 1;
  return (
    <section className={cn(CARD, "border-l-2 border-l-destructive bg-destructive/4")}>
      <header className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <CardLabel icon={<OctagonAlertIcon />} className="text-destructive">
          {breakerKindLabel(gt, breaker.kind)}
        </CardLabel>
        <span className="font-mono text-2xs text-muted-foreground">
          {gt`Cap ${{ current: breaker.current }}/${{ limit: breaker.limit }} ${{ unit: breaker.unit }}`}
        </span>
        <span className="truncate text-xs text-muted-foreground">{agent}</span>
      </header>
      <p className="mt-1 text-sm leading-snug text-foreground/90">{breaker.summary}</p>
      <div
        role="meter"
        aria-label={gt`Cap used`}
        aria-valuemin={0}
        aria-valuemax={breaker.limit}
        aria-valuenow={breaker.current}
        className="mt-2 h-1 overflow-hidden rounded-full bg-muted"
      >
        <div className="h-full rounded-full bg-destructive" style={{ width: `${ratio * 100}%` }} />
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <ActionButton
          onAction={() =>
            actions.postBoardAction({
              mission,
              kind: "breaker",
              msg: `Extend ${agent} cap by 10m (${breaker.current}/${breaker.limit} ${breaker.unit}).`,
              replyTo: message.id,
            })
          }
        >
          {gt`Extend 10m`}
        </ActionButton>
        <ActionButton
          onAction={() =>
            actions.postBoardAction({
              mission,
              kind: "handoff",
              msg: `Retire ${agent}: write HANDOFF.json and swap in a fresh worker.`,
              replyTo: message.id,
            })
          }
        >
          <RotateCcwIcon />
          {gt`Swap via HANDOFF.json`}
        </ActionButton>
      </div>
    </section>
  );
}

export function BestOfTwoCard({
  bestOfTwo,
  message,
  mission,
  actions,
}: {
  readonly bestOfTwo: BoardBestOfTwoMeta;
  readonly message: AgentChatMessage;
  readonly mission: string;
  readonly actions: AgentChatActions;
}) {
  const gt = useGT();
  const [localPick, setPicked] = useState<string | undefined>(undefined);
  const picked =
    bestOfTwo.pickedId ??
    bestOfTwo.candidates.find((candidate) => candidate.picked)?.id ??
    localPick;
  return (
    <section className={CARD}>
      <CardLabel icon={<GitCompareArrowsIcon />} className="text-foreground">
        {gt({ context: "compare two candidate solutions and pick one" })`Best of 2`}
      </CardLabel>
      <p className="mt-0.5 text-sm leading-snug text-muted-foreground">{bestOfTwo.prompt}</p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {bestOfTwo.candidates.map((candidate) => {
          const chosen = picked === candidate.id;
          return (
            <div
              key={candidate.id}
              className={cn(
                "flex min-w-0 flex-col rounded-md border p-2.5",
                chosen ? "border-primary bg-primary/4" : "border-border/70",
              )}
            >
              <div className="font-mono text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                {candidate.label}
              </div>
              <div className="mt-0.5 text-sm font-medium text-foreground">{candidate.headline}</div>
              <p className="mt-0.5 line-clamp-4 text-sm leading-snug text-muted-foreground">
                {candidate.summary}
              </p>
              {candidate.metrics && candidate.metrics.length > 0 ? (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {keyedStrings(candidate.metrics).map((metric) => (
                    <span
                      key={metric.key}
                      className="rounded bg-muted px-1.5 py-px font-mono text-2xs text-foreground/80"
                    >
                      {metric.value}
                    </span>
                  ))}
                </div>
              ) : null}
              <div className="mt-auto pt-2">
                {chosen ? (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-primary">
                    <CheckIcon className="size-3" />
                    {gt`Picked`}
                  </span>
                ) : (
                  <ActionButton
                    disabled={picked !== undefined}
                    onAction={() =>
                      actions
                        .postBoardAction({
                          mission,
                          kind: "best-of-2",
                          msg: `Pick ${candidate.label} (${candidate.id}) for ${bestOfTwo.decisionId}.`,
                          replyTo: message.id,
                        })
                        .then(() => setPicked(candidate.id))
                    }
                  >
                    {gt`Select ${{ label: candidate.label }}`}
                  </ActionButton>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function diffLineClass(line: string) {
  if (line.startsWith("+") && !line.startsWith("+++"))
    return "bg-success/8 text-success-foreground";
  if (line.startsWith("-") && !line.startsWith("---")) return "bg-destructive/8 text-destructive";
  if (line.startsWith("@@")) return "text-info-foreground";
  return "text-foreground/75";
}

export function MediaCard({ media }: { readonly media: BoardMediaMeta }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const image = media.kind === "image" ? imageSourceOf(media.url) : null;
  const [imageAllowed, allowImage] = useImageAllowed(image);
  const link = safeWebUrl(media.url);
  const diff = media.diffPreview ?? [];
  return (
    <section className="overflow-hidden rounded-md border border-border/70">
      {image?.kind === "external" && !imageAllowed ? (
        <ExternalImagePlaceholder host={image.host} onLoad={allowImage} className="max-h-56" />
      ) : image && imageAllowed ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? gt`Shrink preview` : gt`Enlarge preview`}
          onClick={() => setExpanded((open) => !open)}
          className="block w-full cursor-zoom-in bg-muted/40 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <img
            src={image.url}
            alt={media.title}
            loading="lazy"
            referrerPolicy="no-referrer"
            className={cn("mx-auto w-full object-contain", expanded ? "max-h-[70vh]" : "max-h-56")}
          />
        </button>
      ) : diff.length > 0 ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? gt`Collapse diff` : gt`Expand diff`}
          onClick={() => setExpanded((open) => !open)}
          className="block w-full text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <div
            className={cn(
              "overflow-hidden bg-muted/30 py-1 font-mono text-xs leading-normal",
              expanded ? "max-h-[60vh]" : "max-h-40",
            )}
          >
            {keyedStrings(diff).map((line) => (
              <div key={line.key} className={cn("truncate px-3", diffLineClass(line.value))}>
                {line.value.length > 0 ? line.value : " "}
              </div>
            ))}
          </div>
        </button>
      ) : null}
      <footer className="flex min-w-0 items-center gap-2 border-t border-border/60 px-3 py-1.5 text-xs first:border-t-0">
        <span className="min-w-0 truncate font-medium text-foreground">{media.title}</span>
        {media.badge ? (
          <span className="shrink-0 font-mono text-2xs font-semibold text-success-foreground">
            {media.badge}
          </span>
        ) : null}
        {link ? (
          <a
            href={link}
            target="_blank"
            rel="noreferrer noopener"
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-muted-foreground hover:text-foreground"
          >
            {gt`Open`}
            <ArrowUpRightIcon className="size-3" />
          </a>
        ) : media.path ? (
          <span className="ml-auto min-w-0 truncate font-mono text-2xs text-muted-foreground">
            {media.path}
          </span>
        ) : null}
      </footer>
      {media.caption ? (
        <p className="px-3 pb-2 text-xs text-muted-foreground">{media.caption}</p>
      ) : null}
    </section>
  );
}

export function HandoffChip({ handoff }: { readonly handoff: BoardHandoffMeta }) {
  const gt = useGT();
  const context =
    handoff.contextUsedK !== undefined && handoff.contextLimitK !== undefined
      ? ` · ${handoff.contextUsedK}K/${handoff.contextLimitK}K`
      : "";
  return (
    <div className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-border/70 bg-muted/30 px-2 py-1 text-xs text-muted-foreground">
      <RotateCcwIcon className="size-3 shrink-0" />
      <span className="min-w-0 truncate">
        {handoff.nextOwner
          ? gt`${{ agent: handoff.retiredAgent }} retired, handed to ${{ next: handoff.nextOwner }}`
          : gt`${{ agent: handoff.retiredAgent }} retired`}
        <span className="font-mono">
          {" · "}
          {handoff.handoffPath}
          {context}
        </span>
      </span>
    </div>
  );
}

function hasCards(message: AgentChatMessage) {
  return Boolean(
    message.pointer ||
    message.verifier ||
    message.audit ||
    message.breaker ||
    message.bestOfTwo ||
    message.media ||
    message.handoff ||
    message.approvalAction,
  );
}

/** The structured cards a message carries, in reading order. */
export function MessageCards({
  message,
  actions,
  fallbackMission,
  onAssignFix,
}: {
  readonly message: AgentChatMessage;
  readonly actions: AgentChatActions;
  readonly fallbackMission: string;
  readonly onAssignFix: (draft: string) => void;
}) {
  if (!hasCards(message)) return null;
  const mission = message.mission ?? fallbackMission;
  return (
    <div className="mt-1.5 flex max-w-2xl flex-col gap-2">
      {message.verifier ? <VerifierLine verifier={message.verifier} /> : null}
      {message.pointer ? <PointerCard pointer={message.pointer} /> : null}
      {message.media ? <MediaCard media={message.media} /> : null}
      {message.audit ? <AuditCard audit={message.audit} onAssignFix={onAssignFix} /> : null}
      {message.breaker ? (
        <BreakerCard
          breaker={message.breaker}
          message={message}
          mission={mission}
          actions={actions}
        />
      ) : null}
      {message.bestOfTwo ? (
        <BestOfTwoCard
          bestOfTwo={message.bestOfTwo}
          message={message}
          mission={mission}
          actions={actions}
        />
      ) : null}
      {message.handoff ? <HandoffChip handoff={message.handoff} /> : null}
      {message.approvalAction ? (
        <ApprovalCard
          key={message.approvalAction.requestId}
          approval={message.approvalAction}
          actions={actions}
        />
      ) : null}
    </div>
  );
}
