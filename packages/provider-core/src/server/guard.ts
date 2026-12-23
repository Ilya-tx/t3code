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
  /**
   * Records the person's answer to an `ask` and gives what it comes to. An approved call is
   * decided again, so rules changed while the card was up still refuse it.
   */
  readonly answered: (
    subject: GuardSubject & { readonly decision: GuardDecision; readonly approved: boolean },
  ) => Effect.Effect<GuardDecision>;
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
    .split(/&&|\|\||\|&|;|\||[\r\n]+|(?<![>&<])&(?![>&])|\$\(|`/u)
    .map((segment) => segment.replaceAll(/^[\s'"(]+|[\s'")]+$/gu, ""))
    .filter((segment) => segment !== "");
}

const SHELL_CLOSERS = new Map([
  ["$(", ")"],
  ["${", "}"],
  ["$'", "$'"],
]);

/** The words of each part of a shell command, with quoted and substituted text left in its word. */
function shellParts(command: string): ReadonlyArray<ReadonlyArray<string>> {
  const parts: Array<Array<string>> = [[]];
  const open: Array<string> = [];
  let word = "";
  let isLastLine = false;
  const endWord = () => {
    if (word !== "") parts.at(-1)!.push(word);
    word = "";
  };
  const endPart = () => {
    endWord();
    parts.push([]);
  };
  for (let at = 0; at < command.length; at += 1) {
    const character = command[at]!;
    const pair = command.slice(at, at + 2);
    const inside = open.at(-1);
    if (character === "\\" && inside !== "'") {
      if (pair !== "\\\n") word += pair;
      at += 1;
    } else if (inside === "'" || inside === "$'" || inside === "`") {
      if (character === inside.at(-1)) open.pop();
      word += character;
    } else if (SHELL_CLOSERS.has(pair) && !(inside === '"' && pair === "$'")) {
      open.push(SHELL_CLOSERS.get(pair)!);
      word += pair;
      at += 1;
    } else if (character === '"' || character === "`") {
      if (inside === character) open.pop();
      else open.push(character);
      word += character;
    } else if (inside === '"') {
      word += character;
    } else if (character === "'" || character === "(") {
      open.push(character === "(" ? ")" : character);
      word += character;
    } else if (inside !== undefined) {
      if (character === inside) open.pop();
      word += character;
    } else if (character === "#" && word === "") {
      while (at + 1 < command.length && command[at + 1] !== "\n") at += 1;
    } else if (character === "\n" || character === "\r") {
      endPart();
      if (isLastLine) break;
    } else if (
      character === ";" ||
      character === "|" ||
      (character === "&" && !/[<>]$/u.test(word) && command[at + 1] !== ">")
    ) {
      endPart();
    } else if (/\s/u.test(character)) {
      endWord();
    } else {
      // The lines after a heredoc's are its text, not commands.
      if (pair === "<<") isLastLine = true;
      word += character;
    }
  }
  if (open.length > 0) word = "?";
  endWord();
  return parts;
}

/**
 * The program each part of a command runs, for a log that must hold none of its arguments: the
 * first word after any `NAME=value`, or `?` for one that is not plainly a name.
 */
export const guardCommandPrograms = (command: string): ReadonlyArray<string> =>
  shellParts(command).flatMap((words) => {
    const program = words.find((word) => !/^[A-Za-z_]\w*\+?=/u.test(word));
    return program === undefined ? [] : [/^[\w./~+-]+$/u.test(program) ? program : "?"];
  });

const QUOTED_OR_ESCAPED = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/gu;
const QUOTED_OR_REDIRECT =
  /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\[\s\S]|(&>>?|>>\|?|>\||>&|>)[ \t]*((?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s<>|;&()'"\\])+)/gu;

const unescapeQuoted = (text: string) => text.replaceAll(/\\(["\\$`])/gu, "$1");

/** The word a shell makes of `raw`. */
const shellWord = (raw: string) =>
  raw.replaceAll(
    QUOTED_OR_ESCAPED,
    (_, single?: string, double?: string, escaped?: string) =>
      single ??
      (double === undefined ? (escaped === "\n" ? "" : escaped!) : unescapeQuoted(double)),
  );

/** Files the command redirects into itself, and those only the text in its quotes would. */
function redirects(command: string): { readonly own: Set<string>; readonly quoted: Set<string> } {
  const own = new Set<string>();
  const quoted = new Set<string>();
  for (const [, single, double, operator, raw] of command.matchAll(QUOTED_OR_REDIRECT)) {
    const inner = single ?? (double === undefined ? undefined : unescapeQuoted(double));
    if (inner !== undefined) {
      const within = redirects(inner);
      for (const path of [...within.own, ...within.quoted]) quoted.add(path);
    } else if (raw !== undefined) {
      const path = shellWord(raw);
      if (path === "" || path === "/dev/null") continue;
      if (operator === ">&" && /^(?:\d+-?|-)$/u.test(path)) continue;
      own.add(path);
    }
  }
  return { own, quoted };
}

/**
 * Files a shell command redirects output into, those a quoted command inside it names as well. The
 * rest of its words may be a pattern, a message or an excluded name as easily as a file, so only
 * `command` rules test them.
 */
export const guardCommandWrites = (command: string): ReadonlyArray<string> => {
  const { own, quoted } = redirects(command);
  return [...new Set([...own, ...quoted])];
};

const RUNS_QUOTED_TEXT = /(?:^|[\s/;&|(`])(?:(?:ba|z|da|k|c|fi|s)?sh|eval)\s/u;

/**
 * The redirects of `guardCommandWrites` that may be plain text, such as the arrow in
 * `git log --format="%h -> %s"`. None when a shell may run what the quotes hold.
 */
export const guardCommandMaybeWrites = (command: string): ReadonlySet<string> =>
  RUNS_QUOTED_TEXT.test(command)
    ? new Set()
    : (({ own, quoted }) => new Set([...quoted].filter((path) => !own.has(path))))(
        redirects(command),
      );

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

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** Arguments of an MCP tool that name files, its own and one level in. */
export function guardArgumentPaths(input: unknown): ReadonlyArray<string> {
  if (!isObject(input)) return [];
  const nested = Object.values(input).flat().filter(isObject);
  const paths = [input, ...nested].flatMap((record) =>
    Object.entries(record).flatMap(([key, value]) => {
      if (!/path|file|dir|cwd/iu.test(key)) return [];
      const values: ReadonlyArray<unknown> = Array.isArray(value) ? value : [value];
      return values.filter((item): item is string => typeof item === "string" && item !== "");
    }),
  );
  return [...new Set(paths)];
}
