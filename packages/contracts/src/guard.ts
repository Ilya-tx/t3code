import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A guard verdict a rule can give. A call nothing matches is allowed. */
export const GuardRuleVerdict = Schema.Literals(["deny", "ask"]);
export type GuardRuleVerdict = typeof GuardRuleVerdict.Type;

/** Regular expressions, tested case-insensitively. Every field given must hit. */
export const GuardMatch = Schema.Struct({
  /** Shell text: the whole command and each of its segments. */
  command: Schema.optionalKey(TrimmedNonEmptyString),
  /** Files the call names. A command's words are not paths, except the files it redirects into. */
  path: Schema.optionalKey(TrimmedNonEmptyString),
  /** Paths the call writes. */
  writePath: Schema.optionalKey(TrimmedNonEmptyString),
  /** `server/tool` and the bare tool name. */
  mcpTool: Schema.optionalKey(TrimmedNonEmptyString),
  /** The provider's own tool name. */
  tool: Schema.optionalKey(TrimmedNonEmptyString),
  /** The whole input as JSON text. */
  any: Schema.optionalKey(TrimmedNonEmptyString),
}).check(
  Schema.makeFilter((match) =>
    Object.keys(match).length === 0 ? "A match needs at least one field." : true,
  ),
);
export type GuardMatch = typeof GuardMatch.Type;

export const GuardRule = Schema.Struct({
  id: TrimmedNonEmptyString,
  verdict: GuardRuleVerdict,
  reason: TrimmedNonEmptyString,
  match: GuardMatch,
  /** Cancels the rule when it hits. */
  unless: Schema.optionalKey(GuardMatch),
  /** Limits the rule to these seats. */
  seats: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type GuardRule = typeof GuardRule.Type;

export const GuardSeat = Schema.Struct({
  /** A thread with a tag starting with this sits here. */
  tagPrefix: TrimmedNonEmptyString,
  write: Schema.optionalKey(Schema.Literals(["allow", "deny"])),
  /** With `write: "deny"`, patterns for the absolute paths the seat may still write. */
  writeAllow: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  commands: Schema.optionalKey(
    Schema.Struct({
      maxPerTurn: Schema.optionalKey(NonNegativeInt),
      allow: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
    }),
  ),
  reason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type GuardSeat = typeof GuardSeat.Type;

/** `guard.json`, which decides agent tool calls and adds instructions. See docs/guard.md. */
export const GuardFile = Schema.Struct({
  version: Schema.Literal(1),
  instructions: Schema.optionalKey(
    Schema.Struct({
      all: Schema.optionalKey(TrimmedNonEmptyString),
      seats: Schema.optionalKey(Schema.Record(Schema.String, TrimmedNonEmptyString)),
    }),
  ),
  seats: Schema.optionalKey(Schema.Record(Schema.String, GuardSeat)),
  rules: Schema.optionalKey(Schema.Array(GuardRule)),
});
export type GuardFile = typeof GuardFile.Type;
