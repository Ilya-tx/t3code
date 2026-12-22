import type { AtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  AccountHandleId,
  EnvironmentId,
  FailoverState,
  IsoDateTime,
  ProviderDriverKind,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

/** The slice of an environment RPC command a slot calls; tests pass plain fakes. */
export interface Phase2Command<Input, Success> extends AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: Input },
  Success,
  unknown
> {
  readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
}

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
