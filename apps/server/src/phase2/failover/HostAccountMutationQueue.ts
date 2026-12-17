import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

export interface HostAccountMutationQueue {
  readonly withThreadLock: <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly activeLaneCount: Effect.Effect<number>;
}

export const makeHostAccountMutationQueue = (): HostAccountMutationQueue => {
  const lanes = new Map<ThreadId, { semaphore: Semaphore.Semaphore; users: number }>();

  return {
    withThreadLock: <A, E, R>(
      threadId: ThreadId,
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const entry = lanes.get(threadId) ?? {
            semaphore: Semaphore.makeUnsafe(1),
            users: 0,
          };
          lanes.set(threadId, entry);
          entry.users++;
          return entry;
        }),
        (entry) => entry.semaphore.withPermits(1)(effect),
        (entry) =>
          Effect.sync(() => {
            entry.users--;
            if (entry.users === 0) {
              lanes.delete(threadId);
            }
          }),
      ),
    activeLaneCount: Effect.sync(() => lanes.size),
  };
};
