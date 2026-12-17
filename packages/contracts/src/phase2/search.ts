import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ProviderDriverKind } from "../providerInstance.ts";

export const GrantEpoch = NonNegativeInt.pipe(Schema.brand("GrantEpoch"));
export type GrantEpoch = typeof GrantEpoch.Type;

export const SensitivityScope = Schema.Literals([
  "internal_engineering",
  "client_confidential",
  "restricted_secret",
]);
export type SensitivityScope = typeof SensitivityScope.Type;

export const SearchProvenanceState = Schema.Literals(["clean", "mixed", "unknown"]);
export type SearchProvenanceState = typeof SearchProvenanceState.Type;

export const SearchVerificationState = Schema.Literals([
  "AUTH_SNAPSHOT",
  "FTS_MATCH",
  "PRE_RANK_FILTER",
  "REVERIFY",
  "EMIT",
  "SUPPRESS_ALL",
]);
export type SearchVerificationState = typeof SearchVerificationState.Type;

export const SearchProvenance = Schema.Struct({
  projectId: ProjectId,
  sensitivityScope: SensitivityScope,
  provenanceState: SearchProvenanceState,
  grantEpoch: GrantEpoch,
});
export type SearchProvenance = typeof SearchProvenance.Type;

export const ScopedSearchHit = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  providerDriver: ProviderDriverKind,
  sourceKind: Schema.Literals(["message", "turn_item", "subagent"]),
  snippet: Schema.String.check(Schema.isMaxLength(240)),
  rank: Schema.Finite,
  createdAt: Schema.NullOr(IsoDateTime),
  provenance: SearchProvenance,
});
export type ScopedSearchHit = typeof ScopedSearchHit.Type;

export const ScopedSearchInput = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  principalId: Schema.optionalKey(TrimmedNonEmptyString),
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type ScopedSearchInput = typeof ScopedSearchInput.Type;

export const ScopedSearchResult = Schema.Struct({
  grantEpoch: GrantEpoch,
  verificationState: Schema.Literals(["EMIT", "SUPPRESS_ALL"]),
  totalCount: NonNegativeInt,
  hits: Schema.Array(ScopedSearchHit),
});
export type ScopedSearchResult = typeof ScopedSearchResult.Type;

export const SyncSearchIncrementalInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  maxEntries: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 }))),
});
export type SyncSearchIncrementalInput = typeof SyncSearchIncrementalInput.Type;

export const SyncSearchIncrementalResult = Schema.Struct({
  indexedDocuments: NonNegativeInt,
  scrubbedSecrets: NonNegativeInt,
  skippedUnknownProvenance: NonNegativeInt,
});
export type SyncSearchIncrementalResult = typeof SyncSearchIncrementalResult.Type;

export const GrantSearchScopeInput = Schema.Struct({
  principalId: TrimmedNonEmptyString,
  projectId: ProjectId,
  sensitivityScope: SensitivityScope,
  revoke: Schema.optionalKey(Schema.Boolean),
});
export type GrantSearchScopeInput = typeof GrantSearchScopeInput.Type;

export const GrantSearchScopeResult = Schema.Struct({
  principalId: TrimmedNonEmptyString,
  projectId: ProjectId,
  sensitivityScope: SensitivityScope,
  grantEpoch: GrantEpoch,
  revokedAt: Schema.NullOr(IsoDateTime),
});
export type GrantSearchScopeResult = typeof GrantSearchScopeResult.Type;

export const ReclassifySearchScopeInput = Schema.Struct({
  projectId: ProjectId,
  sensitivityScope: SensitivityScope,
});
export type ReclassifySearchScopeInput = typeof ReclassifySearchScopeInput.Type;

export const ReclassifySearchScopeResult = Schema.Struct({
  projectId: ProjectId,
  sensitivityScope: SensitivityScope,
  grantEpoch: GrantEpoch,
  updatedAt: IsoDateTime,
});
export type ReclassifySearchScopeResult = typeof ReclassifySearchScopeResult.Type;

export class SearchGrantRevokedError extends Schema.TaggedError<SearchGrantRevokedError>()(
  "SearchGrantRevokedError",
  {
    expectedEpoch: GrantEpoch,
    observedEpoch: GrantEpoch,
  },
) {
  override get message(): string {
    return `Search grant epoch changed during query (${this.expectedEpoch} -> ${this.observedEpoch}); results suppressed.`;
  }
}

export class UnknownProvenanceError extends Schema.TaggedError<UnknownProvenanceError>()(
  "UnknownProvenanceError",
  {
    projectId: Schema.optionalKey(ProjectId),
    provenanceState: SearchProvenanceState,
  },
) {
  override get message(): string {
    return this.projectId === undefined
      ? `Search blocked because provenance is ${this.provenanceState}.`
      : `Search blocked for project ${this.projectId} because provenance is ${this.provenanceState}.`;
  }
}

export const ScopedSearchError = Schema.Union([SearchGrantRevokedError, UnknownProvenanceError]);
export type ScopedSearchError = typeof ScopedSearchError.Type;
