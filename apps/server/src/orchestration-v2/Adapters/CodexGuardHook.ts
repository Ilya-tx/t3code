// oxlint-disable effecttsgo/node-builtin-import -- Codex PreToolUse hook server binds a local Unix domain socket with node:http.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";

/** Codex's app-server is never told of a tool call it does not ask about, but its hooks are. */
const CodexGuardHookInput = Schema.Struct({
  /** The root native thread, also for a subagent's call. */
  session_id: Schema.String,
  turn_id: Schema.String,
  cwd: Schema.String,
  tool_name: Schema.String,
  tool_input: Schema.Unknown,
  tool_use_id: Schema.String,
});
export type CodexGuardHookInput = typeof CodexGuardHookInput.Type;

/** Outlives any wait for a person; Codex's own limit on the hook is later still. */
const ANSWER_TIMEOUT_SECONDS = 82_800;
const HOOK_TIMEOUT_SECONDS = 86_400;

const shellQuoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The hook's command. Exit code 2 blocks the call, so a T3 that is gone blocks it. */
export const codexGuardHookCommand = (socketPath: string) =>
  `curl -sSf --max-time ${ANSWER_TIMEOUT_SECONDS} --unix-socket ${shellQuoted(socketPath)} --data-binary @- http://t3/ || { echo 'T3 guard did not answer.' >&2; exit 2; }`;

/** Declares the hook, which Codex does not run before it is trusted, so `hooks/list` names it. */
export const codexGuardHookArgs = (command: string): ReadonlyArray<string> => [
  "-c",
  `hooks.PreToolUse=[{hooks=[{type="command",timeout=${HOOK_TIMEOUT_SECONDS},command=${JSON.stringify(command)}}]}]`,
];

/** Thread config that trusts the hook for that thread; undefined when Codex does not list it. */
export function codexGuardThreadConfig(
  command: string,
  listed: CodexSchema.V2HooksListResponse,
): Readonly<Record<string, Schema.Json>> | undefined {
  const hook = listed.data
    .flatMap(({ hooks }) => hooks)
    .find((entry) => entry.handlerType === "command" && entry.command === command);
  return hook === undefined
    ? undefined
    : {
        "features.hooks": true,
        // No hook is told of a search of Codex's own. T3's search tools are guarded.
        web_search: "disabled",
        hooks: {
          PreToolUse: [{ hooks: [{ type: "command", timeout: HOOK_TIMEOUT_SECONDS, command }] }],
          state: { [hook.key]: { trusted_hash: hook.currentHash } },
        },
      };
}

/** Answers the hook at the socket; a refusal is the reason the agent reads. */
export const serveCodexGuardHook = Effect.fn("CodexGuardHook.serve")(function* <E, R>(
  socketPath: string,
  refusalOf: (hook: CodexGuardHookInput) => Effect.Effect<string | undefined, E, R>,
) {
  const listener = NodeHttp.createServer();
  const server = yield* NodeHttpServer.make(() => listener, { path: socketPath });
  yield* server.serve(
    HttpServerRequest.schemaBodyJson(CodexGuardHookInput).pipe(
      Effect.flatMap(refusalOf),
      Effect.map((reason) =>
        reason === undefined
          ? HttpServerResponse.empty()
          : HttpServerResponse.jsonUnsafe({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: reason,
              },
            }),
      ),
      // A hook Codex drops takes its question to the person with it.
      Effect.interruptible,
    ),
  );
  // Otherwise the listener waits for questions nobody is left to answer.
  yield* Effect.addFinalizer(() => Effect.sync(() => listener.closeAllConnections()));
});
