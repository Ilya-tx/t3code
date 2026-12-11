import { GuardFile, type ThreadId } from "@t3tools/contracts";
import {
  guardMcpCall,
  type GuardCall,
  type GuardDecision,
  type ProviderGuard,
} from "@t3tools/provider-core/server/guard";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  compileGuard,
  evaluateGuard,
  guardSeatForTags,
  type CompiledGuard,
} from "./guardEvaluate.ts";

const GUARD_FILE_ENV = "T3CODE_GUARD_FILE";
const INSTRUCTIONS_MAX_BYTES = 24_000;
const LOGGED_COMMAND_MAX_CHARS = 200;
/** How long an approved MCP call may reach an MCP server T3 serves. */
const APPROVAL_LIFETIME_MS = 10 * 60_000;

const decodeGuardFile = Schema.decodeUnknownEffect(Schema.fromJsonString(GuardFile), {
  // A mistyped field would otherwise leave a rule that quietly does less than it says.
  onExcessProperty: "error",
});
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

class GuardFileError extends Schema.TaggedError<GuardFileError>()("GuardFileError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The guard file at ${this.path} cannot be used.`;
  }
}

type Loaded =
  | { readonly _tag: "None" }
  | { readonly _tag: "Broken"; readonly error: string }
  | { readonly _tag: "Guard"; readonly guard: CompiledGuard };

const NONE: Loaded = { _tag: "None" };

const ERROR_MAX_CHARS = 300;
const errorText = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause))
    .replaceAll(/\s+/g, " ")
    .slice(0, ERROR_MAX_CHARS);

/** Keys are sorted, so the same arguments written in another order are the same call. */
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value ?? {}, (_key, nested: unknown) =>
    typeof nested === "object" && nested !== null && !Array.isArray(nested)
      ? Object.fromEntries(
          Object.entries(nested).toSorted(([left], [right]) => (left < right ? -1 : 1)),
        )
      : nested,
  );

const approvalKey = (threadId: ThreadId, tool: string, args: unknown) =>
  `${threadId}\u0000${tool}\u0000${canonicalJson(args)}`;

export class Guard extends Context.Service<
  Guard,
  ProviderGuard & {
    /**
     * A call reaching an MCP server T3 serves. The provider's own hook asks the person first, so
     * an `ask` that arrives here without that approval is refused.
     */
    readonly checkMcp: (input: {
      readonly threadId: ThreadId;
      readonly server: string;
      readonly tool: string;
      readonly args: unknown;
    }) => Effect.Effect<GuardDecision>;
  }
>()("t3/guard/Guard") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;

  const override = environment[GUARD_FILE_ENV]?.trim();
  const guardPath = override
    ? expandHomePath(override, home)
    : path.join(path.dirname(config.settingsPath), "guard.json");
  const logPath = path.join(path.dirname(guardPath), "guard.log.jsonl");

  let cached: { readonly version: string; readonly loaded: Loaded } | undefined;
  const turns = new Map<ThreadId, { readonly turn: string | null; commands: number }>();
  const approvals = new Map<string, number>();
  const missingInstructions = new Set<string>();
  const logPermit = yield* Semaphore.make(1);

  const decode = Effect.fnUntraced(function* (text: string) {
    const file = yield* decodeGuardFile(text);
    return yield* Effect.try({
      try: () => compileGuard(file),
      catch: (cause) => new GuardFileError({ path: guardPath, cause }),
    });
  });

  // Untraced: it runs before every tool call.
  const load = Effect.gen(function* () {
    const { mtime, size, ino } = yield* fileSystem.stat(guardPath);
    const version = `${Option.getOrUndefined(mtime)?.getTime()}:${size}:${Option.getOrUndefined(ino)}`;
    if (cached?.version === version) return cached.loaded;
    const loaded = yield* fileSystem.readFileString(guardPath).pipe(
      Effect.flatMap(decode),
      Effect.map((guard): Loaded => ({ _tag: "Guard", guard })),
      Effect.catch((error) =>
        Effect.gen(function* () {
          const text = errorText(error._tag === "GuardFileError" ? error.cause : error);
          yield* Effect.logError("The guard file is broken, so every tool call asks.", {
            path: guardPath,
            error: text,
          });
          return { _tag: "Broken", error: text } satisfies Loaded;
        }),
      ),
    );
    cached = { version, loaded };
    return loaded;
  }).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        Effect.succeed<Loaded>(
          error.reason._tag === "NotFound" ? NONE : { _tag: "Broken", error: error.reason._tag },
        ),
    }),
  );

  const seatOf = (guard: CompiledGuard, threadId: ThreadId) =>
    guard.seats.length === 0
      ? Effect.undefined
      : projections
          .findThread(threadId)
          .pipe(Effect.map((thread) => guardSeatForTags(guard, thread?.tags ?? [])));

  const log = Effect.fn("Guard.log")(
    function* (entry: Record<string, unknown>) {
      const time = DateTime.formatIso(yield* DateTime.now);
      yield* fileSystem.writeFileString(logPath, `${encodeJson({ time, ...entry })}\n`, {
        flag: "a",
        mode: 0o600,
      });
    },
    logPermit.withPermit,
    Effect.catchCause((cause) => Effect.logWarning("Could not write the guard log.", { cause })),
  );

  const logCall = (
    threadId: ThreadId,
    provider: string,
    call: GuardCall,
    decision: GuardDecision,
    verdict: string,
  ) =>
    decision.verdict === "allow"
      ? Effect.void
      : log({
          threadId,
          seat: decision.seat ?? null,
          provider,
          tool: call.tool,
          ruleId: decision.ruleId,
          verdict,
          ...(call.command === undefined
            ? {}
            : { command: call.command.slice(0, LOGGED_COMMAND_MAX_CHARS) }),
        });

  const decide = Effect.fnUntraced(
    function* (threadId: ThreadId, call: GuardCall, turn?: string | null) {
      const loaded = yield* load;
      if (loaded._tag === "None") return { verdict: "allow" } satisfies GuardDecision;
      if (loaded._tag === "Broken") {
        return {
          verdict: "ask",
          ruleId: "guard-file",
          reason: `guard file is broken: ${loaded.error}`,
        } satisfies GuardDecision;
      }
      const seat = yield* seatOf(loaded.guard, threadId);
      let count = turns.get(threadId);
      if (turn !== undefined && (count === undefined || (turn !== null && count.turn !== turn))) {
        count = { turn, commands: 0 };
        turns.set(threadId, count);
      }
      const decision = evaluateGuard({
        guard: loaded.guard,
        call,
        seat,
        commandsUsed: count?.commands ?? 0,
        home,
      });
      if (count !== undefined && call.kind === "command" && decision.verdict !== "deny") {
        count.commands += 1;
      }
      return decision;
    },
    Effect.catchCause((cause) =>
      Effect.logError("The guard could not decide a tool call, so it asks.", { cause }).pipe(
        Effect.as<GuardDecision>({
          verdict: "ask",
          ruleId: "guard-error",
          reason: "The guard could not decide this call.",
        }),
      ),
    ),
  );

  const check: Guard["Service"]["check"] = Effect.fnUntraced(function* (input) {
    const decision = yield* decide(input.threadId, input.call, input.turn);
    yield* logCall(input.threadId, input.provider, input.call, decision, decision.verdict);
    return decision;
  });

  const answered: Guard["Service"]["answered"] = Effect.fn("Guard.answered")(function* (input) {
    const { threadId, call, approved } = input;
    if (approved && call.mcpTool !== undefined) {
      const key = approvalKey(threadId, call.mcpTool, call.mcpArguments ?? call.raw);
      const now = yield* Clock.currentTimeMillis;
      for (const [other, expires] of approvals) if (expires <= now) approvals.delete(other);
      approvals.set(key, now + APPROVAL_LIFETIME_MS);
    }
    yield* logCall(
      threadId,
      input.provider,
      call,
      input.decision,
      approved ? "approved" : "declined",
    );
  });

  // Kept until it expires: one call reaches T3 again when its client reconnects or the tool asks
  // for more input, and the provider's hook asks anew about a second call.
  const isApproved = (key: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => (approvals.get(key) ?? 0) > now);

  const checkMcp: Guard["Service"]["checkMcp"] = Effect.fnUntraced(function* (input) {
    const target = guardMcpCall(input);
    const call: GuardCall = {
      kind: "mcp",
      tool: target.mcpTool ?? input.tool,
      ...target,
      raw: target.mcpArguments,
    };
    const decision = yield* decide(input.threadId, call);
    if (decision.verdict === "allow") return decision;
    const key = approvalKey(input.threadId, call.tool, call.mcpArguments);
    if (decision.verdict === "ask" && (yield* isApproved(key))) return { verdict: "allow" };
    const refused = {
      ...decision,
      verdict: "deny",
      reason:
        decision.verdict === "deny"
          ? decision.reason
          : `${decision.reason} T3 was not shown an approval for this call, so it did not run.`,
    } satisfies GuardDecision;
    yield* logCall(input.threadId, "mcp", call, refused, "deny");
    return refused;
  });

  const readInstructions = Effect.fn("Guard.readInstructions")(function* (file: string) {
    const resolved = expandHomePath(file, home);
    const read = yield* fileSystem.readFile(resolved).pipe(Effect.option);
    if (Option.isSome(read)) {
      missingInstructions.delete(resolved);
      // Streaming leaves out a character the cap cut in half.
      return new TextDecoder()
        .decode(read.value.subarray(0, INSTRUCTIONS_MAX_BYTES), { stream: true })
        .trim();
    }
    if (!missingInstructions.has(resolved)) {
      missingInstructions.add(resolved);
      yield* Effect.logError("A guard instructions file cannot be read.", { path: resolved });
    }
    return "";
  });

  const instructions: Guard["Service"]["instructions"] = Effect.fn("Guard.instructions")(
    function* (threadId) {
      const loaded = yield* load;
      if (loaded._tag !== "Guard") return "";
      const { instructions: files } = loaded.guard.file;
      if (files === undefined) return "";
      const seat = yield* seatOf(loaded.guard, threadId);
      const chosen = [files.all, seat === undefined ? undefined : files.seats?.[seat]];
      const texts = yield* Effect.forEach(
        chosen.filter((file) => file !== undefined),
        readInstructions,
      );
      return texts.filter((text) => text !== "").join("\n\n");
    },
    Effect.catchCause((cause) =>
      Effect.logError("The guard's instructions could not be read.", { cause }).pipe(Effect.as("")),
    ),
  );

  return Guard.of({
    active: load.pipe(Effect.map((loaded) => loaded._tag !== "None")),
    check,
    answered,
    instructions,
    checkMcp,
  });
});

export const layer = Layer.effect(Guard, make);
