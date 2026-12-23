import {
  type AccountEpoch,
  AccountHandleId,
  type AdapterFenceBoundary,
} from "@t3tools/contracts/phase2/failover";
import type { ProviderSessionId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  ProviderSessionOpenError,
  type ProviderSessionManagerV2Shape,
} from "../../orchestration-v2/ProviderSessionManager.ts";
import { AdapterFenceGuard } from "./fenceGuard.ts";
import * as FailoverService from "./service.ts";

type Runtime = ProviderAdapter.ProviderAdapterSessionRuntime;
type BoundEpochs = Map<ThreadId, AccountEpoch>;

/**
 * Keeps sessions of a thread's replaced account from working on that thread: every runtime handed
 * out remembers the account epoch it was opened at, and an account switch detaches the thread's
 * sessions. Wraps the finished session manager so none of this lives inside it.
 */
export const wrap = Effect.fn("FencedSessions.wrap")(function* (
  inner: ProviderSessionManagerV2Shape,
) {
  const guard = Option.getOrUndefined(yield* Effect.serviceOption(AdapterFenceGuard));
  const failover = Option.getOrUndefined(
    yield* Effect.serviceOption(FailoverService.AccountFailoverService),
  );
  if (guard === undefined || failover === undefined) return inner;
  const agentScope = yield* AgentScope;

  /** The threads each session was opened for, with the epoch they had; an unbound thread has none. */
  const opened = new Map<ProviderSessionId, Map<ThreadId, AccountEpoch | undefined>>();
  /** Sessions a drain could not detach, so opening one again retries that first. */
  const undrained = new Map<ThreadId, Set<ProviderSessionId>>();
  const unboundHandles = new WeakMap<Runtime, Runtime>();

  const noteOpened = (
    threadId: ThreadId,
    providerSessionId: ProviderSessionId,
    epoch: AccountEpoch | undefined,
  ) => {
    let threads = opened.get(providerSessionId);
    if (threads === undefined) opened.set(providerSessionId, (threads = new Map()));
    threads.set(threadId, epoch);
  };

  const bind = (runtime: Runtime, epochs: BoundEpochs): Runtime => {
    const check = <E>(
      input: {
        readonly threadId: ThreadId;
        readonly boundary: AdapterFenceBoundary;
        readonly runtimeBoundary: "session_resume" | "turn_start";
        readonly runId?: RunId;
      },
      onStale: (cause: unknown) => E,
    ) =>
      Effect.suspend(() => {
        const expectedEpoch = epochs.get(input.threadId);
        return guard.verifyLiveBoundary({
          ...input,
          handleId: AccountHandleId.make(runtime.instanceId),
          ...(expectedEpoch === undefined ? {} : { expectedEpoch }),
        });
      }).pipe(
        Effect.map((epoch) => {
          if (epoch !== undefined && !epochs.has(input.threadId)) epochs.set(input.threadId, epoch);
          noteOpened(input.threadId, runtime.providerSessionId, epoch);
        }),
        Effect.mapError(onStale),
      );
    const checkTurn = (
      input: Pick<
        ProviderAdapter.ProviderAdapterTurnInput,
        "threadId" | "providerThread" | "runId"
      >,
    ) =>
      check(
        {
          threadId: input.threadId,
          runId: input.runId,
          boundary: "descendant_ingress",
          runtimeBoundary: "turn_start",
        },
        (cause) =>
          new ProviderAdapter.ProviderAdapterTurnStartError({
            driver: runtime.driver,
            threadId: input.threadId,
            providerThreadId: input.providerThread.id,
            runId: input.runId,
            cause,
            refusedBeforePrompt: true,
          }),
      );
    const { resumeTurn, compactThread } = runtime;
    return {
      ...runtime,
      // Pi replaces its session snapshot as metadata changes.
      get providerSession() {
        return runtime.providerSession;
      },
      ensureThread: (input) =>
        check(
          {
            threadId: input.threadId,
            boundary: "projection_writer",
            runtimeBoundary: "session_resume",
          },
          (cause) =>
            new ProviderAdapter.ProviderAdapterEnsureThreadError({
              driver: runtime.driver,
              threadId: input.threadId,
              cause,
            }),
        ).pipe(Effect.andThen(runtime.ensureThread(input))),
      resumeThread: (input) => {
        const threadId = input.threadId ?? input.providerThread.appThreadId;
        if (threadId == null) return runtime.resumeThread(input);
        return check(
          { threadId, boundary: "projection_writer", runtimeBoundary: "session_resume" },
          (cause) =>
            new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver: runtime.driver,
              providerSessionId: runtime.providerSessionId,
              providerThreadId: input.providerThread.id,
              cause,
            }),
        ).pipe(Effect.andThen(runtime.resumeThread(input)));
      },
      startTurn: (input) => checkTurn(input).pipe(Effect.andThen(runtime.startTurn(input))),
      ...(resumeTurn === undefined
        ? {}
        : {
            resumeTurn: (input) => checkTurn(input).pipe(Effect.andThen(resumeTurn(input))),
          }),
      ...(compactThread === undefined
        ? {}
        : {
            compactThread: (input) => checkTurn(input).pipe(Effect.andThen(compactThread(input))),
          }),
    };
  };

  const unbound = (runtime: Runtime) => {
    let handle = unboundHandles.get(runtime);
    if (handle === undefined) unboundHandles.set(runtime, (handle = bind(runtime, new Map())));
    return handle;
  };

  const detach = (threadId: ThreadId, providerSessionId: ProviderSessionId) =>
    inner.detach({
      providerSessionId,
      threadId,
      detail: `Account changed for thread ${threadId}.`,
      revokeMcpCredential: true,
    });

  const open: ProviderSessionManagerV2Shape["open"] = Effect.fn("FencedSessions.open")(
    function* (input) {
      const { threadId, providerSessionId } = input;
      const verify = (expectedEpoch?: AccountEpoch) =>
        guard
          .verifyLiveBoundary({
            threadId,
            boundary: "projection_writer",
            runtimeBoundary: "session_resume",
            handleId: AccountHandleId.make(input.modelSelection.instanceId),
            ...(expectedEpoch === undefined ? {} : { expectedEpoch }),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionOpenError({
                  instanceId: input.modelSelection.instanceId,
                  providerSessionId,
                  cause,
                }),
            ),
          );
      const before = yield* verify();
      const pending = undrained.get(threadId);
      if (pending !== undefined) {
        for (const staleId of pending) {
          const closing = detach(threadId, staleId).pipe(
            Effect.andThen(
              Effect.sync(() => {
                // Read again: a drain may have added sessions while this one closed.
                const left = new Set(undrained.get(threadId));
                left.delete(staleId);
                if (left.size === 0) undrained.delete(threadId);
                else undrained.set(threadId, left);
              }),
            ),
          );
          // Another account's session is fenced off already, so one that will not close can wait.
          yield* staleId === providerSessionId ? closing : closing.pipe(Effect.ignore);
        }
      }
      const runtime = yield* inner.open(input);
      for (const id of opened.keys()) if (!(yield* inner.isLive(id))) opened.delete(id);
      noteOpened(threadId, providerSessionId, before);
      // Opening is not under the thread's lock, so the account can change while a process starts.
      const epoch = yield* verify(before).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            const threads = opened.get(providerSessionId);
            threads?.delete(threadId);
            if (threads?.size === 0) opened.delete(providerSessionId);
          }).pipe(Effect.andThen(detach(threadId, providerSessionId).pipe(Effect.ignore))),
        ),
      );
      noteOpened(threadId, providerSessionId, epoch);
      return epoch === undefined ? unbound(runtime) : bind(runtime, new Map([[threadId, epoch]]));
    },
  );

  const get: ProviderSessionManagerV2Shape["get"] = (providerSessionId, options) =>
    inner.get(providerSessionId, options).pipe(
      Effect.map(
        Option.map((runtime) => {
          const epochs: BoundEpochs = new Map();
          for (const [threadId, epoch] of opened.get(providerSessionId) ?? []) {
            if (epoch !== undefined) epochs.set(threadId, epoch);
          }
          return epochs.size === 0 ? unbound(runtime) : bind(runtime, epochs);
        }),
      ),
    );

  yield* failover.registerSessionStopper(
    Effect.fn("FencedSessions.drain")(function* (threadId) {
      const sessions: Array<ProviderSessionId> = [];
      for (const [providerSessionId, threads] of opened) {
        if (threads.delete(threadId)) sessions.push(providerSessionId);
        if (threads.size === 0) opened.delete(providerSessionId);
      }
      yield* Effect.forEach(
        sessions,
        (providerSessionId) =>
          detach(threadId, providerSessionId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("phase2.failover.stop-provider-session-failed", {
                threadId,
                providerSessionId,
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.sync(() =>
                    undrained.set(
                      threadId,
                      new Set(undrained.get(threadId)).add(providerSessionId),
                    ),
                  ),
                ),
              ),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      );
      yield* agentScope
        .kill(threadId)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("phase2.failover.kill-agent-scope-failed", { threadId, cause }),
          ),
        );
    }),
  );

  return { ...inner, open, get } satisfies ProviderSessionManagerV2Shape;
});
