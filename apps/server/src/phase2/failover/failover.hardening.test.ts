import { assert, describe, it } from "@effect/vitest";
import {
  AccountEpoch,
  AccountHandleId,
  type AdapterFenceBoundary,
  type AdapterFenceToken,
  ProviderDriverKind,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Scheduler from "effect/Scheduler";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { makeHostAccountMutationQueue } from "./HostAccountMutationQueue.ts";
import * as FailoverService from "./service.ts";
import * as FailoverTestHooks from "./testHooks.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const ACCT_CLAUDE_A = AccountHandleId.make("acct-claude-a");
const ACCT_CLAUDE_B = AccountHandleId.make("acct-claude-b");
const ACCT_CODEX_A = AccountHandleId.make("acct-codex-a");

const BASE_TIME = DateTime.makeUnsafe("2026-12-16T12:00:00.000Z");

const ALL_FENCE_BOUNDARIES: ReadonlyArray<AdapterFenceBoundary> = [
  "event_sink",
  "projection_writer",
  "mcp_mutation",
  "tool_write_bridge",
  "descendant_ingress",
];

const makeFailoverTestLayer = (hooks: FailoverTestHooks.AccountFailoverTestHooks["Service"] = {}) =>
  FailoverService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        Layer.succeed(
          FailoverTestHooks.AccountFailoverTestHooks,
          FailoverTestHooks.AccountFailoverTestHooks.of(hooks),
        ),
      ),
    ),
  );

describe("Phase 2 Decision 3 — Failover Security & Concurrency Hardening", () => {
  it.effect(
    "revokes outgoing epoch in SQLite before onEpochDrain so AdapterFenceGuard rejects during drain and after drain failure with stale_account_fenced log",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        const drainStarted = yield* Deferred.make<void>();
        const releaseDrain = yield* Deferred.make<void>();
        const capturedWarnings: Array<unknown> = [];
        const logger = Logger.make(({ message }) => {
          capturedWarnings.push(message);
        });

        const threadId = ThreadId.make("thread-hardening-drain");
        const run1 = RunId.make("run-hardening-drain-1");
        const resetsAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 30 }));

        const testLayer = makeFailoverTestLayer({
          accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
          onEpochDrain: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(drainStarted, undefined);
              yield* Deferred.await(releaseDrain);
            }),
        }).pipe(Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })));

        yield* Effect.gen(function* () {
          const failover = yield* FailoverService.AccountFailoverService;
          const fenceGuard = yield* FailoverService.AdapterFenceGuard;
          const sql = yield* SqlClient.SqlClient;

          yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: run1,
          });

          const epoch1Token: AdapterFenceToken = {
            threadId,
            runId: run1,
            accountEpoch: AccountEpoch.make(1),
          };
          yield* fenceGuard.assertActive(epoch1Token, "event_sink");

          const failoverFiber = yield* failover
            .failoverBetweenTurns({
              threadId,
              runId: run1,
              providerDriver: CLAUDE_DRIVER,
              failedHandleId: ACCT_CLAUDE_A,
              expectedEpoch: AccountEpoch.make(1),
              resetsAt,
            })
            .pipe(Effect.forkChild);

          yield* Deferred.await(drainStarted);

          const duringDrainRows = yield* sql<{ readonly active_handle_id: string | null }>`
            SELECT active_handle_id
            FROM phase2_account_epochs
            WHERE thread_id = ${threadId}
          `;
          assert.strictEqual(duringDrainRows[0]?.active_handle_id, null);

          for (const boundary of ALL_FENCE_BOUNDARIES) {
            const err = yield* fenceGuard.assertActive(epoch1Token, boundary).pipe(Effect.flip);
            assert.strictEqual(err._tag, "StaleAccountFencedError");
            assert.strictEqual(err.boundary, boundary);
          }

          assert.isAtLeast(
            capturedWarnings.filter((msg) => JSON.stringify(msg).includes("stale_account_fenced"))
              .length,
            ALL_FENCE_BOUNDARIES.length,
          );

          // Interrupting during drain leaves the outgoing epoch permanently revoked.
          yield* Fiber.interrupt(failoverFiber);

          const afterInterruptRows = yield* sql<{
            readonly active_handle_id: string | null;
            readonly account_epoch: number;
          }>`
            SELECT active_handle_id, account_epoch
            FROM phase2_account_epochs
            WHERE thread_id = ${threadId}
          `;
          assert.strictEqual(afterInterruptRows[0]?.active_handle_id, null);
          assert.strictEqual(afterInterruptRows[0]?.account_epoch, 1);

          const postInterruptErr = yield* fenceGuard
            .assertActive(epoch1Token, "mcp_mutation")
            .pipe(Effect.flip);
          assert.strictEqual(postInterruptErr._tag, "StaleAccountFencedError");
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseDrain, undefined).pipe(Effect.ignore)),
          Effect.provide(testLayer),
        );
      }),
  );

  it.effect("revokes outgoing epoch before onEpochDrain on switchHumanAccount as well", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

      const drainStarted = yield* Deferred.make<void>();
      const releaseDrain = yield* Deferred.make<void>();
      const threadId = ThreadId.make("thread-hardening-human-drain");
      const run1 = RunId.make("run-hardening-human-1");
      const run2 = RunId.make("run-hardening-human-2");

      const testLayer = makeFailoverTestLayer({
        accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
        onEpochDrain: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(drainStarted, undefined);
            yield* Deferred.await(releaseDrain);
          }),
      });

      yield* Effect.gen(function* () {
        const failover = yield* FailoverService.AccountFailoverService;
        const fenceGuard = yield* FailoverService.AdapterFenceGuard;

        yield* failover.switchHumanAccount({
          threadId,
          providerDriver: CLAUDE_DRIVER,
          targetHandleId: ACCT_CLAUDE_A,
          activeRunId: run1,
        });

        const switchFiber = yield* failover
          .switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: run2,
          })
          .pipe(Effect.forkChild);

        yield* Deferred.await(drainStarted);

        const fenced = yield* fenceGuard
          .assertActive(
            { threadId, runId: run1, accountEpoch: AccountEpoch.make(1) },
            "tool_write_bridge",
          )
          .pipe(Effect.flip);
        assert.strictEqual(fenced._tag, "StaleAccountFencedError");

        yield* Deferred.succeed(releaseDrain, undefined);
        const switched = yield* Fiber.join(switchFiber);
        assert.strictEqual(switched.activeHandleId, ACCT_CLAUDE_B);
        assert.strictEqual(switched.accountEpoch, AccountEpoch.make(2));

        yield* fenceGuard.assertActive(
          { threadId, runId: run2, accountEpoch: AccountEpoch.make(2) },
          "tool_write_bridge",
        );
      }).pipe(
        Effect.ensuring(Deferred.succeed(releaseDrain, undefined).pipe(Effect.ignore)),
        Effect.provide(testLayer),
      );
    }),
  );

  it.effect(
    "enforces strict 1-try-per-account cap per chain even when resetsAt <= now or resetsAt === null (zero A<->B bounce)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const failover = yield* FailoverService.AccountFailoverService;

        // Case 1: resetsAt <= now (already expired) must still not bounce A <-> B.
        const threadPast = ThreadId.make("thread-hardening-past");
        const pastResetAt = DateTime.formatIso(
          DateTime.subtract(yield* DateTime.now, { minutes: 5 }),
        );

        yield* failover.switchHumanAccount({
          threadId: threadPast,
          providerDriver: CLAUDE_DRIVER,
          targetHandleId: ACCT_CLAUDE_A,
          activeRunId: RunId.make("run-past-1"),
        });

        const pastFirst = yield* failover.failoverBetweenTurns({
          threadId: threadPast,
          runId: RunId.make("run-past-2"),
          providerDriver: CLAUDE_DRIVER,
          failedHandleId: ACCT_CLAUDE_A,
          expectedEpoch: AccountEpoch.make(1),
          resetsAt: pastResetAt,
        });
        assert.strictEqual(pastFirst.state, "ROTATED");
        assert.strictEqual(pastFirst.activeHandleId, ACCT_CLAUDE_B);

        const pastSecond = yield* failover.failoverBetweenTurns({
          threadId: threadPast,
          runId: RunId.make("run-past-3"),
          providerDriver: CLAUDE_DRIVER,
          failedHandleId: ACCT_CLAUDE_B,
          expectedEpoch: pastFirst.accountEpoch,
          resetsAt: pastResetAt,
        });
        assert.strictEqual(pastSecond.state, "PAUSED_EXHAUSTED");
        assert.strictEqual(pastSecond.activeHandleId, null);
        assert.strictEqual(pastSecond.nextResetAt, null);

        yield* TestClock.adjust("60 minutes");
        const pastThird = yield* failover.failoverBetweenTurns({
          threadId: threadPast,
          runId: RunId.make("run-past-4"),
          providerDriver: CLAUDE_DRIVER,
          failedHandleId: ACCT_CLAUDE_B,
          expectedEpoch: pastSecond.accountEpoch,
          resetsAt: pastResetAt,
        });
        assert.strictEqual(pastThird.state, "PAUSED_EXHAUSTED");
        assert.strictEqual(pastThird.activeHandleId, null);

        // Human switch resets the chain cleanly.
        const humanReset = yield* failover.switchHumanAccount({
          threadId: threadPast,
          providerDriver: CLAUDE_DRIVER,
          targetHandleId: ACCT_CLAUDE_A,
          activeRunId: RunId.make("run-past-5"),
        });
        const afterHumanSwitch = yield* failover.failoverBetweenTurns({
          threadId: threadPast,
          runId: RunId.make("run-past-6"),
          providerDriver: CLAUDE_DRIVER,
          failedHandleId: ACCT_CLAUDE_A,
          expectedEpoch: humanReset.accountEpoch,
          resetsAt: pastResetAt,
        });
        assert.strictEqual(afterHumanSwitch.state, "ROTATED");
        assert.strictEqual(afterHumanSwitch.activeHandleId, ACCT_CLAUDE_B);

        // Case 2: resetsAt === null also pauses cleanly after 1 try per handle.
        const threadNull = ThreadId.make("thread-hardening-null");
        yield* failover.switchHumanAccount({
          threadId: threadNull,
          providerDriver: CLAUDE_DRIVER,
          targetHandleId: ACCT_CLAUDE_A,
          activeRunId: RunId.make("run-null-1"),
        });
        const nullFirst = yield* failover.failoverBetweenTurns({
          threadId: threadNull,
          runId: RunId.make("run-null-2"),
          providerDriver: CLAUDE_DRIVER,
          failedHandleId: ACCT_CLAUDE_A,
          expectedEpoch: AccountEpoch.make(1),
          resetsAt: null,
        });
        assert.strictEqual(nullFirst.state, "ROTATED");
        assert.strictEqual(nullFirst.activeHandleId, ACCT_CLAUDE_B);

        const nullSecond = yield* failover.failoverBetweenTurns({
          threadId: threadNull,
          runId: RunId.make("run-null-3"),
          providerDriver: CLAUDE_DRIVER,
          failedHandleId: ACCT_CLAUDE_B,
          expectedEpoch: nullFirst.accountEpoch,
          resetsAt: null,
        });
        assert.strictEqual(nullSecond.state, "PAUSED_EXHAUSTED");
        assert.strictEqual(nullSecond.activeHandleId, null);
        assert.strictEqual(nullSecond.nextResetAt, null);
      }).pipe(
        Effect.provide(
          makeFailoverTestLayer({
            accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
          }),
        ),
      ),
  );

  it.effect(
    "rejects mismatched providerDriver on an already-bound thread without overwriting provider_driver",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        const failover = yield* FailoverService.AccountFailoverService;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-hardening-provider-mismatch");

        yield* failover.switchHumanAccount({
          threadId,
          providerDriver: CLAUDE_DRIVER,
          targetHandleId: ACCT_CLAUDE_A,
          activeRunId: RunId.make("run-provider-1"),
        });

        const failoverMismatch = yield* failover
          .failoverBetweenTurns({
            threadId,
            runId: RunId.make("run-provider-2"),
            providerDriver: CODEX_DRIVER,
            failedHandleId: ACCT_CLAUDE_A,
            expectedEpoch: AccountEpoch.make(1),
            resetsAt: null,
          })
          .pipe(Effect.flip);
        assert.strictEqual(failoverMismatch._tag, "StaleAccountFencedError");

        const humanSwitchMismatch = yield* failover
          .switchHumanAccount({
            threadId,
            providerDriver: CODEX_DRIVER,
            targetHandleId: ACCT_CODEX_A,
            activeRunId: RunId.make("run-provider-3"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(humanSwitchMismatch._tag, "StaleAccountFencedError");

        const rows = yield* sql<{
          readonly provider_driver: string;
          readonly active_handle_id: string | null;
          readonly account_epoch: number;
        }>`
          SELECT provider_driver, active_handle_id, account_epoch
          FROM phase2_account_epochs
          WHERE thread_id = ${threadId}
        `;
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0]?.provider_driver, CLAUDE_DRIVER);
        assert.strictEqual(rows[0]?.active_handle_id, ACCT_CLAUDE_A);
        assert.strictEqual(rows[0]?.account_epoch, 1);
      }).pipe(
        Effect.provide(
          makeFailoverTestLayer({
            accountPool: new Map([
              [CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]],
              [CODEX_DRIVER, [ACCT_CODEX_A]],
            ]),
          }),
        ),
      ),
  );

  it.effect(
    "cleans up HostAccountMutationQueue lanes without refcount leaks under MaxOpsBeforeYield=3 interruption",
    () =>
      Effect.gen(function* () {
        const queue = makeHostAccountMutationQueue();
        const threadId = ThreadId.make("thread-hardening-queue");
        const holderEntered = yield* Deferred.make<void>();
        const releaseHolder = yield* Deferred.make<void>();

        const holder = yield* queue
          .withThreadLock(
            threadId,
            Deferred.succeed(holderEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseHolder)),
            ),
          )
          .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 3), Effect.forkChild);

        yield* Deferred.await(holderEntered);
        assert.strictEqual(yield* queue.activeLaneCount, 1);

        const waiters = yield* Effect.forEach(Array.from({ length: 12 }), () =>
          queue
            .withThreadLock(threadId, Effect.void)
            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 3), Effect.forkChild),
        );

        // Yield across op boundaries before interrupting both waiting and active fibers.
        yield* Effect.yieldNow;
        yield* Effect.forEach(waiters, Fiber.interrupt, { concurrency: "unbounded" });
        yield* Fiber.interrupt(holder);

        assert.strictEqual(yield* queue.activeLaneCount, 0);
      }),
  );

  it.effect(
    "preserves every attempt_count increment under concurrent recordCooldown and failoverBetweenTurns calls",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        const failover = yield* FailoverService.AccountFailoverService;
        const sql = yield* SqlClient.SqlClient;
        const resetsAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 30 }));

        const thread1 = ThreadId.make("thread-hardening-tx-1");
        const thread2 = ThreadId.make("thread-hardening-tx-2");
        yield* failover.switchHumanAccount({
          threadId: thread1,
          providerDriver: CLAUDE_DRIVER,
          targetHandleId: ACCT_CLAUDE_A,
          activeRunId: RunId.make("run-tx-1"),
        });
        yield* failover.switchHumanAccount({
          threadId: thread2,
          providerDriver: CLAUDE_DRIVER,
          targetHandleId: ACCT_CLAUDE_A,
          activeRunId: RunId.make("run-tx-2"),
        });

        yield* Effect.all(
          [
            failover.recordCooldown({
              handleId: ACCT_CLAUDE_A,
              providerDriver: CLAUDE_DRIVER,
              resetsAt,
            }),
            failover.recordCooldown({
              handleId: ACCT_CLAUDE_A,
              providerDriver: CLAUDE_DRIVER,
              resetsAt,
            }),
            failover.recordCooldown({
              handleId: ACCT_CLAUDE_A,
              providerDriver: CLAUDE_DRIVER,
              resetsAt,
            }),
            failover.failoverBetweenTurns({
              threadId: thread1,
              runId: RunId.make("run-tx-fail-1"),
              providerDriver: CLAUDE_DRIVER,
              failedHandleId: ACCT_CLAUDE_A,
              expectedEpoch: AccountEpoch.make(1),
              resetsAt,
            }),
            failover.failoverBetweenTurns({
              threadId: thread2,
              runId: RunId.make("run-tx-fail-2"),
              providerDriver: CLAUDE_DRIVER,
              failedHandleId: ACCT_CLAUDE_A,
              expectedEpoch: AccountEpoch.make(1),
              resetsAt,
            }),
          ],
          { concurrency: "unbounded" },
        );

        const rows = yield* sql<{ readonly attempt_count: number }>`
          SELECT attempt_count
          FROM phase2_account_cooldowns
          WHERE handle_id = ${ACCT_CLAUDE_A}
        `;
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0]?.attempt_count, 5);
      }).pipe(
        Effect.provide(
          makeFailoverTestLayer({
            accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
          }),
        ),
      ),
  );
});
