import type { AccountHandleId, AdapterFenceToken, ProviderDriverKind } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class AccountFailoverTestHooks extends Context.Service<
  AccountFailoverTestHooks,
  {
    /** Invoked after candidate selection and before entering the serialized commit transaction so concurrent human switches can advance humanFloorEpoch deterministically. */
    readonly beforeFailoverCommit?: Effect.Effect<void>;
    /** Invoked synchronously to drain the outgoing epoch before the replacement epoch fence token is opened or returned. */
    readonly onEpochDrain?: (token: AdapterFenceToken) => Effect.Effect<void>;
    /** Deterministic per-driver pool of opaque AccountHandleId candidates for tests. */
    readonly accountPool?: ReadonlyMap<ProviderDriverKind, ReadonlyArray<AccountHandleId>>;
  }
>()("t3/phase2/failover/testHooks/AccountFailoverTestHooks") {}
