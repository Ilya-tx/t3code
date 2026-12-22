import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

export const SessionSearchInput = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type SessionSearchInput = typeof SessionSearchInput.Type;

/** The best match of one thread. */
export const SessionSearchHit = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  link: Schema.optionalKey(Schema.String),
  archived: Schema.Boolean,
  kind: Schema.Literals(["message", "command", "tool", "file", "error", "plan", "subagent"]),
  snippet: Schema.String.check(Schema.isMaxLength(240)),
  createdAt: IsoDateTime,
});
export type SessionSearchHit = typeof SessionSearchHit.Type;

export const SessionSearchResult = Schema.Struct({
  hits: Schema.Array(SessionSearchHit),
  /** Present while the first index build runs, when older history may still be missing. */
  indexing: Schema.optionalKey(Schema.Struct({ done: NonNegativeInt, total: NonNegativeInt })),
});
export type SessionSearchResult = typeof SessionSearchResult.Type;

export class SessionSearchError extends Schema.TaggedError<SessionSearchError>()(
  "SessionSearchError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Session search is unavailable.";
  }
}
