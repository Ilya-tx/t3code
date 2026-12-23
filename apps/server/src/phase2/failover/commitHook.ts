import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import { asServerDecided } from "./fenceGuard.ts";
import * as FailoverService from "./service.ts";

/**
 * Wraps an orchestrator commit so that a thread changing account drains the old one first, and
 * gets it back when the commit does not land. Other commits pass through.
 */
export const make = Effect.map(
  Effect.serviceOption(FailoverService.AccountFailoverService),
  (failover) =>
    (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
    <A, E, R>(commit: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
      const switches = new Map<ThreadId, ProviderInstanceId>();
      for (const event of events) {
        if (event.type === "thread.provider-switched") {
          switches.set(event.threadId, event.payload.providerInstanceId);
        }
      }
      const write = asServerDecided(commit);
      if (switches.size === 0 || Option.isNone(failover)) return write;

      const limitedRunId = (threadId: ThreadId) =>
        events.flatMap((event) =>
          event.type === "run.created" && event.threadId === threadId
            ? [event.payload.usageLimitContinuationOfRunId ?? null]
            : [],
        )[0] ?? null;
      // Cancelling between the drain and the commit would leave the thread without an account.
      return Effect.uninterruptible(
        Effect.gen(function* () {
          const undos: Array<Effect.Effect<void>> = [];
          const undo = Effect.suspend(() =>
            Effect.forEach(undos.toReversed(), (step) => step, { discard: true }),
          );
          return yield* Effect.gen(function* () {
            for (const [threadId, target] of switches) {
              undos.push(
                yield* failover.value.beginSwitch({
                  threadId,
                  target,
                  limitedRunId: limitedRunId(threadId),
                }),
              );
            }
            const result = yield* write;
            // A replayed command commits nothing.
            if (Predicate.hasProperty(result, "committed") && result.committed === false) {
              yield* undo;
            }
            return result;
          }).pipe(Effect.onError(() => undo));
        }),
      );
    },
);
