import type {
  AccountHandleId,
  EnvironmentId,
  EventTriggerRule,
  FailoverState,
  IsoDateTime,
  ParentEdgeId,
  ProviderDriverKind,
  RunId,
  ScheduledTaskId,
  ScopedSearchHit,
  ScopedSearchResult,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

// Every atom defaults to empty, so each slot renders nothing until its pod feeds it data.

export interface Phase2PastSessionHit extends ScopedSearchHit {
  readonly title: string;
  readonly projectName: string;
}

export interface Phase2PastSessions extends Omit<ScopedSearchResult, "hits"> {
  readonly query: string;
  readonly hits: readonly Phase2PastSessionHit[];
}

export const phase2SearchResultsAtom = Atom.make<Phase2PastSessions | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("phase2:search-results"),
);

export interface Phase2PoolAccount {
  readonly handleId: AccountHandleId;
  /** Opaque, user-chosen label; never an email or account id. */
  readonly label: string;
  readonly status: "active" | "cooling_down" | "exhausted";
  readonly resetsAt: IsoDateTime | null;
}

export interface Phase2AccountPool {
  readonly environmentId: EnvironmentId;
  readonly providerDriver: ProviderDriverKind;
  readonly state: FailoverState;
  readonly accounts: readonly Phase2PoolAccount[];
  readonly pinnedHandleId: AccountHandleId | null;
  readonly pausedUntil: IsoDateTime | null;
}

export const phase2FailoverPoolsAtom = Atom.make<readonly Phase2AccountPool[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("phase2:failover-pools"),
);

export type Phase2TaskTrigger =
  | {
      readonly kind: "event";
      readonly environmentId: EnvironmentId;
      readonly taskTitle: string;
      readonly rule: EventTriggerRule;
    }
  | {
      readonly kind: "unknown";
      readonly environmentId: EnvironmentId;
      readonly taskTitle: string;
      readonly taskId: ScheduledTaskId;
    };

export const phase2AutomationEventsAtom = Atom.make<readonly Phase2TaskTrigger[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("phase2:automation-events"),
);

export type Phase2BannerNotice =
  | { readonly kind: "failover"; readonly runId: RunId; readonly accountLabel: string }
  | { readonly kind: "reconcile"; readonly runId: RunId; readonly edgeId: ParentEdgeId };

export const phase2BannerNoticesAtom = Atom.make<readonly Phase2BannerNotice[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("phase2:banner-notices"),
);
