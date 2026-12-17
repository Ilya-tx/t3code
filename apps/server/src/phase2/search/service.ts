import {
  GrantEpoch,
  type GrantSearchScopeInput,
  type GrantSearchScopeResult,
  type ReclassifySearchScopeInput,
  type ReclassifySearchScopeResult,
  type ScopedSearchError,
  type ScopedSearchInput,
  type ScopedSearchResult,
  type SyncSearchIncrementalInput,
  type SyncSearchIncrementalResult,
  UnknownProvenanceError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class ScopedSearchService extends Context.Service<
  ScopedSearchService,
  {
    readonly syncIncremental: (
      input: SyncSearchIncrementalInput,
    ) => Effect.Effect<SyncSearchIncrementalResult, ScopedSearchError>;
    readonly queryScoped: (
      input: ScopedSearchInput,
    ) => Effect.Effect<ScopedSearchResult, ScopedSearchError>;
    readonly grantScope: (
      input: GrantSearchScopeInput,
    ) => Effect.Effect<GrantSearchScopeResult, ScopedSearchError>;
    readonly reclassifyScope: (
      input: ReclassifySearchScopeInput,
    ) => Effect.Effect<ReclassifySearchScopeResult, ScopedSearchError>;
  }
>()("t3/phase2/search/service/ScopedSearchService") {}

const syncIncremental = Effect.fn("Phase2Search.syncIncremental")(function* (
  _input: SyncSearchIncrementalInput,
) {
  yield* Effect.void;
  return {
    indexedDocuments: 0,
    scrubbedSecrets: 0,
    skippedUnknownProvenance: 0,
  };
});

// Fails closed with zero counts/hits until Wave 1 Pod B enables grant-verified FTS5.
const queryScoped = Effect.fn("Phase2Search.queryScoped")(function* (_input: ScopedSearchInput) {
  yield* Effect.void;
  return {
    grantEpoch: GrantEpoch.make(0),
    verificationState: "SUPPRESS_ALL" as const,
    totalCount: 0,
    hits: [],
  };
});

const grantScope = Effect.fn("Phase2Search.grantScope")(function* (input: GrantSearchScopeInput) {
  return yield* new UnknownProvenanceError({
    projectId: input.projectId,
    provenanceState: "unknown",
  });
});

const reclassifyScope = Effect.fn("Phase2Search.reclassifyScope")(function* (
  input: ReclassifySearchScopeInput,
) {
  return yield* new UnknownProvenanceError({
    projectId: input.projectId,
    provenanceState: "unknown",
  });
});

export const layer = Layer.succeed(
  ScopedSearchService,
  ScopedSearchService.of({
    syncIncremental,
    queryScoped,
    grantScope,
    reclassifyScope,
  }),
);
