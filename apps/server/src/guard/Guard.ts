// oxlint-disable-next-line effecttsgo/node-builtin-import -- Avoid retaining raw MCP arguments in synchronous admission checks.
import * as NodeCrypto from "node:crypto";

import { GuardFile, type ThreadId } from "@t3tools/contracts";
import {
  guardArgumentPaths,
  guardCommandPrograms,
  guardCommandWrites,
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
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  compileGuard,
  evaluateGuard,
  guardCommandCount,
  guardSeatForTags,
  type CompiledGuard,
} from "./guardEvaluate.ts";
import { guardRealPaths } from "./guardRealPath.ts";

const GUARD_FILE_ENV = "T3CODE_GUARD_FILE";
const INSTRUCTIONS_MAX_BYTES = 24_000;
const UNREADABLE_INSTRUCTIONS =
  "The house rules file could not be read. Ask the owner before any send, spend, deploy or delete.";
/** How long an approved MCP call may reach an MCP server T3 serves. */
const APPROVAL_LIFETIME_MS = 10 * 60_000;
const T3_MCP_SERVER = "t3-code";
const T3_DIRECT_MCP_SERVER = "t3-code-direct";
const WATCHDOG_RUN_TOOL = "watchdog_run";
const MAX_APPROVAL_KEYS = 256;
const MAX_MCP_COUNTED_KEYS = 128;
const MAX_ENTRIES_PER_KEY = 64;
const MAX_TURN_THREADS = 1024;
const LIVE_RUN_STATUSES = ["preparing", "starting", "running", "waiting"] as const;
const RUN_TURN_PREFIX = "run:";
const HOOK_TURN_PREFIX = "hook:";
const RUNLESS_TURN = "runless";

const runTurnKey = (runId: string) => `${RUN_TURN_PREFIX}${runId}`;
const hookTurnKey = (turn: string | null) =>
  turn === null ? RUNLESS_TURN : `${HOOK_TURN_PREFIX}${turn}`;
const isRunTurnKey = (turn: string) => turn.startsWith(RUN_TURN_PREFIX);

/** T3's direct server alias reaches T3's internal MCP server under `t3-code`. */
const canonicalMcpServer = (server: string | undefined): string | undefined =>
  server === T3_DIRECT_MCP_SERVER ? T3_MCP_SERVER : server;

const resolveMcpTarget = (input: Parameters<typeof guardMcpCall>[0]) => {
  const target = guardMcpCall(input);
  const mcpServer = canonicalMcpServer(target.mcpServer);
  return {
    ...target,
    ...(mcpServer === undefined ? {} : { mcpServer }),
  };
};

const isT3WatchdogRun = (call: Pick<GuardCall, "mcpServer" | "mcpTool">) =>
  canonicalMcpServer(call.mcpServer) === T3_MCP_SERVER && call.mcpTool === WATCHDOG_RUN_TOOL;

const hasExecutableCommand = (command: string | undefined): boolean =>
  command !== undefined && command.trim() !== "";

const trimMap = <K, V>(map: Map<K, V>, max: number) => {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
};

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
  ) ?? "";

const argsDigest = (value: unknown): string =>
  NodeCrypto.createHash("sha256").update(canonicalJson(value)).digest("hex");

const mcpCallKey = (threadId: ThreadId, call: GuardCall) => {
  const server = canonicalMcpServer(call.mcpServer);
  return [
    threadId,
    server === undefined ? "" : `s:${server}`,
    call.mcpTool,
    argsDigest(call.mcpArguments ?? call.raw),
  ].join("\u0000");
};

const approvalKey = (threadId: ThreadId, call: GuardCall, decision: GuardDecision) =>
  [mcpCallKey(threadId, call), decision.verdict === "allow" ? undefined : decision.ruleId].join(
    "\u0000",
  );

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
    /**
     * Internal execution check for receipt-bound MCP calls. Enforces the exact same approval and
     * budget rules as `checkMcp` and remembers a consumed `ask` approval for `receiptKey`.
     */
    readonly checkMcpForReceipt?: (input: {
      readonly threadId: ThreadId;
      readonly server: string;
      readonly tool: string;
      readonly args: unknown;
      readonly receiptKey: string;
    }) => Effect.Effect<GuardDecision>;
    /**
     * Internal non-mutating policy recheck for replaying a previously verified receipt. Never
     * consumes pending approvals or increments per-turn budgets.
     */
    readonly checkMcpReceiptReplay?: (input: {
      readonly threadId: ThreadId;
      readonly server: string;
      readonly tool: string;
      readonly args: unknown;
      readonly receiptKey?: string | undefined;
    }) => Effect.Effect<GuardDecision>;
  }
>()("t3/guard/Guard") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;

  const override = environment[GUARD_FILE_ENV]?.trim();
  const guardPath = override
    ? expandHomePath(override, home)
    : path.join(path.dirname(config.settingsPath), "guard.json");
  const logPath = path.join(path.dirname(guardPath), "guard.log.jsonl");

  let cached: { readonly version: string; readonly loaded: Loaded } | undefined;
  let lastGood: CompiledGuard | undefined;
  let policyEpoch = 0;
  let brokenPolicyError: string | undefined;
  const turns = new Map<
    ThreadId,
    {
      readonly turn: string;
      commands: number;
      /** Command counts already charged in `check`/`answered` for matching `checkMcp` calls. */
      readonly mcpCounted: Map<
        string,
        ReadonlyArray<{ readonly end: number; readonly commands: number }>
      >;
    }
  >();
  /** When each approval a person gave runs out, scoped to the turn that approved it. */
  const approvals = new Map<
    string,
    ReadonlyArray<{ readonly end: number; readonly turn: string }>
  >();
  /** Consumed `ask` approvals bound to a specific receipt key for unchanged-policy replay. */
  const approvedReplays = new Map<
    string,
    {
      readonly threadId: ThreadId;
      readonly approvalKey: string;
      readonly seat: string | undefined;
      readonly turn: string;
      readonly end: number;
      readonly policyEpoch: number;
    }
  >();
  /** Authoritative turn of each `ask` returned by `check`, so stale approvals cannot transfer. */
  const askTurns = new WeakMap<
    GuardDecision,
    { readonly threadId: ThreadId; readonly turn: string }
  >();
  /** Latest non-run (synthetic/runless) turn that asked on a thread, bounded fail-closed. */
  const askedTurns = new Map<ThreadId, string>();
  const missingInstructions = new Set<string>();
  const logPermit = yield* Semaphore.make(1);

  const decode = Effect.fnUntraced(function* (text: string) {
    const file = yield* decodeGuardFile(text);
    return yield* Effect.try({
      try: () => compileGuard(file),
      catch: (cause) => new GuardFileError({ path: guardPath, cause }),
    });
  });

  const clearOnDelete = () => {
    cached = undefined;
    lastGood = undefined;
    brokenPolicyError = undefined;
    policyEpoch += 1;
    approvals.clear();
    approvedReplays.clear();
    askedTurns.clear();
    turns.clear();
  };

  const broken = Effect.fnUntraced(function* (version: string, error: string) {
    if (cached?.version === version) return cached.loaded;
    approvals.clear();
    approvedReplays.clear();
    policyEpoch += 1;
    brokenPolicyError = error;
    yield* Effect.logError(
      lastGood === undefined
        ? "The guard file is broken, so every tool call asks."
        : "The guard file is broken, so its last good rules stay in force.",
      { path: guardPath, error },
    );
    const loaded: Loaded =
      lastGood === undefined ? { _tag: "Broken", error } : { _tag: "Guard", guard: lastGood };
    cached = { version, loaded };
    return loaded;
  });

  // Untraced: it runs before every tool call.
  const load = Effect.gen(function* () {
    const { mtime, size, ino } = yield* fileSystem.stat(guardPath);
    const version = `${Option.getOrUndefined(mtime)?.getTime()}:${size}:${Option.getOrUndefined(ino)}`;
    if (cached?.version === version) return cached.loaded;
    approvals.clear();
    approvedReplays.clear();
    return yield* fileSystem.readFileString(guardPath).pipe(
      Effect.flatMap(decode),
      Effect.map((guard): Loaded => {
        lastGood = guard;
        brokenPolicyError = undefined;
        policyEpoch += 1;
        const loaded: Loaded = { _tag: "Guard", guard };
        cached = { version, loaded };
        return loaded;
      }),
      Effect.catch((error) =>
        error._tag === "PlatformError" && error.reason._tag === "NotFound"
          ? Effect.sync(() => {
              clearOnDelete();
              return NONE;
            })
          : broken(version, errorText(error._tag === "GuardFileError" ? error.cause : error)),
      ),
    );
  }).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound"
          ? Effect.sync(() => {
              clearOnDelete();
              return NONE;
            })
          : broken(`unreadable:${error.reason._tag}`, error.reason._tag),
    }),
  );

  const seatOf = (guard: CompiledGuard, threadId: ThreadId) =>
    guard.seats.length === 0
      ? Effect.undefined
      : projections
          .findThread(threadId)
          .pipe(Effect.map((thread) => guardSeatForTags(guard, thread?.tags ?? [])));

  /** Where a thread works, which its call to an MCP server does not say. */
  const folderOf = Effect.fnUntraced(
    function* (threadId: ThreadId) {
      const thread = yield* projections.findThread(threadId);
      if (thread === null) return undefined;
      if (thread.worktreePath !== null) return thread.worktreePath;
      const project = yield* projects.get(thread.projectId);
      return Option.getOrUndefined(project)?.workspaceRoot;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("The guard could not find a thread's folder.", { cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

  /** Narrow indexed lookup for a thread's authoritative in-progress run (never scans history). */
  const liveRunOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const records = yield* projections
      .getThreadRecords(threadId, ["runs"], { runStatuses: LIVE_RUN_STATUSES })
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.undefined }));
    if (records === undefined || records.runs.length === 0) return undefined;
    let latest = records.runs[0]!;
    for (let index = 1; index < records.runs.length; index += 1) {
      const candidate = records.runs[index]!;
      if (
        candidate.ordinal > latest.ordinal ||
        (candidate.ordinal === latest.ordinal && candidate.id > latest.id)
      ) {
        latest = candidate;
      }
    }
    return String(latest.id);
  });

  const hasApprovalForThread = (threadId: ThreadId): boolean => {
    const prefix = `${threadId}\u0000`;
    for (const key of approvals.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  };

  const hasApprovedReplayForThread = (threadId: ThreadId): boolean => {
    for (const entry of approvedReplays.values()) {
      if (entry.threadId === threadId) return true;
    }
    return false;
  };

  const purgeStaleApprovals = (threadId: ThreadId, activeTurn: string) => {
    const prefix = `${threadId}\u0000`;
    for (const [key, entries] of approvals) {
      if (!key.startsWith(prefix)) continue;
      const matching = entries.filter((entry) => entry.turn === activeTurn);
      if (matching.length === 0) approvals.delete(key);
      else if (matching.length !== entries.length) approvals.set(key, matching);
    }
    for (const [receiptKey, entry] of approvedReplays) {
      if (entry.threadId === threadId && entry.turn !== activeTurn) {
        approvedReplays.delete(receiptKey);
      }
    }
  };

  const syncThreadTurn = (threadId: ThreadId, activeTurn: string) => {
    const existing = turns.get(threadId);
    if (existing !== undefined && existing.turn !== activeTurn) {
      turns.delete(threadId);
    }
    const askedTurn = askedTurns.get(threadId);
    if (askedTurn !== undefined && askedTurn !== activeTurn) {
      askedTurns.delete(threadId);
    }
    if (approvals.size > 0 || approvedReplays.size > 0) {
      purgeStaleApprovals(threadId, activeTurn);
    }
  };

  const resolveHookTurn = (
    threadId: ThreadId,
    hookTurn: string | null,
    liveRun: string | undefined,
  ): string => {
    if (liveRun !== undefined) return runTurnKey(liveRun);
    if (hookTurn !== null && turns.get(threadId)?.turn === runTurnKey(hookTurn)) {
      return runTurnKey(hookTurn);
    }
    return hookTurnKey(hookTurn);
  };

  const resolveServiceTurn = (threadId: ThreadId, liveRun: string | undefined): string => {
    if (liveRun !== undefined) return runTurnKey(liveRun);
    const existingTurn = turns.get(threadId)?.turn;
    if (existingTurn !== undefined && !isRunTurnKey(existingTurn)) return existingTurn;
    const existingAsked = askedTurns.get(threadId);
    if (existingAsked !== undefined && !isRunTurnKey(existingAsked)) return existingAsked;
    return RUNLESS_TURN;
  };

  const recordAskedTurn = (threadId: ThreadId, decision: GuardDecision, activeTurn: string) => {
    askTurns.set(decision, { threadId, turn: activeTurn });
    if (!isRunTurnKey(activeTurn)) {
      askedTurns.delete(threadId);
      askedTurns.set(threadId, activeTurn);
      trimMap(askedTurns, MAX_APPROVAL_KEYS);
    }
  };

  const budgetCapacityRefusal = (seat: string | undefined): GuardDecision => ({
    verdict: "deny",
    ruleId: "guard-budget",
    reason:
      "The guard is already tracking the maximum number of active command budgets, so this command could not be counted safely.",
    ...(seat === undefined ? {} : { seat }),
  });

  /** Reclaim completed ProjectionStore runs before refusing a new capped thread at table capacity. */
  const reclaimCompletedTurns = Effect.gen(function* () {
    const runBacked: Array<readonly [ThreadId, string]> = [];
    for (const [otherThreadId, state] of turns) {
      if (isRunTurnKey(state.turn)) {
        runBacked.push([otherThreadId, state.turn]);
      }
    }
    if (runBacked.length === 0) return;
    const liveShells = yield* projections.getShellSnapshot({ activityCandidatesOnly: true }).pipe(
      Effect.map(
        (snapshot) =>
          new Map(
            [...snapshot.threads, ...snapshot.archivedThreads].map((shell) => [shell.id, shell]),
          ),
      ),
      Effect.catchCause(() => Effect.undefined),
    );
    if (liveShells !== undefined) {
      const uncertainToCheck: Array<readonly [ThreadId, string]> = [];
      for (const [otherThreadId, trackedTurn] of runBacked) {
        const shell = liveShells.get(otherThreadId);
        if (shell === undefined) {
          turns.delete(otherThreadId);
          continue;
        }
        if (shell.activeRunId !== null) {
          if (runTurnKey(String(shell.activeRunId)) !== trackedTurn) {
            turns.delete(otherThreadId);
          }
          continue;
        }
        uncertainToCheck.push([otherThreadId, trackedTurn]);
      }
      if (turns.size < MAX_TURN_THREADS) return;
      for (const [otherThreadId, trackedTurn] of uncertainToCheck) {
        const liveRun = yield* liveRunOf(otherThreadId).pipe(
          Effect.catchCause(() => Effect.succeed("uncertain" as const)),
        );
        if (
          liveRun !== "uncertain" &&
          (liveRun === undefined || runTurnKey(liveRun) !== trackedTurn)
        ) {
          turns.delete(otherThreadId);
          if (turns.size < MAX_TURN_THREADS) return;
        }
      }
      return;
    }
    for (const [otherThreadId, trackedTurn] of runBacked) {
      const liveRun = yield* liveRunOf(otherThreadId).pipe(
        Effect.catchCause(() => Effect.succeed("uncertain" as const)),
      );
      if (
        liveRun !== "uncertain" &&
        (liveRun === undefined || runTurnKey(liveRun) !== trackedTurn)
      ) {
        turns.delete(otherThreadId);
        if (turns.size < MAX_TURN_THREADS) return;
      }
    }
  });

  const resolveWatchdogCwd = (ownCwd: unknown, baseCwd: string | undefined): string | undefined => {
    const safeBase = baseCwd !== undefined && path.isAbsolute(baseCwd) ? baseCwd : undefined;
    if (ownCwd === undefined || ownCwd === "") return safeBase;
    if (typeof ownCwd !== "string") return undefined;
    if (path.isAbsolute(ownCwd)) return path.normalize(ownCwd);
    return safeBase === undefined ? undefined : path.resolve(safeBase, ownCwd);
  };

  const resolveFromBase = (entry: string, baseCwd: string | undefined): string => {
    if (entry === "~" || entry.startsWith("~/") || path.isAbsolute(entry)) return entry;
    return baseCwd !== undefined && path.isAbsolute(baseCwd)
      ? `${baseCwd}${path.sep}${entry}`
      : entry;
  };

  const normalizeCall = Effect.fnUntraced(function* (
    threadId: ThreadId,
    call: GuardCall,
  ): Effect.fn.Return<GuardCall> {
    if (call.mcpTool === undefined) return call;
    const target = resolveMcpTarget({
      server: call.mcpServer,
      tool: call.mcpTool,
      args: call.mcpArguments ?? call.raw,
    });
    const unresolved = call.unresolved || target.unresolved ? { unresolved: true as const } : {};
    if (isT3WatchdogRun(target)) {
      const args = target.mcpArguments;
      const command =
        Predicate.hasProperty(args, "command") && typeof args.command === "string"
          ? args.command
          : "";
      const baseCwd = yield* folderOf(threadId);
      const ownCwd = Predicate.hasProperty(args, "cwd") ? args.cwd : undefined;
      const watchdogCwd = resolveWatchdogCwd(ownCwd, baseCwd);
      const paths = [...new Set([...(call.paths ?? []), ...guardArgumentPaths(args)])].map(
        (entry) => resolveFromBase(entry, baseCwd),
      );
      const writePaths = [...new Set([...(call.writePaths ?? []), ...guardCommandWrites(command)])];
      return {
        ...call,
        ...target,
        ...unresolved,
        kind: "command",
        command,
        cwd: watchdogCwd,
        paths,
        writePaths,
        raw: target.mcpArguments,
      };
    }
    if (
      target.mcpTool !== call.mcpTool ||
      target.mcpServer !== call.mcpServer ||
      (target.unresolved && !call.unresolved)
    ) {
      return {
        ...call,
        ...target,
        ...unresolved,
        paths: [...new Set([...(call.paths ?? []), ...guardArgumentPaths(target.mcpArguments)])],
        raw: target.mcpArguments,
      };
    }
    return call;
  });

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
          ...(call.command === undefined ? {} : { programs: guardCommandPrograms(call.command) }),
        });

  const realPathsOf = (call: GuardCall) =>
    Effect.forEach(
      new Set([...(call.paths ?? []), ...(call.writePaths ?? [])]),
      (written) =>
        Effect.map(
          Effect.promise(() => guardRealPaths(written, call.cwd, home)),
          (places) => [written, places] as const,
        ),
      { concurrency: 16 },
    ).pipe(Effect.map((found) => new Map(found)));

  const tryCountCommand = Effect.fnUntraced(function* (
    threadId: ThreadId,
    call: GuardCall,
    turn: string,
    hasCommandCap: boolean,
  ) {
    if (!hasCommandCap || call.kind !== "command" || !hasExecutableCommand(call.command)) {
      return { counted: true as const, added: 0 };
    }
    let count = turns.get(threadId);
    if (count === undefined) {
      if (turns.size >= MAX_TURN_THREADS) {
        yield* reclaimCompletedTurns;
      }
      if (turns.size >= MAX_TURN_THREADS) {
        return { counted: false as const, added: 0 };
      }
      count = { turn, commands: 0, mcpCounted: new Map() };
      turns.set(threadId, count);
    }
    const added = guardCommandCount(call.command ?? "");
    count.commands += added;
    return { counted: true as const, added };
  });

  const recordMcpCounted = Effect.fnUntraced(function* (
    threadId: ThreadId,
    call: GuardCall,
    commands: number,
  ) {
    if (call.mcpTool === undefined) return;
    const state = turns.get(threadId);
    if (state === undefined) return;
    const key = mcpCallKey(threadId, call);
    const now = yield* Clock.currentTimeMillis;
    for (const [other, entries] of state.mcpCounted) {
      const active = entries.filter(({ end }) => end > now);
      if (active.length === 0) state.mcpCounted.delete(other);
      else if (active.length !== entries.length) state.mcpCounted.set(other, active);
    }
    const existing = state.mcpCounted.get(key) ?? [];
    state.mcpCounted.delete(key);
    state.mcpCounted.set(key, [
      ...existing.slice(-(MAX_ENTRIES_PER_KEY - 1)),
      { end: now + APPROVAL_LIFETIME_MS, commands },
    ]);
    trimMap(state.mcpCounted, MAX_MCP_COUNTED_KEYS);
  });

  const peekMcpCounted = Effect.fnUntraced(function* (threadId: ThreadId, call: GuardCall) {
    if (call.mcpTool === undefined) return undefined;
    const state = turns.get(threadId);
    if (state === undefined) return undefined;
    const key = mcpCallKey(threadId, call);
    const now = yield* Clock.currentTimeMillis;
    const active = (state.mcpCounted.get(key) ?? []).filter(({ end }) => end > now);
    if (active.length === 0) state.mcpCounted.delete(key);
    else state.mcpCounted.set(key, active);
    return active[0];
  });

  const takeMcpCounted = Effect.fnUntraced(function* (threadId: ThreadId, call: GuardCall) {
    if (call.mcpTool === undefined) return false;
    const state = turns.get(threadId);
    if (state === undefined) return false;
    const key = mcpCallKey(threadId, call);
    const now = yield* Clock.currentTimeMillis;
    const [first, ...rest] = (state.mcpCounted.get(key) ?? []).filter(({ end }) => end > now);
    if (rest.length === 0) state.mcpCounted.delete(key);
    else state.mcpCounted.set(key, rest);
    return first !== undefined;
  });

  const decideState = Effect.fnUntraced(
    function* (
      loaded: Exclude<Loaded, { readonly _tag: "None" }>,
      threadId: ThreadId,
      call: GuardCall,
      options: {
        readonly hookTurn?: string | null;
        readonly activeTurn?: string;
        readonly useMcpCredit?: boolean;
      } = {},
    ) {
      if (loaded._tag === "Broken") {
        const activeTurn =
          options.activeTurn ??
          resolveHookTurn(threadId, options.hookTurn ?? null, yield* liveRunOf(threadId));
        syncThreadTurn(threadId, activeTurn);
        return {
          decision: {
            verdict: "ask",
            ruleId: "guard-file",
            reason: `guard file is broken: ${loaded.error}`,
          } satisfies GuardDecision,
          seat: undefined as string | undefined,
          hasCommandCap: false,
          activeTurn,
        };
      }
      const seat = yield* seatOf(loaded.guard, threadId);
      const seatConfig =
        seat === undefined ? undefined : loaded.guard.seats.find(({ name }) => name === seat);
      const hasCommandCap = seatConfig?.commands?.maxPerTurn !== undefined;
      let activeTurn = options.activeTurn;
      if (activeTurn !== undefined) {
        syncThreadTurn(threadId, activeTurn);
      } else if (
        options.hookTurn !== undefined &&
        ((hasCommandCap && call.kind === "command") ||
          turns.has(threadId) ||
          askedTurns.has(threadId) ||
          hasApprovalForThread(threadId) ||
          hasApprovedReplayForThread(threadId))
      ) {
        const liveRun = yield* liveRunOf(threadId);
        activeTurn = resolveHookTurn(threadId, options.hookTurn, liveRun);
        syncThreadTurn(threadId, activeTurn);
      }
      const count = turns.get(threadId);
      const credited = options.useMcpCredit ? yield* peekMcpCounted(threadId, call) : undefined;
      const commandsUsed =
        credited === undefined
          ? (count?.commands ?? 0)
          : Math.max(0, (count?.commands ?? 0) - credited.commands);
      const realPaths = yield* realPathsOf(call);
      const decision = evaluateGuard({
        guard: loaded.guard,
        call,
        seat,
        commandsUsed,
        places: { home, realPaths },
      });
      if (
        decision.verdict === "ask" &&
        activeTurn === undefined &&
        options.hookTurn !== undefined
      ) {
        const liveRun = yield* liveRunOf(threadId);
        activeTurn = resolveHookTurn(threadId, options.hookTurn, liveRun);
        syncThreadTurn(threadId, activeTurn);
      }
      return { decision, seat, hasCommandCap, activeTurn };
    },
    Effect.catchCause((cause) =>
      Effect.logError("The guard could not decide a tool call, so it asks.", { cause }).pipe(
        Effect.as({
          decision: {
            verdict: "ask",
            ruleId: "guard-error",
            reason: "The guard could not decide this call.",
          } satisfies GuardDecision,
          seat: undefined as string | undefined,
          hasCommandCap: false,
          activeTurn: undefined as string | undefined,
        }),
      ),
    ),
  );

  const check: Guard["Service"]["check"] = Effect.fnUntraced(function* (input) {
    const loaded = yield* load;
    if (loaded._tag === "None") return { verdict: "allow" };
    const call = yield* normalizeCall(input.threadId, input.call);
    const { decision, seat, hasCommandCap, activeTurn } = yield* decideState(
      loaded,
      input.threadId,
      call,
      { hookTurn: input.turn },
    );
    if (decision.verdict === "ask" && activeTurn !== undefined) {
      recordAskedTurn(input.threadId, decision, activeTurn);
    }
    if (decision.verdict === "allow" && activeTurn !== undefined) {
      const counted = yield* tryCountCommand(input.threadId, call, activeTurn, hasCommandCap);
      if (!counted.counted) {
        const refused = budgetCapacityRefusal(seat);
        yield* logCall(input.threadId, input.provider, call, refused, "deny");
        return refused;
      }
      if (counted.added > 0) yield* recordMcpCounted(input.threadId, call, counted.added);
    }
    yield* logCall(input.threadId, input.provider, call, decision, decision.verdict);
    return decision;
  });

  const answered: Guard["Service"]["answered"] = Effect.fn("Guard.answered")(function* (input) {
    const { threadId, provider, decision, approved } = input;
    const call = yield* normalizeCall(threadId, input.call);
    if (decision.verdict !== "ask") return decision;
    yield* logCall(threadId, provider, call, decision, approved ? "approved" : "declined");
    if (!approved) {
      return {
        ...decision,
        verdict: "deny",
        reason: `${decision.reason} The person declined it.`,
      };
    }
    const loaded = yield* load;
    if (loaded._tag === "None") {
      return { verdict: "allow" };
    }
    const liveRunResult = yield* liveRunOf(threadId).pipe(
      Effect.map((liveRun) => ({ _tag: "Ok" as const, liveRun })),
      Effect.catchCause((cause) =>
        Effect.logError("The guard could not verify the active turn for an approval.", {
          cause,
        }).pipe(Effect.as({ _tag: "Error" as const })),
      ),
    );
    if (liveRunResult._tag === "Error") {
      const refused = {
        verdict: "deny",
        ruleId: "guard-error",
        reason: "The guard could not verify the active turn for this approval.",
      } satisfies GuardDecision;
      yield* logCall(threadId, provider, call, refused, "deny");
      return refused;
    }
    const activeTurn = resolveServiceTurn(threadId, liveRunResult.liveRun);
    const askMeta = askTurns.get(decision);
    if (askMeta !== undefined && (askMeta.threadId !== threadId || askMeta.turn !== activeTurn)) {
      syncThreadTurn(threadId, activeTurn);
      const stale = {
        ...decision,
        verdict: "deny",
        reason: `${decision.reason} The turn that asked for approval is no longer active.`,
      } satisfies GuardDecision;
      yield* logCall(threadId, provider, call, stale, "deny");
      return stale;
    }
    const {
      decision: now,
      seat,
      hasCommandCap,
    } = yield* decideState(loaded, threadId, call, { activeTurn });
    if (now.verdict === "deny") {
      yield* logCall(threadId, provider, call, now, "deny");
      return now;
    }
    const counted = yield* tryCountCommand(threadId, call, activeTurn, hasCommandCap);
    if (!counted.counted) {
      const refused = budgetCapacityRefusal(seat);
      yield* logCall(threadId, provider, call, refused, "deny");
      return refused;
    }
    if (counted.added > 0) yield* recordMcpCounted(threadId, call, counted.added);
    if (call.mcpTool !== undefined) {
      const key = approvalKey(threadId, call, decision);
      const time = yield* Clock.currentTimeMillis;
      for (const [other, entries] of approvals) {
        const active = entries.filter(({ end }) => end > time);
        if (active.length === 0) approvals.delete(other);
        else if (active.length !== entries.length) approvals.set(other, active);
      }
      const existing = approvals.get(key) ?? [];
      approvals.delete(key);
      approvals.set(key, [
        ...existing.slice(-(MAX_ENTRIES_PER_KEY - 1)),
        { end: time + APPROVAL_LIFETIME_MS, turn: activeTurn },
      ]);
      trimMap(approvals, MAX_APPROVAL_KEYS);
    }
    return { verdict: "allow" };
  });

  /** An approval is good for one call within the turn that approved it. */
  const takeApproval = (key: string, activeTurn: string | undefined) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      if (activeTurn === undefined) return undefined;
      const entries = (approvals.get(key) ?? []).filter(({ end }) => end > now);
      const index = entries.findIndex(({ turn }) => turn === activeTurn);
      if (index === -1) {
        if (entries.length === 0) approvals.delete(key);
        else approvals.set(key, entries);
        return undefined;
      }
      const taken = entries[index]!;
      const rest = [...entries.slice(0, index), ...entries.slice(index + 1)];
      if (rest.length === 0) approvals.delete(key);
      else approvals.set(key, rest);
      return taken;
    });

  const recordApprovedReplay = (
    receiptKey: string,
    entry: {
      readonly threadId: ThreadId;
      readonly approvalKey: string;
      readonly seat: string | undefined;
      readonly turn: string;
      readonly end: number;
      readonly policyEpoch: number;
    },
  ) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      for (const [other, existing] of approvedReplays) {
        if (existing.end <= now) approvedReplays.delete(other);
      }
      approvedReplays.delete(receiptKey);
      if (entry.end > now) {
        approvedReplays.set(receiptKey, entry);
        trimMap(approvedReplays, MAX_APPROVAL_KEYS);
      }
    });

  const hasApprovedReplay = (
    receiptKey: string | undefined,
    expected: {
      readonly threadId: ThreadId;
      readonly approvalKey: string;
      readonly seat: string | undefined;
      readonly turn: string;
      readonly policyEpoch: number;
    },
  ) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      if (receiptKey === undefined) return false;
      const entry = approvedReplays.get(receiptKey);
      return (
        entry !== undefined &&
        entry.end > now &&
        entry.policyEpoch === expected.policyEpoch &&
        entry.threadId === expected.threadId &&
        entry.turn === expected.turn &&
        entry.seat === expected.seat &&
        entry.approvalKey === expected.approvalKey
      );
    });

  const buildMcpCall = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly server: string;
    readonly tool: string;
    readonly args: unknown;
  }): Effect.fn.Return<GuardCall> {
    const target = resolveMcpTarget(input);
    if (isT3WatchdogRun(target)) {
      return yield* normalizeCall(input.threadId, {
        kind: "mcp",
        tool: target.mcpTool ?? input.tool,
        ...target,
        raw: target.mcpArguments,
      });
    }
    const paths = guardArgumentPaths(target.mcpArguments);
    const cwd = paths.length === 0 ? undefined : yield* folderOf(input.threadId);
    const own = Predicate.hasProperty(target.mcpArguments, "cwd") ? target.mcpArguments.cwd : "";
    // Both readings are tested: the tool may not know the folder the call names.
    const expandedOwn = typeof own === "string" && own !== "" ? expandHomePath(own, home) : "";
    const ownFolder =
      expandedOwn === ""
        ? undefined
        : path.isAbsolute(expandedOwn)
          ? path.normalize(expandedOwn)
          : cwd !== undefined && path.isAbsolute(cwd)
            ? path.resolve(cwd, expandedOwn)
            : undefined;
    return {
      kind: "mcp",
      tool: target.mcpTool ?? input.tool,
      ...target,
      cwd,
      paths:
        ownFolder === undefined
          ? paths
          : [...paths, ...paths.map((each) => path.resolve(ownFolder, each))],
      raw: target.mcpArguments,
    };
  });

  const runCheckMcp = Effect.fnUntraced(function* (
    input: {
      readonly threadId: ThreadId;
      readonly server: string;
      readonly tool: string;
      readonly args: unknown;
    },
    receiptKey: string | undefined,
  ): Effect.fn.Return<GuardDecision> {
    const loaded = yield* load;
    if (loaded._tag === "None") {
      return { verdict: "allow" };
    }
    const call = yield* buildMcpCall(input);
    if (receiptKey !== undefined && (loaded._tag === "Broken" || brokenPolicyError !== undefined)) {
      const refused = {
        verdict: "deny",
        ruleId: "guard-file",
        reason: "The guard file is broken. This call requires a valid policy.",
      } satisfies GuardDecision;
      yield* logCall(input.threadId, "mcp", call, refused, "deny");
      return refused;
    }
    const liveRunResult = yield* liveRunOf(input.threadId).pipe(
      Effect.map((liveRun) => ({ _tag: "Ok" as const, liveRun })),
      Effect.catchCause((cause) =>
        Effect.logError("The guard could not verify the active turn for an MCP call.", {
          cause,
        }).pipe(Effect.as({ _tag: "Error" as const })),
      ),
    );
    if (liveRunResult._tag === "Error") {
      const refused = {
        verdict: "deny",
        ruleId: "guard-error",
        reason: "The guard could not verify the active turn for this call.",
      } satisfies GuardDecision;
      yield* logCall(input.threadId, "mcp", call, refused, "deny");
      return refused;
    }
    const activeTurn = resolveServiceTurn(input.threadId, liveRunResult.liveRun);
    const { decision, seat, hasCommandCap } = yield* decideState(loaded, input.threadId, call, {
      activeTurn,
      useMcpCredit: true,
    });
    const approvalMatchKey =
      decision.verdict === "ask" ? approvalKey(input.threadId, call, decision) : undefined;
    const takenApproval =
      approvalMatchKey !== undefined
        ? yield* takeApproval(approvalMatchKey, activeTurn)
        : undefined;
    const approved = takenApproval !== undefined;
    const countedByHook = yield* takeMcpCounted(input.threadId, call);
    if (decision.verdict === "allow" || approved) {
      if (!countedByHook) {
        const counted = yield* tryCountCommand(input.threadId, call, activeTurn, hasCommandCap);
        if (!counted.counted) {
          const refused = budgetCapacityRefusal(seat);
          yield* logCall(input.threadId, "mcp", call, refused, "deny");
          return refused;
        }
      }
      if (
        approved &&
        approvalMatchKey !== undefined &&
        receiptKey !== undefined &&
        brokenPolicyError === undefined &&
        loaded._tag === "Guard"
      ) {
        yield* recordApprovedReplay(receiptKey, {
          threadId: input.threadId,
          approvalKey: approvalMatchKey,
          seat,
          turn: takenApproval.turn,
          end: takenApproval.end,
          policyEpoch,
        });
      }
      return { verdict: "allow" };
    }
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

  const checkMcp: Guard["Service"]["checkMcp"] = (input) => runCheckMcp(input, undefined);

  const checkMcpForReceipt: NonNullable<Guard["Service"]["checkMcpForReceipt"]> = (input) =>
    runCheckMcp(input, input.receiptKey);

  const checkMcpReceiptReplay: NonNullable<Guard["Service"]["checkMcpReceiptReplay"]> =
    Effect.fnUntraced(function* (input) {
      const loaded = yield* load;
      if (loaded._tag === "None") {
        return { verdict: "allow" };
      }
      const call = yield* buildMcpCall(input);
      if (loaded._tag === "Broken" || brokenPolicyError !== undefined) {
        const detail = loaded._tag === "Broken" ? loaded.error : brokenPolicyError;
        const refused = {
          verdict: "deny",
          ruleId: "guard-file",
          reason: `guard file is broken: ${detail}`,
        } satisfies GuardDecision;
        yield* logCall(input.threadId, "mcp", call, refused, "deny");
        return refused;
      }
      const liveRunResult = yield* liveRunOf(input.threadId).pipe(
        Effect.map((liveRun) => ({ _tag: "Ok" as const, liveRun })),
        Effect.catchCause((cause) =>
          Effect.logError("The guard could not verify the active turn for an MCP receipt replay.", {
            cause,
          }).pipe(Effect.as({ _tag: "Error" as const })),
        ),
      );
      if (liveRunResult._tag === "Error") {
        const refused = {
          verdict: "deny",
          ruleId: "guard-error",
          reason: "The guard could not verify the active turn for this receipt.",
        } satisfies GuardDecision;
        yield* logCall(input.threadId, "mcp", call, refused, "deny");
        return refused;
      }
      const activeTurn = resolveServiceTurn(input.threadId, liveRunResult.liveRun);
      const evaluated = yield* Effect.gen(function* () {
        const seat = yield* seatOf(loaded.guard, input.threadId);
        const realPaths = yield* realPathsOf(call);
        const decision = evaluateGuard({
          guard: loaded.guard,
          call,
          seat,
          commandsUsed: 0,
          places: { home, realPaths },
        });
        return { decision, seat };
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("The guard could not verify replay policy for an MCP receipt.", {
            cause,
          }).pipe(
            Effect.as({
              decision: {
                verdict: "deny",
                ruleId: "guard-error",
                reason: "The guard could not verify replay policy for this receipt.",
              } satisfies GuardDecision,
              seat: undefined as string | undefined,
            }),
          ),
        ),
      );
      if (evaluated.decision.verdict === "allow") {
        return { verdict: "allow" };
      }
      if (evaluated.decision.verdict === "ask") {
        const replayApproved = yield* hasApprovedReplay(input.receiptKey, {
          threadId: input.threadId,
          approvalKey: approvalKey(input.threadId, call, evaluated.decision),
          seat: evaluated.seat,
          turn: activeTurn,
          policyEpoch,
        });
        if (replayApproved) {
          return { verdict: "allow" };
        }
        const refused = {
          ...evaluated.decision,
          verdict: "deny",
          reason: `${evaluated.decision.reason} T3 cannot verify a matching prior approval for this receipt under the current policy.`,
        } satisfies GuardDecision;
        yield* logCall(input.threadId, "mcp", call, refused, "deny");
        return refused;
      }
      yield* logCall(input.threadId, "mcp", call, evaluated.decision, "deny");
      return evaluated.decision;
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
    return UNREADABLE_INSTRUCTIONS;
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
      return [...new Set(texts)].filter((text) => text !== "").join("\n\n");
    },
    Effect.catchCause((cause) =>
      Effect.logError("The guard's instructions could not be read.", { cause }).pipe(
        Effect.as(UNREADABLE_INSTRUCTIONS),
      ),
    ),
  );

  return Guard.of({
    active: load.pipe(Effect.map((loaded) => loaded._tag !== "None")),
    check,
    answered,
    instructions,
    checkMcp,
    checkMcpForReceipt,
    checkMcpReceiptReplay,
  });
});

export const layer = Layer.effect(Guard, make);
