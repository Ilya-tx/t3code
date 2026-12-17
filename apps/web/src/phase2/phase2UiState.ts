import type { AtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  AccountEpoch,
  AccountHandleId,
  EffectClass,
  EnvironmentId,
  EventTriggerRule,
  FailoverState,
  IsoDateTime,
  LeaseGeneration,
  ParentEdgeId,
  ProviderDriverKind,
  ReadJobMemoryInput,
  RunId,
  ScheduledTaskId,
  ScopedSearchHit,
  ScopedSearchResult,
  SwitchHumanAccountInput,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

// Every atom defaults to empty, so each slot renders nothing until its pod feeds it data.

/** The slice of an environment RPC command a slot calls; tests pass plain fakes. */
export interface Phase2Command<Input, Success> extends AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: Input },
  Success,
  unknown
> {
  readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
}

/** The server fences Release on the epoch and pin the client last saw (contract pending). */
export interface Phase2SwitchHumanAccountInput extends SwitchHumanAccountInput {
  readonly expectedEpoch?: AccountEpoch;
  readonly expectedHandleId?: AccountHandleId;
}

/** Badges read sizes only; the server answers with empty contentMd (contract pending). */
export interface Phase2ReadJobMemoryInput extends ReadJobMemoryInput {
  readonly metadataOnly?: boolean;
}

export interface Phase2PastSessionHit extends ScopedSearchHit {
  readonly title: string;
  readonly projectName: string;
}

export interface Phase2PastSessions extends Omit<ScopedSearchResult, "hits"> {
  readonly query: string;
  /** The environment that answered; hits from any other environment never render. */
  readonly environmentId?: EnvironmentId;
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
  /** The thread the pool serves; Release and live status need it. */
  readonly threadId?: ThreadId;
  readonly activeRunId?: RunId | null;
  /** Where Release hands the thread; defaults to the first other ready account. */
  readonly fallbackHandleId?: AccountHandleId;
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
  | {
      readonly kind: "reconcile";
      readonly runId: RunId;
      readonly edgeId: ParentEdgeId;
      /** Review stays disabled without the environment that owns the edge. */
      readonly environmentId?: EnvironmentId;
      readonly expectedLeaseGeneration?: LeaseGeneration;
      readonly effectClass?: EffectClass;
    };

export const phase2BannerNoticesAtom = Atom.make<readonly Phase2BannerNotice[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("phase2:banner-notices"),
);
