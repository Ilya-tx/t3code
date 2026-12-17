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
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as FailoverService from "./service.ts";
import * as FailoverTestHooks from "./testHooks.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const ACCT_CLAUDE_A = AccountHandleId.make("acct-claude-a");
const ACCT_CLAUDE_B = AccountHandleId.make("acct-claude-b");
const ACCT_CLAUDE_C = AccountHandleId.make("acct-claude-c");
const ACCT_CODEX_A = AccountHandleId.make("acct-codex-a");

const BASE_TIME = DateTime.makeUnsafe("2026-12-16T12:00:00.000Z");

const ALL_FENCE_BOUNDARIES: ReadonlyArray<AdapterFenceBoundary> = [
  "event_sink",
  "projection_writer",
  "mcp_mutation",
  "tool_write_bridge",
  "descendant_ingress",
];

const RAW_CREDENTIAL_PATTERN = /(?:sk-[a-z0-9]|bearer\s+|ghp_|xox[bap]-|token=|secret=)/i;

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

describe("Phase 2 Decision 3 — Multi-Account Failover & AdapterFenceGuard", () => {
  it.effect(
    "D3-01: rotates A->B cleanly between turns within same provider, persists epoch and cooldown, and rejects stale expectedEpoch",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        const failover = yield* FailoverService.AccountFailoverService;
        const fenceGuard = yield* FailoverService.AdapterFenceGuard;
        const sql = yield* SqlClient.SqlClient;

        const threadId = ThreadId.make("thread-d3-01");
        const run1 = RunId.make("run-d3-01-turn-1");
        const run2 = RunId.make("run-d3-01-turn-2");
        const resetsAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 30 }));

        const bound = yield* failover.switchHumanAccount({
          threadId,
          providerDriver: CLAUDE_DRIVER,
          targetHandleId: ACCT_CLAUDE_A,
          activeRunId: run1,
        });
        assert.strictEqual(bound.threadId, threadId);
        assert.strictEqual(bound.activeHandleId, ACCT_CLAUDE_A);
        assert.strictEqual(bound.accountEpoch, AccountEpoch.make(1));
        assert.strictEqual(bound.humanFloorEpoch, AccountEpoch.make(1));

        const rotated = yield* failover.failoverBetweenTurns({
          threadId,
          runId: run2,
          providerDriver: CLAUDE_DRIVER,
          failedHandleId: ACCT_CLAUDE_A,
          expectedEpoch: AccountEpoch.make(1),
          resetsAt,
        });
        assert.strictEqual(rotated.threadId, threadId);
        assert.strictEqual(rotated.state, "ROTATED");
        assert.strictEqual(rotated.activeHandleId, ACCT_CLAUDE_B);
        assert.notStrictEqual(rotated.activeHandleId, ACCT_CODEX_A);
        assert.strictEqual(rotated.accountEpoch, AccountEpoch.make(2));
        assert.deepStrictEqual(rotated.fenceToken, {
          threadId,
          runId: run2,
          accountEpoch: AccountEpoch.make(2),
        });

        const epochRows = yield* sql<{
          readonly thread_id: string;
          readonly provider_driver: string;
          readonly active_handle_id: string | null;
          readonly account_epoch: number;
          readonly human_floor_epoch: number;
          readonly active_run_id: string | null;
        }>`
          SELECT thread_id, provider_driver, active_handle_id, account_epoch, human_floor_epoch, active_run_id
          FROM phase2_account_epochs
          WHERE thread_id = ${threadId}
        `;
        assert.strictEqual(epochRows.length, 1);
        assert.strictEqual(epochRows[0]?.provider_driver, CLAUDE_DRIVER);
        assert.strictEqual(epochRows[0]?.active_handle_id, ACCT_CLAUDE_B);
        assert.strictEqual(epochRows[0]?.account_epoch, 2);
        assert.strictEqual(epochRows[0]?.human_floor_epoch, 1);
        assert.strictEqual(epochRows[0]?.active_run_id, run2);

        const cooldownRows = yield* sql<{
          readonly handle_id: string;
          readonly provider_driver: string;
          readonly resets_at: string | null;
          readonly attempt_count: number;
        }>`
          SELECT handle_id, provider_driver, resets_at, attempt_count
          FROM phase2_account_cooldowns
          WHERE handle_id = ${ACCT_CLAUDE_A}
        `;
        assert.strictEqual(cooldownRows.length, 1);
        assert.strictEqual(cooldownRows[0]?.provider_driver, CLAUDE_DRIVER);
        assert.strictEqual(cooldownRows[0]?.resets_at, resetsAt);
        assert.strictEqual(cooldownRows[0]?.attempt_count, 1);

        const status = yield* failover.getStatus({
          threadId,
          providerDriver: CLAUDE_DRIVER,
        });
        assert.strictEqual(status.threadId, threadId);
        assert.strictEqual(status.providerDriver, CLAUDE_DRIVER);
        assert.strictEqual(status.activeHandleId, ACCT_CLAUDE_B);
        assert.strictEqual(status.accountEpoch, AccountEpoch.make(2));
        assert.strictEqual(status.humanFloorEpoch, AccountEpoch.make(1));
        assert.strictEqual(status.activeRunId, run2);
        assert.isTrue(
          status.cooldowns.some(
            (cooldown) => cooldown.handleId === ACCT_CLAUDE_A && cooldown.resetsAt === resetsAt,
          ),
        );
        assert.isFalse(
          status.cooldowns.some((cooldown) => cooldown.providerDriver === CODEX_DRIVER),
        );
        assert.strictEqual(yield* fenceGuard.activeEpoch(threadId), AccountEpoch.make(2));

        const staleError = yield* failover
          .failoverBetweenTurns({
            threadId,
            runId: run2,
            providerDriver: CLAUDE_DRIVER,
            failedHandleId: ACCT_CLAUDE_A,
            expectedEpoch: AccountEpoch.make(1),
            resetsAt,
          })
          .pipe(Effect.flip);
        assert.isTrue(
          staleError._tag === "StaleAccountFencedError" ||
            staleError._tag === "HumanFloorBlockedError",
        );
        assert.isFalse(RAW_CREDENTIAL_PATTERN.test(staleError.message));

        const epochRowsAfterStale = yield* sql<{
          readonly active_handle_id: string | null;
          readonly account_epoch: number;
        }>`
          SELECT active_handle_id, account_epoch
          FROM phase2_account_epochs
          WHERE thread_id = ${threadId}
        `;
        assert.strictEqual(epochRowsAfterStale[0]?.active_handle_id, ACCT_CLAUDE_B);
        assert.strictEqual(epochRowsAfterStale[0]?.account_epoch, 2);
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
    "D3-02: blocks automatic failover with HumanFloorBlockedError when human switch advances humanFloorEpoch before commit",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        const enteredBeforeCommit = yield* Deferred.make<void>();
        const releaseBeforeCommit = yield* Deferred.make<void>();
        const autoFinished = yield* Deferred.make<void>();

        const threadId = ThreadId.make("thread-d3-02");
        const run1 = RunId.make("run-d3-02-turn-1");
        const run2 = RunId.make("run-d3-02-turn-2");
        const resetsAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 30 }));

        const testLayer = makeFailoverTestLayer({
          accountPool: new Map([
            [CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B, ACCT_CLAUDE_C]],
            [CODEX_DRIVER, [ACCT_CODEX_A]],
          ]),
          beforeFailoverCommit: Deferred.succeed(enteredBeforeCommit, undefined).pipe(
            Effect.andThen(Deferred.await(releaseBeforeCommit)),
          ),
        });

        yield* Effect.gen(function* () {
          const failover = yield* FailoverService.AccountFailoverService;
          const fenceGuard = yield* FailoverService.AdapterFenceGuard;
          const sql = yield* SqlClient.SqlClient;

          const initial = yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: run1,
          });
          assert.strictEqual(initial.accountEpoch, AccountEpoch.make(1));
          assert.strictEqual(initial.humanFloorEpoch, AccountEpoch.make(1));

          const autoFiber = yield* failover
            .failoverBetweenTurns({
              threadId,
              runId: run1,
              providerDriver: CLAUDE_DRIVER,
              failedHandleId: ACCT_CLAUDE_A,
              expectedEpoch: AccountEpoch.make(1),
              resetsAt,
            })
            .pipe(
              Effect.result,
              Effect.ensuring(Deferred.succeed(autoFinished, undefined).pipe(Effect.ignore)),
              Effect.forkChild,
            );

          const barrierState = yield* Effect.raceFirst(
            Deferred.await(enteredBeforeCommit).pipe(Effect.as("paused" as const)),
            Deferred.await(autoFinished).pipe(Effect.as("exited_before_barrier" as const)),
          );
          assert.strictEqual(barrierState, "paused");

          const humanSwitch = yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_C,
            activeRunId: run2,
          });
          assert.strictEqual(humanSwitch.threadId, threadId);
          assert.strictEqual(humanSwitch.activeHandleId, ACCT_CLAUDE_C);
          assert.strictEqual(humanSwitch.accountEpoch, AccountEpoch.make(2));
          assert.strictEqual(humanSwitch.humanFloorEpoch, AccountEpoch.make(2));

          yield* Deferred.succeed(releaseBeforeCommit, undefined);
          const autoOutcome = yield* Fiber.join(autoFiber);

          assert.strictEqual(autoOutcome._tag, "Failure");
          if (autoOutcome._tag === "Failure") {
            assert.strictEqual(autoOutcome.failure._tag, "HumanFloorBlockedError");
            if (autoOutcome.failure._tag === "HumanFloorBlockedError") {
              assert.strictEqual(autoOutcome.failure.threadId, threadId);
              assert.strictEqual(autoOutcome.failure.requestedEpoch, AccountEpoch.make(1));
              assert.strictEqual(autoOutcome.failure.humanFloorEpoch, AccountEpoch.make(2));
            }
          }

          const persisted = yield* sql<{
            readonly active_handle_id: string | null;
            readonly account_epoch: number;
            readonly human_floor_epoch: number;
            readonly active_run_id: string | null;
          }>`
            SELECT active_handle_id, account_epoch, human_floor_epoch, active_run_id
            FROM phase2_account_epochs
            WHERE thread_id = ${threadId}
          `;
          assert.strictEqual(persisted.length, 1);
          assert.strictEqual(persisted[0]?.active_handle_id, ACCT_CLAUDE_C);
          assert.strictEqual(persisted[0]?.account_epoch, 2);
          assert.strictEqual(persisted[0]?.human_floor_epoch, 2);
          assert.strictEqual(persisted[0]?.active_run_id, run2);

          const status = yield* failover.getStatus({
            threadId,
            providerDriver: CLAUDE_DRIVER,
          });
          assert.strictEqual(status.activeHandleId, ACCT_CLAUDE_C);
          assert.strictEqual(status.accountEpoch, AccountEpoch.make(2));
          assert.strictEqual(status.humanFloorEpoch, AccountEpoch.make(2));
          assert.strictEqual(yield* fenceGuard.activeEpoch(threadId), AccountEpoch.make(2));
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseBeforeCommit, undefined).pipe(Effect.ignore)),
          Effect.provide(testLayer),
        );
      }),
  );

  it.effect(
    "D3-03: pauses cleanly on pool exhaustion with max 1 try per account and re-enables cooled-down accounts after TestClock advances past resetsAt",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        const failover = yield* FailoverService.AccountFailoverService;
        const fenceGuard = yield* FailoverService.AdapterFenceGuard;
        const sql = yield* SqlClient.SqlClient;

        const threadId = ThreadId.make("thread-d3-03");
        const run1 = RunId.make("run-d3-03-turn-1");
        const run2 = RunId.make("run-d3-03-turn-2");
        const run3 = RunId.make("run-d3-03-turn-3");
        const resetsAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 30 }));

        const initial = yield* failover.switchHumanAccount({
          threadId,
          providerDriver: CLAUDE_DRIVER,
          targetHandleId: ACCT_CLAUDE_A,
          activeRunId: run1,
        });
        assert.strictEqual(initial.accountEpoch, AccountEpoch.make(1));

        const firstRotation = yield* failover.failoverBetweenTurns({
          threadId,
          runId: run1,
          providerDriver: CLAUDE_DRIVER,
          failedHandleId: ACCT_CLAUDE_A,
          expectedEpoch: AccountEpoch.make(1),
          resetsAt,
        });
        assert.strictEqual(firstRotation.state, "ROTATED");
        assert.strictEqual(firstRotation.activeHandleId, ACCT_CLAUDE_B);
        assert.strictEqual(firstRotation.accountEpoch, AccountEpoch.make(2));

        const exhaustedOutcome = yield* failover
          .failoverBetweenTurns({
            threadId,
            runId: run2,
            providerDriver: CLAUDE_DRIVER,
            failedHandleId: ACCT_CLAUDE_B,
            expectedEpoch: AccountEpoch.make(2),
            resetsAt,
          })
          .pipe(Effect.result);

        if (exhaustedOutcome._tag === "Success") {
          assert.strictEqual(exhaustedOutcome.success.threadId, threadId);
          assert.strictEqual(exhaustedOutcome.success.state, "PAUSED_EXHAUSTED");
          assert.notStrictEqual(exhaustedOutcome.success.activeHandleId, ACCT_CLAUDE_A);
          assert.notStrictEqual(exhaustedOutcome.success.activeHandleId, ACCT_CODEX_A);
          assert.strictEqual(exhaustedOutcome.success.fenceToken, null);
          assert.strictEqual(exhaustedOutcome.success.nextResetAt, resetsAt);
        } else {
          assert.strictEqual(exhaustedOutcome.failure._tag, "FailoverExhaustedError");
          if (exhaustedOutcome.failure._tag === "FailoverExhaustedError") {
            assert.strictEqual(exhaustedOutcome.failure.threadId, threadId);
            assert.strictEqual(exhaustedOutcome.failure.providerDriver, CLAUDE_DRIVER);
            assert.deepStrictEqual(
              [...exhaustedOutcome.failure.attemptedHandles].toSorted(),
              [ACCT_CLAUDE_A, ACCT_CLAUDE_B].toSorted(),
            );
            assert.strictEqual(exhaustedOutcome.failure.nextResetAt, resetsAt);
          }
        }

        const cooldownRows = yield* sql<{
          readonly handle_id: string;
          readonly resets_at: string | null;
          readonly attempt_count: number;
        }>`
          SELECT handle_id, resets_at, attempt_count
          FROM phase2_account_cooldowns
          WHERE provider_driver = ${CLAUDE_DRIVER}
          ORDER BY handle_id
        `;
        assert.deepStrictEqual(
          cooldownRows.map((row) => ({
            handle_id: row.handle_id,
            resets_at: row.resets_at,
            attempt_count: row.attempt_count,
          })),
          [
            { handle_id: ACCT_CLAUDE_A, resets_at: resetsAt, attempt_count: 1 },
            { handle_id: ACCT_CLAUDE_B, resets_at: resetsAt, attempt_count: 1 },
          ],
        );

        const statusWhileExhausted = yield* failover.getStatus({
          threadId,
          providerDriver: CLAUDE_DRIVER,
        });
        assert.notStrictEqual(statusWhileExhausted.activeHandleId, ACCT_CLAUDE_A);
        assert.notStrictEqual(statusWhileExhausted.activeHandleId, ACCT_CODEX_A);
        assert.isTrue(statusWhileExhausted.cooldowns.some((c) => c.handleId === ACCT_CLAUDE_A));
        assert.isTrue(statusWhileExhausted.cooldowns.some((c) => c.handleId === ACCT_CLAUDE_B));

        const epochWhileExhausted = yield* fenceGuard.activeEpoch(threadId);
        assert.strictEqual(epochWhileExhausted, statusWhileExhausted.accountEpoch);

        yield* TestClock.adjust("15 minutes");

        const stillExhausted = yield* failover
          .failoverBetweenTurns({
            threadId,
            runId: run2,
            providerDriver: CLAUDE_DRIVER,
            failedHandleId: ACCT_CLAUDE_B,
            expectedEpoch: epochWhileExhausted,
            resetsAt,
          })
          .pipe(Effect.result);
        if (stillExhausted._tag === "Success") {
          assert.strictEqual(stillExhausted.success.state, "PAUSED_EXHAUSTED");
          assert.notStrictEqual(stillExhausted.success.activeHandleId, ACCT_CLAUDE_A);
          assert.notStrictEqual(stillExhausted.success.activeHandleId, ACCT_CODEX_A);
        } else {
          assert.strictEqual(stillExhausted.failure._tag, "FailoverExhaustedError");
        }

        yield* TestClock.adjust("16 minutes");

        const epochBeforeRecovery = yield* fenceGuard.activeEpoch(threadId);
        const nextResetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 30 }));
        const recovered = yield* failover.failoverBetweenTurns({
          threadId,
          runId: run3,
          providerDriver: CLAUDE_DRIVER,
          failedHandleId: ACCT_CLAUDE_B,
          expectedEpoch: epochBeforeRecovery,
          resetsAt: nextResetAt,
        });
        assert.strictEqual(recovered.threadId, threadId);
        assert.strictEqual(recovered.state, "ROTATED");
        assert.strictEqual(recovered.activeHandleId, ACCT_CLAUDE_A);
        assert.strictEqual(recovered.accountEpoch, AccountEpoch.make(epochBeforeRecovery + 1));
        assert.deepStrictEqual(recovered.fenceToken, {
          threadId,
          runId: run3,
          accountEpoch: AccountEpoch.make(epochBeforeRecovery + 1),
        });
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
    "D3-03b: recordCooldown persists cooldowns that skip handles until TestClock advances past resetsAt",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        const failover = yield* FailoverService.AccountFailoverService;
        const fenceGuard = yield* FailoverService.AdapterFenceGuard;
        const sql = yield* SqlClient.SqlClient;

        const threadId = ThreadId.make("thread-d3-03b");
        const run1 = RunId.make("run-d3-03b-turn-1");
        const run2 = RunId.make("run-d3-03b-turn-2");
        const resetsAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 30 }));

        const recorded = yield* failover.recordCooldown({
          handleId: ACCT_CLAUDE_B,
          providerDriver: CLAUDE_DRIVER,
          resetsAt,
        });
        assert.strictEqual(recorded.handleId, ACCT_CLAUDE_B);
        assert.strictEqual(recorded.providerDriver, CLAUDE_DRIVER);
        assert.strictEqual(recorded.resetsAt, resetsAt);
        assert.isAtLeast(recorded.attemptCount, 1);

        const persistedCooldown = yield* sql<{
          readonly handle_id: string;
          readonly provider_driver: string;
          readonly resets_at: string | null;
        }>`
          SELECT handle_id, provider_driver, resets_at
          FROM phase2_account_cooldowns
          WHERE handle_id = ${ACCT_CLAUDE_B}
        `;
        assert.strictEqual(persistedCooldown.length, 1);
        assert.strictEqual(persistedCooldown[0]?.provider_driver, CLAUDE_DRIVER);
        assert.strictEqual(persistedCooldown[0]?.resets_at, resetsAt);

        const initial = yield* failover.switchHumanAccount({
          threadId,
          providerDriver: CLAUDE_DRIVER,
          targetHandleId: ACCT_CLAUDE_A,
          activeRunId: run1,
        });
        assert.strictEqual(initial.accountEpoch, AccountEpoch.make(1));

        const blockedOutcome = yield* failover
          .failoverBetweenTurns({
            threadId,
            runId: run1,
            providerDriver: CLAUDE_DRIVER,
            failedHandleId: ACCT_CLAUDE_A,
            expectedEpoch: AccountEpoch.make(1),
            resetsAt,
          })
          .pipe(Effect.result);
        if (blockedOutcome._tag === "Success") {
          assert.strictEqual(blockedOutcome.success.state, "PAUSED_EXHAUSTED");
          assert.notStrictEqual(blockedOutcome.success.activeHandleId, ACCT_CLAUDE_B);
          assert.notStrictEqual(blockedOutcome.success.activeHandleId, ACCT_CODEX_A);
        } else {
          assert.strictEqual(blockedOutcome.failure._tag, "FailoverExhaustedError");
        }

        yield* TestClock.adjust("31 minutes");

        const epochBeforeRetry = yield* fenceGuard.activeEpoch(threadId);
        const nextResetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 30 }));
        const rotated = yield* failover.failoverBetweenTurns({
          threadId,
          runId: run2,
          providerDriver: CLAUDE_DRIVER,
          failedHandleId: ACCT_CLAUDE_A,
          expectedEpoch: epochBeforeRetry,
          resetsAt: nextResetAt,
        });
        assert.strictEqual(rotated.state, "ROTATED");
        assert.strictEqual(rotated.activeHandleId, ACCT_CLAUDE_B);
        assert.strictEqual(rotated.accountEpoch, AccountEpoch.make(epochBeforeRetry + 1));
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
    "D3-04: synchronously drains epoch 1 via onEpochDrain before returning epoch 2 fence token and enforces AdapterFenceGuard across all 5 boundaries",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        const drainStarted = yield* Deferred.make<void>();
        const releaseDrain = yield* Deferred.make<void>();
        const failoverFinished = yield* Deferred.make<void>();
        const timeline = yield* Ref.make<ReadonlyArray<string>>([]);
        const drainedTokens = yield* Ref.make<ReadonlyArray<AdapterFenceToken>>([]);

        const threadId = ThreadId.make("thread-d3-04");
        const run1 = RunId.make("run-d3-04-turn-1");
        const resetsAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 30 }));

        const testLayer = makeFailoverTestLayer({
          accountPool: new Map([
            [CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]],
            [CODEX_DRIVER, [ACCT_CODEX_A]],
          ]),
          onEpochDrain: (token) =>
            Effect.gen(function* () {
              yield* Ref.update(drainedTokens, (tokens) => [...tokens, token]);
              yield* Ref.update(timeline, (events) => [
                ...events,
                `drain:start:epoch-${token.accountEpoch}`,
              ]);
              yield* Deferred.succeed(drainStarted, undefined);
              yield* Deferred.await(releaseDrain);
              yield* Ref.update(timeline, (events) => [
                ...events,
                `drain:complete:epoch-${token.accountEpoch}`,
              ]);
            }),
        });

        yield* Effect.gen(function* () {
          const failover = yield* FailoverService.AccountFailoverService;
          const fenceGuard = yield* FailoverService.AdapterFenceGuard;
          const sql = yield* SqlClient.SqlClient;

          const initial = yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: run1,
          });
          assert.strictEqual(initial.accountEpoch, AccountEpoch.make(1));

          const failoverFiber = yield* failover
            .failoverBetweenTurns({
              threadId,
              runId: run1,
              providerDriver: CLAUDE_DRIVER,
              failedHandleId: ACCT_CLAUDE_A,
              expectedEpoch: AccountEpoch.make(1),
              resetsAt,
            })
            .pipe(
              Effect.ensuring(Deferred.succeed(failoverFinished, undefined).pipe(Effect.ignore)),
              Effect.forkChild,
            );

          const drainState = yield* Effect.raceFirst(
            Deferred.await(drainStarted).pipe(Effect.as("draining" as const)),
            Deferred.await(failoverFinished).pipe(Effect.as("returned_without_drain" as const)),
          );
          assert.strictEqual(drainState, "draining");
          assert.isFalse(yield* Deferred.isDone(failoverFinished));

          yield* Deferred.succeed(releaseDrain, undefined);
          const rotated = yield* Fiber.join(failoverFiber);
          yield* Ref.update(timeline, (events) => [
            ...events,
            `rotated:epoch-${rotated.accountEpoch}`,
          ]);

          assert.strictEqual(rotated.state, "ROTATED");
          assert.strictEqual(rotated.activeHandleId, ACCT_CLAUDE_B);
          assert.strictEqual(rotated.accountEpoch, AccountEpoch.make(2));
          assert.deepStrictEqual(yield* Ref.get(drainedTokens), [
            {
              threadId,
              runId: run1,
              accountEpoch: AccountEpoch.make(1),
            },
          ]);
          assert.deepStrictEqual(yield* Ref.get(timeline), [
            "drain:start:epoch-1",
            "drain:complete:epoch-1",
            "rotated:epoch-2",
          ]);

          const epoch2Token = rotated.fenceToken;
          assert.isNotNull(epoch2Token);
          assert.deepStrictEqual(epoch2Token, {
            threadId,
            runId: run1,
            accountEpoch: AccountEpoch.make(2),
          });

          const staleEpoch1Token: AdapterFenceToken = {
            threadId,
            runId: run1,
            accountEpoch: AccountEpoch.make(1),
          };

          for (const boundary of ALL_FENCE_BOUNDARIES) {
            yield* fenceGuard.assertActive(epoch2Token, boundary);

            const fencedError = yield* fenceGuard
              .assertActive(staleEpoch1Token, boundary)
              .pipe(Effect.flip);
            assert.strictEqual(fencedError._tag, "StaleAccountFencedError");
            assert.strictEqual(fencedError.threadId, threadId);
            assert.strictEqual(fencedError.runId, run1);
            assert.strictEqual(fencedError.tokenEpoch, AccountEpoch.make(1));
            assert.strictEqual(fencedError.activeEpoch, AccountEpoch.make(2));
            assert.strictEqual(fencedError.boundary, boundary);
            if (fencedError.handleId !== undefined) {
              assert.isTrue(
                fencedError.handleId === ACCT_CLAUDE_A || fencedError.handleId === ACCT_CLAUDE_B,
              );
            }
            assert.isFalse(RAW_CREDENTIAL_PATTERN.test(fencedError.message));
            assert.isFalse(RAW_CREDENTIAL_PATTERN.test(JSON.stringify(fencedError)));
          }

          const persistedAfterStaleWrites = yield* sql<{
            readonly active_handle_id: string | null;
            readonly account_epoch: number;
            readonly human_floor_epoch: number;
            readonly active_run_id: string | null;
          }>`
            SELECT active_handle_id, account_epoch, human_floor_epoch, active_run_id
            FROM phase2_account_epochs
            WHERE thread_id = ${threadId}
          `;
          assert.strictEqual(persistedAfterStaleWrites.length, 1);
          assert.strictEqual(persistedAfterStaleWrites[0]?.active_handle_id, ACCT_CLAUDE_B);
          assert.strictEqual(persistedAfterStaleWrites[0]?.account_epoch, 2);
          assert.strictEqual(persistedAfterStaleWrites[0]?.human_floor_epoch, 1);
          assert.strictEqual(persistedAfterStaleWrites[0]?.active_run_id, run1);
          assert.strictEqual(yield* fenceGuard.activeEpoch(threadId), AccountEpoch.make(2));
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseDrain, undefined).pipe(Effect.ignore)),
          Effect.provide(testLayer),
        );
      }),
  );
});
