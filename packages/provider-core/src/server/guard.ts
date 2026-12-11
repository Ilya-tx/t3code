import type { ThreadId } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

/** One tool call in the shape every provider's calls are normalised to. */
export interface GuardCall {
  readonly kind: "command" | "write" | "read" | "mcp" | "other";
  /** The provider's own tool name. */
  readonly tool: string;
  readonly command?: string | undefined;
  /** Where relative paths start. */
  readonly cwd?: string | undefined;
  readonly paths?: ReadonlyArray<string> | undefined;
  readonly writePaths?: ReadonlyArray<string> | undefined;
  readonly mcpServer?: string | undefined;
  readonly mcpTool?: string | undefined;
  /** The arguments the MCP tool itself gets, which tie an approval to the call it was for. */
  readonly mcpArguments?: unknown;
  readonly raw: unknown;
}

export type GuardDecision =
  | { readonly verdict: "allow" }
  | {
      readonly verdict: "deny" | "ask";
      /** A rule's id, `seat:<name>:<what>`, or `guard-file` when the file cannot be read. */
      readonly ruleId: string;
      readonly reason: string;
      readonly seat?: string | undefined;
    };

export interface GuardSubject {
  readonly threadId: ThreadId;
  readonly provider: string;
  readonly call: GuardCall;
}

/** Decides provider tool calls from the server's `guard.json`. Inert without that file. */
export interface ProviderGuard {
  /** Whether a guard file exists. */
  readonly active: Effect.Effect<boolean>;
  /** `turn` is what `commands.maxPerTurn` counts within. */
  readonly check: (
    subject: GuardSubject & { readonly turn: string | null },
  ) => Effect.Effect<GuardDecision>;
  /** Records the person's answer to an `ask`. */
  readonly answered: (
    subject: GuardSubject & { readonly decision: GuardDecision; readonly approved: boolean },
  ) => Effect.Effect<void>;
  /** Text the thread's agent is given besides T3's own instructions; empty when there is none. */
  readonly instructions: (threadId: ThreadId) => Effect.Effect<string>;
}

/** What an agent reads when the guard refuses its call. */
export const guardRefusal = (decision: { readonly ruleId: string; readonly reason: string }) =>
  `T3 guard refused this call (${decision.ruleId}): ${decision.reason} Do not retry it another way.`;

/** `ls && git log` is `ls` and `git log`. Quotes are not read, so quoted separators split too. */
export function guardCommandSegments(command: string): ReadonlyArray<string> {
  return command
    .split(/&&|\|\||\|&|;|\||[\r\n]+|(?<![>&<])&(?![>&])/u)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");
}

/** Words of a shell command that look like paths, and those it redirects output into. */
export function guardCommandPaths(command: string): {
  readonly paths: ReadonlyArray<string>;
  readonly writePaths: ReadonlyArray<string>;
} {
  const paths = command
    .split(/[\s"'`=<>|;&()]+/u)
    .filter((word) => /^[.~]|\//u.test(word) && !/^https?:$|^[a-z]+:\/\//iu.test(word));
  const writePaths = [...command.matchAll(/>{1,2}\|?\s*["']?([^\s"'<>|;&()]+)/gu)].flatMap(
    ([, path]) => (path === undefined || path === "/dev/null" ? [] : [path]),
  );
  return { paths: [...new Set([...paths, ...writePaths])], writePaths: [...new Set(writePaths)] };
}

/** Top-level arguments of an MCP tool that name files. */
export function guardArgumentPaths(input: unknown): ReadonlyArray<string> {
  if (typeof input !== "object" || input === null) return [];
  return Object.entries(input).flatMap(([key, value]) => {
    if (!/path|file|dir|cwd/iu.test(key)) return [];
    const values: ReadonlyArray<unknown> = Array.isArray(value) ? value : [value];
    return values.filter((item): item is string => typeof item === "string" && item !== "");
  });
}
