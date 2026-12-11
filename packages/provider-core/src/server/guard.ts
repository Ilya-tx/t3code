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
  /** The call runs another tool and does not say which, so it is never simply allowed. */
  readonly unresolved?: true | undefined;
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

/** Text cut at line ends into parts of at most `maxBytes`, for a channel that truncates past it. */
export function guardInstructionParts(text: string, maxBytes: number): ReadonlyArray<string> {
  const bytes = (part: string) => new TextEncoder().encode(part).byteLength;
  const parts: Array<string> = [];
  let part = "";
  for (const line of text.split(/(?<=\n)/u)) {
    if (bytes(part + line) <= maxBytes) {
      part += line;
      continue;
    }
    parts.push(part);
    part = "";
    for (const character of line) {
      if (bytes(part + character) > maxBytes) {
        parts.push(part);
        part = "";
      }
      part += character;
    }
  }
  return [...parts, part].map((each) => each.trim()).filter((each) => each !== "");
}

/**
 * `ls && git log` is `ls` and `git log`. Quotes are not read, so quoted separators split too, and
 * the ends are trimmed of them: `ssh host "cd x && sudo y"` holds `sudo y`.
 */
export function guardCommandSegments(command: string): ReadonlyArray<string> {
  return command
    .split(/&&|\|\||\|&|;|\||[\r\n]+|(?<![>&<])&(?![>&])/u)
    .map((segment) => segment.replaceAll(/^[\s'"]+|[\s'"]+$/gu, ""))
    .filter((segment) => segment !== "");
}

/**
 * Files a shell command redirects output into. The rest of its words may be a pattern, a message
 * or an excluded name as easily as a file, so only `command` rules test them.
 */
export const guardCommandWrites = (command: string): ReadonlyArray<string> => [
  ...new Set(
    [...command.matchAll(/>{1,2}\|?\s*["']?([^\s"'<>|;&()]+)/gu)].flatMap(([, path]) =>
      path === undefined || path === "/dev/null" ? [] : [path],
    ),
  ),
];

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};

interface McpTarget {
  readonly server?: string | undefined;
  readonly tool: string;
  readonly args: unknown;
}

/** Tools that run another MCP tool, and the tool each one's input names. */
const MCP_WRAPPERS = new Map<
  string,
  (call: McpTarget) => Omit<McpTarget, "tool"> & { tool: unknown }
>([
  [
    "tool_call",
    ({ server, args }) => ({
      server,
      tool: recordOf(args).name,
      args: recordOf(args).arguments ?? {},
    }),
  ],
  [
    "call_mcp_tool",
    ({ args }) => {
      const { ServerName, ToolName, Arguments } = recordOf(args);
      return {
        ...(typeof ServerName === "string" ? { server: ServerName.trim() } : {}),
        tool: ToolName,
        args: Arguments ?? {},
      };
    },
  ],
]);

/** An MCP call as the tool it ends up running. */
export function guardMcpCall(
  call: McpTarget,
): Pick<GuardCall, "mcpServer" | "mcpTool" | "mcpArguments" | "unresolved"> {
  const target = MCP_WRAPPERS.get(call.tool)?.(call);
  if (target === undefined || typeof target.tool !== "string" || target.tool.trim() === "") {
    return {
      ...(call.server === undefined ? {} : { mcpServer: call.server }),
      mcpTool: call.tool,
      mcpArguments: call.args,
      ...(target === undefined ? {} : { unresolved: true }),
    };
  }
  return guardMcpCall({ ...target, tool: target.tool.trim() });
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
