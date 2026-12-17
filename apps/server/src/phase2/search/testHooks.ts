import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

// Runs between FTS match and final grantEpoch/provenance re-verification, outside SQLite write locks.
export class ScopedSearchTestHooks extends Context.Service<
  ScopedSearchTestHooks,
  {
    readonly afterFtsMatch?: Effect.Effect<void>;
  }
>()("t3/phase2/search/testHooks/ScopedSearchTestHooks") {}
