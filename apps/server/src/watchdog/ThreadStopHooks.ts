import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

type Hook = (threadId: ThreadId) => Effect.Effect<void>;

/**
 * Lets work a thread started outside its provider end when the user stops the thread or it moves
 * to another environment. The orchestrator signals; services that own such work register, so
 * neither depends on the other.
 */
export class ThreadStopHooks extends Context.Service<
  ThreadStopHooks,
  {
    readonly stopped: (threadId: ThreadId) => Effect.Effect<void>;
    /** Registered for the caller's scope. */
    readonly register: (hook: Hook) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/watchdog/ThreadStopHooks") {}

const make = Effect.sync(() => {
  const hooks = new Set<Hook>();
  return ThreadStopHooks.of({
    stopped: Effect.fn("ThreadStopHooks.stopped")(function* (threadId: ThreadId) {
      for (const hook of hooks) {
        yield* hook(threadId).pipe(Effect.ignoreCause({ log: true }));
      }
    }),
    register: Effect.fn("ThreadStopHooks.register")(function* (hook: Hook) {
      yield* Effect.acquireRelease(
        Effect.sync(() => hooks.add(hook)),
        () => Effect.sync(() => hooks.delete(hook)),
      );
    }),
  });
});

export const layer = Layer.effect(ThreadStopHooks, make);
