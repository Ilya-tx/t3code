import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AccountEpoch,
  AccountHandleId,
  type AdapterFenceBoundary,
  type AdapterFenceToken,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import {
  makeMessage,
  makeNode,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as UsageLimitRecoveryWorker from "../../orchestration-v2/UsageLimitRecoveryWorker.ts";
import { descriptorOf } from "../../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as TaskScheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeHostAccountMutationQueue } from "./HostAccountMutationQueue.ts";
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

  it.effect(
    "enforces live EventSink fencing for revoked/rotated threads while letting unmanaged threads and teardown events pass",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const now = yield* DateTime.now;
        const sql = yield* SqlClient.SqlClient;
        const failover = yield* FailoverService.AccountFailoverService;
        const sink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;

        const unmanagedThreadId = ThreadId.make("thread-live-sink-unmanaged");
        const managedThreadId = ThreadId.make("thread-live-sink-managed");

        // Unmanaged single-account thread has no row in phase2_account_epochs and writes cleanly.
        const unmanagedThread = makeThread(unmanagedThreadId, now, {
          providerInstanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
        });
        yield* sink.write({
          events: [threadCreatedEvent("evt-unmanaged-create", unmanagedThread, now)],
        });
        const unmanagedWritten = yield* sink.write({
          events: [
            messageUpdatedEvent(
              "evt-unmanaged-msg",
              makeMessage(unmanagedThreadId, MessageId.make("msg-unmanaged-1"), now, {
                role: "assistant",
                text: "unmanaged ok",
              }),
              now,
            ),
          ],
        });
        assert.strictEqual(unmanagedWritten.length, 1);

        // Managed thread bound to Account A writes cleanly while active.
        const managedThread = makeThread(managedThreadId, now, {
          providerInstanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
        });
        yield* sink.write({
          events: [threadCreatedEvent("evt-managed-create", managedThread, now)],
        });
        yield* failover.switchHumanAccount({
          threadId: managedThreadId,
          providerDriver: CLAUDE_DRIVER,
          targetHandleId: ACCT_CLAUDE_A,
          activeRunId: RunId.make("run-sink-1"),
        });

        const activeWritten = yield* sink.write({
          events: [
            {
              ...messageUpdatedEvent(
                "evt-managed-msg-active",
                makeMessage(managedThreadId, MessageId.make("msg-managed-1"), now, {
                  role: "assistant",
                  text: "active epoch ok",
                }),
                now,
              ),
              providerInstanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
            },
          ],
        });
        assert.strictEqual(activeWritten.length, 1);
        const seqAfterActive = yield* eventStore.latestSequence({ threadId: managedThreadId });

        // Rotate A -> B; stale writes stamped with Account A must be fenced without persisting.
        yield* failover.failoverBetweenTurns({
          threadId: managedThreadId,
          runId: RunId.make("run-sink-2"),
          providerDriver: CLAUDE_DRIVER,
          failedHandleId: ACCT_CLAUDE_A,
          expectedEpoch: AccountEpoch.make(1),
          resetsAt: DateTime.formatIso(DateTime.add(now, { minutes: 30 })),
        });

        const rotatedErr = yield* sink
          .write({
            events: [
              {
                ...messageUpdatedEvent(
                  "evt-managed-msg-stale-handle",
                  makeMessage(managedThreadId, MessageId.make("msg-managed-stale"), now, {
                    role: "assistant",
                    text: "stale handle write",
                  }),
                  now,
                ),
                providerInstanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
              },
            ],
          })
          .pipe(Effect.flip);
        assert.strictEqual(rotatedErr._tag, "EventSinkWriteError");
        const rotatedCause = rotatedErr.cause as {
          readonly _tag?: string;
          readonly boundary?: string;
        };
        assert.strictEqual(rotatedCause?._tag, "StaleAccountFencedError");
        assert.strictEqual(rotatedCause?.boundary, "event_sink");
        assert.strictEqual(
          yield* eventStore.latestSequence({ threadId: managedThreadId }),
          seqAfterActive,
        );

        // Revoked / draining row (active_handle_id = NULL) fences even runtime writes without providerInstanceId.
        yield* sql`
          UPDATE phase2_account_epochs
          SET active_handle_id = NULL
          WHERE thread_id = ${managedThreadId}
        `;
        const revokedErr = yield* sink
          .write({
            events: [
              messageUpdatedEvent(
                "evt-managed-msg-revoked",
                makeMessage(managedThreadId, MessageId.make("msg-managed-revoked"), now, {
                  role: "assistant",
                  text: "revoked epoch write",
                }),
                now,
              ),
            ],
          })
          .pipe(Effect.flip);
        assert.strictEqual(revokedErr._tag, "EventSinkWriteError");
        const revokedCause = revokedErr.cause as {
          readonly _tag?: string;
          readonly boundary?: string;
        };
        assert.strictEqual(revokedCause?._tag, "StaleAccountFencedError");
        assert.strictEqual(revokedCause?.boundary, "event_sink");
        assert.strictEqual(
          yield* eventStore.latestSequence({ threadId: managedThreadId }),
          seqAfterActive,
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(EventSink.layer, FailoverService.layer).pipe(
            Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
            Layer.provideMerge(
              Layer.mergeAll(
                SqlitePersistence.layerMemory,
                NodeCrypto.layerDigest,
                Layer.succeed(
                  FailoverTestHooks.AccountFailoverTestHooks,
                  FailoverTestHooks.AccountFailoverTestHooks.of({
                    accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "enforces live ProviderSessionManager fencing on session_resume and turn_start while letting unmanaged threads pass",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("failover-session-fencing");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        let resumeCallsA = 0;

        const makeDistinctAdapter = (
          instanceId: ProviderInstanceId,
          turns: Array<McpToolkitSupport.ScriptedStartedTurn>,
          onResume?: () => void,
        ): ProviderAdapter.ProviderAdapter["Service"] => {
          const base = McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver: CLAUDE_DRIVER,
            model: "claude-test",
            cwd,
            capabilities: ClaudeProviderCapabilities,
            turns,
          });
          return {
            ...base,
            openSession: (input) =>
              base.openSession(input).pipe(
                Effect.map((runtime) => ({
                  ...runtime,
                  ensureThread: ({ threadId }) =>
                    runtime.ensureThread({ threadId } as never).pipe(
                      Effect.map((pt) => ({
                        ...pt,
                        id: ProviderThreadId.make(`provider-thread:${instanceId}:${threadId}`),
                      })),
                    ),
                  resumeThread: (resumeInput) =>
                    Effect.sync(() => {
                      onResume?.();
                    }).pipe(Effect.andThen(runtime.resumeThread(resumeInput))),
                })),
              ),
          };
        };

        const adapterA = makeDistinctAdapter(ProviderInstanceId.make(ACCT_CLAUDE_A), turnsA, () => {
          resumeCallsA += 1;
        });
        const adapterB = makeDistinctAdapter(ProviderInstanceId.make(ACCT_CLAUDE_B), turnsB);

        const baseLayer = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-session-fence-",
          name: "failover-session-fence",
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
        });
        const testLayer = FailoverService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              baseLayer,
              Layer.succeed(
                FailoverTestHooks.AccountFailoverTestHooks,
                FailoverTestHooks.AccountFailoverTestHooks.of({
                  accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
                }),
              ),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const failover = yield* FailoverService.AccountFailoverService;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const runtimePolicy = {
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            cwd,
          };

          // Unmanaged thread opens, resumes, and starts a turn cleanly.
          const unmanagedThreadId = ThreadId.make("thread-psm-unmanaged");
          const unmanagedAppThread = makeThread(unmanagedThreadId, now, {
            providerInstanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
          });
          const unmanagedSession = yield* manager.open({
            threadId: unmanagedThreadId,
            providerSessionId: ProviderSessionId.make("session-psm-unmanaged"),
            modelSelection: {
              instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
              model: "claude-test",
            },
            runtimePolicy,
          });
          const unmanagedPt = yield* unmanagedSession.ensureThread({
            threadId: unmanagedThreadId,
            modelSelection: {
              instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
              model: "claude-test",
            },
            runtimePolicy,
          });
          yield* unmanagedSession.startTurn({
            threadId: unmanagedThreadId,
            appThread: unmanagedAppThread,
            providerThread: unmanagedPt,
            runId: RunId.make("run-psm-unmanaged-1"),
            attemptId: RunAttemptId.make("attempt-psm-unmanaged-1"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            rootNodeId: "node-psm-unmanaged-1" as never,
            modelSelection: {
              instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
              model: "claude-test",
            },
            runtimePolicy,
            message: {
              messageId: MessageId.make("msg-psm-unmanaged-1"),
              text: "hello",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          assert.strictEqual(turnsA.length, 1);

          // Managed thread enrolled on Account A (epoch 1).
          const managedThreadId = ThreadId.make("thread-psm-managed");
          const managedAppThread = makeThread(managedThreadId, now, {
            providerInstanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
          });
          yield* failover.switchHumanAccount({
            threadId: managedThreadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: RunId.make("run-psm-1"),
          });

          // Opening with wrong account handle B must be fenced at session_resume boundary.
          const wrongOpen = yield* manager
            .open({
              threadId: managedThreadId,
              providerSessionId: ProviderSessionId.make("session-psm-wrong-handle"),
              modelSelection: {
                instanceId: ProviderInstanceId.make(ACCT_CLAUDE_B),
                model: "claude-test",
              },
              runtimePolicy,
            })
            .pipe(Effect.flip);
          assert.strictEqual(wrongOpen._tag, "ProviderSessionOpenError");
          assert.strictEqual(
            (wrongOpen.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );

          // Opening on active Account A binds epoch 1 cleanly.
          const sessionA = yield* manager.open({
            threadId: managedThreadId,
            providerSessionId: ProviderSessionId.make("session-psm-a"),
            modelSelection: {
              instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
              model: "claude-test",
            },
            runtimePolicy,
          });
          const ptA = yield* sessionA.ensureThread({
            threadId: managedThreadId,
            modelSelection: {
              instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
              model: "claude-test",
            },
            runtimePolicy,
          });

          // Simulate epoch revocation (active_handle_id = NULL) while old session runtime handle is still held.
          yield* sql`
            UPDATE phase2_account_epochs
            SET active_handle_id = NULL,
                updated_at = ${DateTime.formatIso(now)}
            WHERE thread_id = ${managedThreadId}
          `;

          const resumeBefore = resumeCallsA;
          const fencedResume = yield* sessionA
            .resumeThread({
              threadId: managedThreadId,
              providerThread: ptA,
              modelSelection: {
                instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
                model: "claude-test",
              },
              runtimePolicy,
            })
            .pipe(Effect.flip);
          assert.strictEqual(fencedResume._tag, "ProviderAdapterResumeThreadError");
          assert.strictEqual(
            (fencedResume.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );
          assert.strictEqual(resumeCallsA, resumeBefore);

          const turnsBefore = turnsA.length;
          const fencedStart = yield* sessionA
            .startTurn({
              threadId: managedThreadId,
              appThread: managedAppThread,
              providerThread: ptA,
              runId: RunId.make("run-psm-stale-turn"),
              attemptId: RunAttemptId.make("attempt-psm-stale-turn"),
              runOrdinal: 2,
              providerTurnOrdinal: 2,
              rootNodeId: "node-psm-stale-turn" as never,
              modelSelection: {
                instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
                model: "claude-test",
              },
              runtimePolicy,
              message: {
                messageId: MessageId.make("msg-psm-stale-turn"),
                text: "must be fenced",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(fencedStart._tag, "ProviderAdapterTurnStartError");
          assert.strictEqual(
            (fencedStart.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );
          assert.strictEqual(turnsA.length, turnsBefore);

          // Even if human switches back to Account A (now epoch 2), the old epoch-1 session handle stays fenced!
          yield* sql`
            UPDATE phase2_account_epochs
            SET active_handle_id = ${ACCT_CLAUDE_A},
                account_epoch = 2,
                updated_at = ${DateTime.formatIso(now)}
            WHERE thread_id = ${managedThreadId}
          `;
          const staleEpochTurn = yield* sessionA
            .startTurn({
              threadId: managedThreadId,
              appThread: managedAppThread,
              providerThread: ptA,
              runId: RunId.make("run-psm-stale-epoch"),
              attemptId: RunAttemptId.make("attempt-psm-stale-epoch"),
              runOrdinal: 3,
              providerTurnOrdinal: 3,
              rootNodeId: "node-psm-stale-epoch" as never,
              modelSelection: {
                instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
                model: "claude-test",
              },
              runtimePolicy,
              message: {
                messageId: MessageId.make("msg-psm-stale-epoch"),
                text: "stale epoch must be fenced",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleEpochTurn._tag, "ProviderAdapterTurnStartError");
          assert.strictEqual(
            (staleEpochTurn.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );
          assert.strictEqual(turnsA.length, turnsBefore);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect(
    "enforces live McpHttpServer fencing on both mcp_request and tool_execution boundaries while letting unmanaged threads pass",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        const envDescriptor = descriptorOf(
          EnvironmentId.make("env-mcp-fence-test"),
          "MCP Fence Test",
        );
        const layerEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(envDescriptor.environmentId),
          getDescriptor: Effect.succeed(envDescriptor),
        });

        const spyTool = Tool.make("test_fence_spy", {
          description: "Spy tool for failover fencing test.",
          parameters: Schema.Struct({
            ping: Schema.optional(Schema.String),
          }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: Schema.Never,
          dependencies: [McpInvocationContext.McpInvocationContext],
        });
        const SpyToolkit = Toolkit.make(spyTool);
        let spyExecutions = 0;

        const baseLayer = Layer.mergeAll(
          FailoverService.layer,
          McpSessionRegistry.layer,
          ServerSettings.layerTest(),
        ).pipe(
          Layer.provideMerge(layerEnv),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(
            Layer.succeed(
              FailoverTestHooks.AccountFailoverTestHooks,
              FailoverTestHooks.AccountFailoverTestHooks.of({
                accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
              }),
            ),
          ),
        );

        const spyRegistration = McpHttpServer.toolkitRegistration(
          SpyToolkit,
          McpToolAccess.toLayer(SpyToolkit, {
            test_fence_spy: McpToolAccess.reads(() =>
              Effect.sync(() => {
                spyExecutions += 1;
                return { ok: true };
              }),
            ),
          }),
        ).pipe(Layer.provide(McpToolAccessTestkit.liveThreadsLayer));

        // 1. Test live HTTP mcp_request boundary via McpHttpServer.layerMcpTransport.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const registry = yield* McpSessionRegistry.McpSessionRegistry;
            const failover = yield* FailoverService.AccountFailoverService;
            const sql = yield* SqlClient.SqlClient;

            yield* HttpRouter.serve(McpHttpServer.layerMcpTransport(spyRegistration), {
              disableListenLog: true,
              disableLogger: true,
            }).pipe(Layer.build);

            const httpClient = yield* HttpClient.HttpClient;
            const postInit = (authorizationHeader: string) =>
              httpClient.post("/mcp", {
                headers: {
                  accept: "application/json, text/event-stream",
                  authorization: authorizationHeader,
                },
                body: HttpBody.text(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                      protocolVersion: "2025-06-18",
                      capabilities: {},
                      clientInfo: { name: "fence-test", version: "1.0.0" },
                    },
                  }),
                  "application/json",
                ),
              });

            const unmanagedThreadId = ThreadId.make("thread-mcp-http-unmanaged");
            const unmanagedCred = yield* registry.issue({
              threadId: unmanagedThreadId,
              providerInstanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
            });
            const unmanagedResp = yield* postInit(unmanagedCred.config.authorizationHeader);
            assert.strictEqual(unmanagedResp.status, 200);

            const managedThreadId = ThreadId.make("thread-mcp-http-managed");
            yield* failover.switchHumanAccount({
              threadId: managedThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: RunId.make("run-mcp-1"),
            });
            const managedCred = yield* registry.issue({
              threadId: managedThreadId,
              providerInstanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
            });
            const activeResp = yield* postInit(managedCred.config.authorizationHeader);
            assert.strictEqual(activeResp.status, 200);

            // Revoke epoch in SQLite without revoking bearer token -> HTTP mcp_request fence must reject!
            yield* sql`
              UPDATE phase2_account_epochs
              SET active_handle_id = NULL
              WHERE thread_id = ${managedThreadId}
            `;
            const fencedResp = yield* postInit(managedCred.config.authorizationHeader);
            assert.strictEqual(fencedResp.status, 409);
            const fencedBody = (yield* fencedResp.json) as { readonly error?: string };
            assert.strictEqual(fencedBody.error, "stale_account_fenced");
          }),
        ).pipe(Effect.provide(baseLayer));

        // 2. Test live tool_execution boundary via McpHttpServer.layerInProcessMcpServer.
        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const failover = yield* FailoverService.AccountFailoverService;
          const sql = yield* SqlClient.SqlClient;

          const mcpClient = McpSchema.McpServerClient.of({
            clientId: 1,
            clientCapabilities: {},
            clientInfo: { name: "fence-tool-test", version: "1.0.0" },
            protocolVersion: "2025-06-18",
            initializePayload: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "fence-tool-test", version: "1.0.0" },
            },
            getClient: Effect.die("unused"),
          });
          const callSpy = (threadId: ThreadId, providerInstanceId: ProviderInstanceId) =>
            server.callTool({ name: "test_fence_spy", arguments: {} }).pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, {
                environmentId: envDescriptor.environmentId,
                requestNamespace: `ns:${threadId}`,
                thread: {
                  threadId,
                  providerSessionId: `session:${threadId}`,
                  providerInstanceId,
                },
                client: undefined,
                capabilities: new Set(["orchestration"] as const),
                issuedAt: 1,
              }),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );

          const unmanagedResult = yield* callSpy(
            ThreadId.make("thread-mcp-tool-unmanaged"),
            ProviderInstanceId.make(ACCT_CLAUDE_A),
          );
          assert.isFalse(unmanagedResult.isError);
          assert.strictEqual(spyExecutions, 1);

          const managedToolThread = ThreadId.make("thread-mcp-tool-managed");
          yield* failover.switchHumanAccount({
            threadId: managedToolThread,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: RunId.make("run-mcp-tool-1"),
          });
          const activeToolResult = yield* callSpy(
            managedToolThread,
            ProviderInstanceId.make(ACCT_CLAUDE_A),
          );
          assert.isFalse(activeToolResult.isError);
          assert.strictEqual(spyExecutions, 2);

          // Revoke epoch -> tool_execution boundary must reject WITHOUT invoking handler!
          yield* sql`
            UPDATE phase2_account_epochs
            SET active_handle_id = NULL
            WHERE thread_id = ${managedToolThread}
          `;
          const revokedToolResult = yield* callSpy(
            managedToolThread,
            ProviderInstanceId.make(ACCT_CLAUDE_A),
          );
          assert.isTrue(revokedToolResult.isError);
          assert.strictEqual(spyExecutions, 2);
          assert.include(JSON.stringify(revokedToolResult), "stale_account_fenced");

          // Bind epoch to Account B -> caller with stale Account A handle must be fenced!
          yield* failover.switchHumanAccount({
            threadId: managedToolThread,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: RunId.make("run-mcp-tool-2"),
          });
          const staleHandleToolResult = yield* callSpy(
            managedToolThread,
            ProviderInstanceId.make(ACCT_CLAUDE_A),
          );
          assert.isTrue(staleHandleToolResult.isError);
          assert.strictEqual(spyExecutions, 2);
          assert.include(JSON.stringify(staleHandleToolResult), "stale_account_fenced");
        }).pipe(
          Effect.provide(
            spyRegistration.pipe(
              Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
              Layer.provideMerge(baseLayer),
            ),
          ),
        );
      }),
  );

  it.effect(
    "UsageLimitRecoveryWorker triggers AccountFailoverService.failoverBetweenTurns when a secondary account is ready and falls back cleanly when exhausted",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("usage-limit-live-failover");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];

        const makeAdapter = (
          instanceId: ProviderInstanceId,
          turns: Array<McpToolkitSupport.ScriptedStartedTurn>,
        ): ProviderAdapter.ProviderAdapter["Service"] => {
          const base = McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver: CLAUDE_DRIVER,
            model: "claude-test",
            cwd,
            capabilities: ClaudeProviderCapabilities,
            turns,
          });
          return {
            ...base,
            openSession: (input) =>
              base.openSession(input).pipe(
                Effect.map((runtime) => ({
                  ...runtime,
                  ensureThread: ({ threadId }) =>
                    runtime.ensureThread({ threadId } as never).pipe(
                      Effect.map((pt) => ({
                        ...pt,
                        id: ProviderThreadId.make(`provider-thread:${instanceId}:${threadId}`),
                        nativeThreadRef: {
                          driver: CLAUDE_DRIVER,
                          nativeId: `native:${instanceId}:${threadId}`,
                          strength: "strong" as const,
                        },
                      })),
                    ),
                })),
              ),
          };
        };

        const instanceA = ProviderInstanceId.make(ACCT_CLAUDE_A);
        const instanceB = ProviderInstanceId.make(ACCT_CLAUDE_B);
        const sweeps = new Map<string, Effect.Effect<void>>();

        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-limit-live-failover-",
          name: "limit-live-failover",
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
            makeAdapter(instanceA, turnsA),
            makeAdapter(instanceB, turnsB),
          ]),
          settings: {
            autoResumeLimitedThreads: true,
            snoozeLimitedThreads: true,
            providerInstances: {
              [instanceA]: { driver: CLAUDE_DRIVER, enabled: true },
              [instanceB]: { driver: CLAUDE_DRIVER, enabled: true },
            },
          },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:limit-live-failover"),
            "Limit Live Failover",
          ),
        });
        const failoverLayer = FailoverService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              base,
              Layer.succeed(
                FailoverTestHooks.AccountFailoverTestHooks,
                FailoverTestHooks.AccountFailoverTestHooks.of({
                  accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
                }),
              ),
            ),
          ),
        );
        const layerTest = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.succeed(TaskScheduler.Scheduler, {
              register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                }),
            }),
          ),
          Layer.provideMerge(failoverLayer),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const failover = yield* FailoverService.AccountFailoverService;

          const watch = (
            predicate: (event: {
              readonly type: string;
              readonly threadId: ThreadId;
              readonly payload: unknown;
            }) => boolean,
          ) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter((event) => predicate(event)),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );

          // Case 1: Enrolled thread with secondary ready account B fails over immediately without snoozing.
          const enrolledThreadId = ThreadId.make("thread-limit-failover-enrolled");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-enrolled"),
            threadId: enrolledThreadId,
            projectId: ProjectId.make("project:limit-live-failover"),
            title: "Enrolled",
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* failover.switchHumanAccount({
            threadId: enrolledThreadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: null,
          });

          const turnARunning = yield* watch(
            (event) =>
              event.threadId === enrolledThreadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-enrolled"),
            threadId: enrolledThreadId,
            messageId: MessageId.make("msg-enrolled-1"),
            text: "Start work",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnARunning);

          const turnA = turnsA.find((entry) => entry.turn.threadId === enrolledThreadId)!;
          const providerTurnA = (yield* orchestrator.getThreadProjection(enrolledThreadId))
            .providerTurns[0]!;
          const now = yield* DateTime.now;
          const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 30 }));

          const failedRunA = yield* watch(
            (event) =>
              event.threadId === enrolledThreadId &&
              event.type === "run.updated" &&
              (event.payload as { readonly id?: string; readonly status?: string }).id ===
                turnA.turn.runId &&
              (event.payload as { readonly status?: string }).status === "failed",
          );
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver: CLAUDE_DRIVER,
                providerTurn: { ...providerTurnA, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver: CLAUDE_DRIVER,
                providerThreadId: providerTurnA.providerThreadId,
                providerTurnId: providerTurnA.id,
                runOrdinal: turnA.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt,
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(turnA.events, event),
            { discard: true },
          );
          yield* Fiber.join(failedRunA);
          yield* worker.drain();

          const turnBRunning = yield* watch(
            (event) =>
              event.threadId === enrolledThreadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          // Sweep immediately (30 minutes BEFORE resetAt) -> must rotate A->B and resume without snooze!
          yield* sweep;

          const statusAfterFailover = yield* failover.getStatus({
            threadId: enrolledThreadId,
            providerDriver: CLAUDE_DRIVER,
          });
          assert.strictEqual(statusAfterFailover.state, "ROTATED");
          assert.strictEqual(statusAfterFailover.activeHandleId, ACCT_CLAUDE_B);
          assert.strictEqual(statusAfterFailover.accountEpoch, AccountEpoch.make(2));

          const projectionAfterFailover = yield* orchestrator.getThreadProjection(enrolledThreadId);
          assert.strictEqual(projectionAfterFailover.thread.providerInstanceId, instanceB);
          assert.isNull(projectionAfterFailover.thread.limitRecovery ?? null);
          assert.strictEqual(
            turnsB.filter((entry) => entry.turn.threadId === enrolledThreadId).length,
            1,
          );
          yield* Fiber.join(turnBRunning);

          // Case 2: Fail turn 2 on Account B while Account A is still cooling down -> falls back to limitRecovery arming + snooze!
          const projectionTurnB = yield* orchestrator.getThreadProjection(enrolledThreadId);
          const turnB = turnsB.find((entry) => entry.turn.threadId === enrolledThreadId)!;
          const providerTurnB = projectionTurnB.providerTurns.find(
            (pt) => pt.providerThreadId === turnB.turn.providerThread.id,
          )!;
          const failedRunB = yield* watch(
            (event) =>
              event.threadId === enrolledThreadId &&
              event.type === "run.updated" &&
              (event.payload as { readonly id?: string; readonly status?: string }).id ===
                turnB.turn.runId &&
              (event.payload as { readonly status?: string }).status === "failed",
          );
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver: CLAUDE_DRIVER,
                providerTurn: { ...providerTurnB, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver: CLAUDE_DRIVER,
                providerThreadId: providerTurnB.providerThreadId,
                providerTurnId: providerTurnB.id,
                runOrdinal: turnB.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached on B.",
                  code: null,
                  retryable: null,
                  resetAt,
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(turnB.events, event),
            { discard: true },
          );
          yield* Fiber.join(failedRunB);
          yield* worker.drain();

          yield* sweep;
          const projectionFallback = yield* orchestrator.getThreadProjection(enrolledThreadId);
          assert.isNotNull(projectionFallback.thread.limitRecovery);
          assert.strictEqual(projectionFallback.thread.limitRecovery?.runId, turnB.turn.runId);
          assert.strictEqual(projectionFallback.thread.limitRecovery?.resetAt, resetAt);
          assert.strictEqual(projectionFallback.thread.providerInstanceId, instanceB);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "revokeAndDrainEpoch runs synchronous pre-drain SQLite revocation plus real McpSessionRegistry, ProviderSessionManager, and AgentScope teardown",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("failover-real-teardown");
        const timeline = yield* Ref.make<ReadonlyArray<string>>([]);
        const killedThreads: Array<string> = [];

        const mockAgentScope = {
          wrap: ({
            command,
            args,
          }: {
            readonly command: string;
            readonly args: ReadonlyArray<string>;
          }) => Effect.succeed({ command, args }),
          oomKilled: () => Effect.succeed(false),
          stop: () => Effect.void,
          hold: () => Effect.void,
          kill: (threadId: string) =>
            Effect.gen(function* () {
              killedThreads.push(threadId);
              yield* Ref.update(timeline, (items) => [...items, `agent_scope:kill:${threadId}`]);
              return true;
            }),
          controlGroups: Effect.undefined,
          clear: () => Effect.void,
        };

        const envDescriptor = descriptorOf(
          EnvironmentId.make("env-failover-teardown"),
          "Failover Teardown",
        );
        const layerEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(envDescriptor.environmentId),
          getDescriptor: Effect.succeed(envDescriptor),
        });

        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapterA = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
          driver: CLAUDE_DRIVER,
          model: "claude-test",
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-teardown-",
          name: "failover-teardown",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapterA),
          environmentDescriptor: envDescriptor,
        });

        const threadId = ThreadId.make("thread-real-teardown");
        const sessionId = ProviderSessionId.make("session-real-teardown");
        const run1 = RunId.make("run-teardown-1");

        const testLayer = FailoverService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              base,
              McpSessionRegistry.layer.pipe(
                Layer.provide(layerEnv),
                Layer.provide(NodeHttpServer.layerTest),
                Layer.provide(NodeCrypto.layer),
              ),
              Layer.succeed(AgentScope, mockAgentScope),
              Layer.succeed(
                FailoverTestHooks.AccountFailoverTestHooks,
                FailoverTestHooks.AccountFailoverTestHooks.of({
                  accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
                  onEpochDrain: (token) =>
                    Ref.update(timeline, (items) => [
                      ...items,
                      `on_epoch_drain:${token.threadId}:${token.accountEpoch}`,
                    ]),
                }),
              ),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const failover = yield* FailoverService.AccountFailoverService;
          const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;

          yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: run1,
          });

          // Open a real provider session and issue a real MCP bearer token for this thread.
          yield* sessionManager.open({
            threadId,
            providerSessionId: sessionId,
            modelSelection: {
              instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
              model: "claude-test",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd,
            },
          });
          assert.isTrue(yield* sessionManager.isLive(sessionId));

          const issued = yield* mcpRegistry.issue({
            threadId,
            providerInstanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
          });
          const rawToken = issued.config.authorizationHeader.slice("Bearer ".length);
          assert.isDefined(yield* mcpRegistry.resolve(rawToken));

          // Trigger failover -> revokeAndDrainEpoch must tear down MCP credential, live session, AgentScope, and run onEpochDrain!
          const rotated = yield* failover.failoverBetweenTurns({
            threadId,
            runId: RunId.make("run-teardown-2"),
            providerDriver: CLAUDE_DRIVER,
            failedHandleId: ACCT_CLAUDE_A,
            expectedEpoch: AccountEpoch.make(1),
            resetsAt: DateTime.formatIso(DateTime.add(now, { minutes: 30 })),
          });
          assert.strictEqual(rotated.state, "ROTATED");
          assert.strictEqual(rotated.activeHandleId, ACCT_CLAUDE_B);
          assert.strictEqual(rotated.accountEpoch, AccountEpoch.make(2));

          // All 3 real runtime teardown mechanisms executed!
          assert.isUndefined(yield* mcpRegistry.resolve(rawToken));
          assert.isFalse(yield* sessionManager.isLive(sessionId));
          assert.deepStrictEqual(killedThreads, [threadId]);
          const events = yield* Ref.get(timeline);
          assert.include(events, `agent_scope:kill:${threadId}`);
          assert.include(events, `on_epoch_drain:${threadId}:1`);

          // Teardown errors on unsupported platforms (AgentScope.kill defect) must not abort human switch.
          const failingAgentScope = {
            ...mockAgentScope,
            kill: () => Effect.die(new Error("systemd scope unsupported")),
          };
          const switched = yield* failover
            .switchHumanAccount({
              threadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: RunId.make("run-teardown-3"),
            })
            .pipe(Effect.provideService(AgentScope, failingAgentScope));
          assert.strictEqual(switched.activeHandleId, ACCT_CLAUDE_A);
          assert.strictEqual(switched.accountEpoch, AccountEpoch.make(3));
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect(
    "registers ProviderSessionManager.stopSession via registerSessionStopper when AccountFailoverService is constructed before ProviderSessionManager (production layer order)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("failover-prod-layer-order");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapterA = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
          driver: CLAUDE_DRIVER,
          model: "claude-test",
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const envDescriptor = descriptorOf(
          EnvironmentId.make("env-failover-prod-order"),
          "Failover Prod Order",
        );

        // Mirror production server.ts: FailoverService.layer builds BEFORE ProviderSessionManagerV2!
        const sharedDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
        const preBuiltFailoverLayer = FailoverService.layer.pipe(
          Layer.provideMerge(sharedDb),
          Layer.provide(
            Layer.succeed(
              FailoverTestHooks.AccountFailoverTestHooks,
              FailoverTestHooks.AccountFailoverTestHooks.of({
                accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
              }),
            ),
          ),
        );
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-prod-order-",
          name: "failover-prod-order",
          databaseLayer: sharedDb,
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapterA),
          environmentDescriptor: envDescriptor,
        }).pipe(Layer.provideMerge(preBuiltFailoverLayer));

        yield* Effect.gen(function* () {
          const failover = yield* FailoverService.AccountFailoverService;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-prod-order-stop");
          const sessionId = ProviderSessionId.make("session-prod-order-stop");

          yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: RunId.make("run-prod-order-1"),
          });

          yield* sessionManager.open({
            threadId,
            providerSessionId: sessionId,
            modelSelection: {
              instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
              model: "claude-test",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd,
            },
          });
          assert.isTrue(yield* sessionManager.isLive(sessionId));

          // Verify scoped custom stopper also runs and unregisters when its scope closes.
          const scopedCalls: Array<ThreadId> = [];
          const customScope = yield* Scope.make();
          yield* failover
            .registerSessionStopper((tid) =>
              Effect.sync(() => {
                scopedCalls.push(tid);
              }),
            )
            .pipe(Effect.provideService(Scope.Scope, customScope));

          // Invoke failover with an empty context (no ProviderSessionManagerV2 in caller context,
          // matching UsageLimitRecoveryWorker and WS/MCP handlers in production).
          const rotated = yield* failover
            .failoverBetweenTurns({
              threadId,
              runId: RunId.make("run-prod-order-2"),
              providerDriver: CLAUDE_DRIVER,
              failedHandleId: ACCT_CLAUDE_A,
              expectedEpoch: AccountEpoch.make(1),
              resetsAt: DateTime.formatIso(DateTime.add(now, { minutes: 30 })),
            })
            .pipe(Effect.provideContext(Context.empty()));

          assert.strictEqual(rotated.state, "ROTATED");
          assert.strictEqual(rotated.activeHandleId, ACCT_CLAUDE_B);
          assert.isFalse(yield* sessionManager.isLive(sessionId));
          assert.deepStrictEqual(scopedCalls, [threadId]);

          // After closing customScope, subsequent failovers no longer invoke the unregistered stopper.
          yield* Scope.close(customScope, Exit.void);
          yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: RunId.make("run-prod-order-3"),
          });
          assert.deepStrictEqual(scopedCalls, [threadId]);
        }).pipe(Effect.provide(base));
      }),
  );

  it.effect(
    "allows teardown cleanup transitions through EventSink during active_handle_id=NULL drain while fencing stale turn output",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("failover-teardown-cleanup-sink");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const baseAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
          driver: CLAUDE_DRIVER,
          model: "claude-test",
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const adapterA: ProviderAdapter.ProviderAdapter["Service"] = {
          ...baseAdapter,
          openSession: (input) =>
            baseAdapter.openSession(input).pipe(
              Effect.map((runtime) => ({
                ...runtime,
                backgroundTasksEndWithProcess: true,
              })),
            ),
        };

        const sharedDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
        const preBuiltFailoverLayer = FailoverService.layer.pipe(
          Layer.provideMerge(sharedDb),
          Layer.provide(
            Layer.succeed(
              FailoverTestHooks.AccountFailoverTestHooks,
              FailoverTestHooks.AccountFailoverTestHooks.of({
                accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
              }),
            ),
          ),
        );
        const testLayer = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-teardown-sink-",
          name: "failover-teardown-sink",
          databaseLayer: sharedDb,
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapterA),
        }).pipe(Layer.provideMerge(preBuiltFailoverLayer));

        yield* Effect.gen(function* () {
          const failover = yield* FailoverService.AccountFailoverService;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;

          const threadId = ThreadId.make("thread-teardown-cleanup-sink");
          const sessionId = ProviderSessionId.make("session-teardown-cleanup-sink");
          const providerThreadId = ProviderThreadId.make("pt-teardown-cleanup-sink");
          const runId = RunId.make("run-teardown-cleanup-1");
          const requestId = RuntimeRequestId.make("req-teardown-cleanup-1");
          const requestNodeId = NodeId.make("node-req-teardown-1");
          const requestItemId = TurnItemId.make("item-req-teardown-1");
          const subagentNodeId = NodeId.make("node-subagent-teardown-1");
          const subagentItemId = TurnItemId.make("item-subagent-teardown-1");
          const instanceA = ProviderInstanceId.make(ACCT_CLAUDE_A);

          yield* sink.write({
            events: [
              threadCreatedEvent(
                "evt-td-thread",
                makeThread(threadId, now, { providerInstanceId: instanceA }),
                now,
              ),
            ],
          });
          yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: runId,
          });
          yield* sessionManager.open({
            threadId,
            providerSessionId: sessionId,
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd },
          });

          // Seed a pending runtime request, a native background subagent, and a pending background task roster.
          yield* sink.write({
            events: [
              providerThreadUpdatedEvent(
                "evt-td-pt",
                makeProviderThread(threadId, providerThreadId, now, {
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: instanceA,
                  providerSessionId: sessionId,
                  status: "active",
                  pendingBackgroundTasks: [{ taskId: "bg-task-1", kind: "command" }],
                  contextUsage: null,
                  nativeMetadata: null,
                  goal: null,
                }),
                now,
              ),
              nodeUpdatedEvent(
                "evt-td-req-node",
                makeNode(threadId, requestNodeId, now, {
                  runId,
                  kind: "approval_request",
                  status: "waiting",
                  runtimeRequestId: requestId,
                }),
                now,
              ),
              {
                id: EventId.make("evt-td-req-pending"),
                type: "runtime-request.updated",
                threadId,
                runId,
                nodeId: requestNodeId,
                driver: CLAUDE_DRIVER,
                providerInstanceId: instanceA,
                occurredAt: now,
                payload: {
                  id: requestId,
                  nodeId: requestNodeId,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "command",
                  status: "pending",
                  responseCapability: { type: "live", providerSessionId: sessionId },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
              turnItemUpdatedEvent(
                "evt-td-req-item",
                {
                  id: requestItemId,
                  type: "approval_request",
                  threadId,
                  runId,
                  nodeId: requestNodeId,
                  providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "waiting",
                  title: null,
                  requestId,
                  requestKind: "command",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
                now,
              ),
              nodeUpdatedEvent(
                "evt-td-sub-node",
                makeNode(threadId, subagentNodeId, now, {
                  runId,
                  kind: "subagent",
                  status: "running",
                  providerThreadId,
                }),
                now,
              ),
              {
                id: EventId.make("evt-td-subagent"),
                type: "subagent.updated",
                threadId,
                runId,
                nodeId: subagentNodeId,
                driver: CLAUDE_DRIVER,
                providerInstanceId: instanceA,
                occurredAt: now,
                payload: {
                  id: subagentNodeId,
                  threadId,
                  runId,
                  parentNodeId: subagentNodeId,
                  origin: "provider_native",
                  createdBy: "agent",
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: instanceA,
                  providerThreadId,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "background worker",
                  title: "Worker",
                  model: "claude-test",
                  status: "running",
                  result: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              turnItemUpdatedEvent(
                "evt-td-sub-item",
                {
                  id: subagentItemId,
                  type: "subagent",
                  threadId,
                  runId,
                  nodeId: subagentNodeId,
                  providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 2,
                  status: "running",
                  title: "Worker",
                  subagentId: subagentNodeId,
                  origin: "provider_native",
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: instanceA,
                  childThreadId: null,
                  prompt: "background worker",
                  result: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
                now,
              ),
            ],
          });

          // Failover sets active_handle_id = NULL, then invokes stopSession -> writeReleaseRecords.
          // Every teardown event must pass EventSink so nothing is left orphaned!
          yield* failover.failoverBetweenTurns({
            threadId,
            runId: RunId.make("run-teardown-cleanup-2"),
            providerDriver: CLAUDE_DRIVER,
            failedHandleId: ACCT_CLAUDE_A,
            expectedEpoch: AccountEpoch.make(1),
            resetsAt: DateTime.formatIso(DateTime.add(now, { minutes: 30 })),
          });

          const after = yield* projections.getThreadProjection(threadId);
          assert.strictEqual(
            after.runtimeRequests.find((r) => r.id === requestId)?.status,
            "cancelled",
          );
          assert.strictEqual(after.nodes.find((n) => n.id === requestNodeId)?.status, "cancelled");
          assert.strictEqual(
            after.turnItems.find((i) => i.id === requestItemId)?.status,
            "cancelled",
          );
          assert.strictEqual(
            after.subagents.find((s) => s.id === subagentNodeId)?.status,
            "interrupted",
          );
          assert.strictEqual(
            after.nodes.find((n) => n.id === subagentNodeId)?.status,
            "interrupted",
          );
          assert.deepStrictEqual(
            after.providerThreads.find((pt) => pt.id === providerThreadId)?.pendingBackgroundTasks,
            [],
          );

          // While draining (active_handle_id = NULL), disconnect provider-thread.updated passes,
          // while ALL active/new runtime turn writes remain strictly fenced!
          yield* sql`
            UPDATE phase2_account_epochs
            SET active_handle_id = NULL
            WHERE thread_id = ${threadId}
          `;

          yield* sink.write({
            events: [
              providerThreadUpdatedEvent(
                "evt-td-pt-detach",
                makeProviderThread(threadId, providerThreadId, now, {
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: instanceA,
                  providerSessionId: null,
                  status: "closed",
                }),
                now,
              ),
            ],
          });

          const expectFenced = (
            event: Parameters<EventSink.EventSinkV2Shape["write"]>[0]["events"][number],
          ) =>
            sink.write({ events: [event] }).pipe(
              Effect.flip,
              Effect.map((err) => {
                assert.strictEqual(err._tag, "EventSinkWriteError");
                assert.strictEqual(
                  (err.cause as { readonly _tag?: string })?._tag,
                  "StaleAccountFencedError",
                );
              }),
            );

          yield* expectFenced(
            messageUpdatedEvent(
              "evt-td-stale-msg",
              makeMessage(threadId, MessageId.make("msg-td-stale"), now, { text: "stale" }),
              now,
            ),
          );
          yield* expectFenced(
            turnItemUpdatedEvent(
              "evt-td-stale-assistant-item",
              {
                id: TurnItemId.make("item-td-stale-assistant"),
                type: "assistant_message",
                threadId,
                runId,
                nodeId: null,
                providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 3,
                status: "failed",
                title: null,
                messageId: MessageId.make("msg-td-stale-2"),
                text: "stale output",
                streaming: false,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
              now,
            ),
          );
          yield* expectFenced({
            id: EventId.make("evt-td-stale-pending-req"),
            type: "runtime-request.updated",
            threadId,
            runId,
            nodeId: requestNodeId,
            driver: CLAUDE_DRIVER,
            providerInstanceId: instanceA,
            occurredAt: now,
            payload: {
              id: RuntimeRequestId.make("req-td-new-pending"),
              nodeId: requestNodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: sessionId },
              createdAt: now,
              resolvedAt: null,
            },
          });
          yield* expectFenced(
            nodeUpdatedEvent(
              "evt-td-stale-running-node",
              makeNode(threadId, NodeId.make("node-td-stale-run"), now, { status: "running" }),
              now,
            ),
          );
          yield* expectFenced(
            runEvent(
              "evt-td-stale-running-run",
              "run.updated",
              makeRun(threadId, runId, now, { status: "running" }),
              now,
            ),
          );
          yield* expectFenced(
            providerThreadUpdatedEvent(
              "evt-td-stale-active-pt",
              makeProviderThread(threadId, providerThreadId, now, {
                driver: CLAUDE_DRIVER,
                providerInstanceId: instanceA,
                providerSessionId: sessionId,
                status: "active",
              }),
              now,
            ),
          );
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect(
    "cleans up attached handle binding on idle-detach and rejects held stale epoch-1 handles after A -> B -> A switch",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("failover-weakmap-aba");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const sharedCapabilities = {
          ...ClaudeProviderCapabilities,
          sessions: {
            ...ClaudeProviderCapabilities.sessions,
            supportsMultipleProviderThreadsPerSession: true,
          },
        };

        const makeAdapter = (
          instanceId: ProviderInstanceId,
          turns: Array<McpToolkitSupport.ScriptedStartedTurn>,
          shared: boolean,
        ): ProviderAdapter.ProviderAdapter["Service"] => {
          const base = McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver: CLAUDE_DRIVER,
            model: "claude-test",
            cwd,
            capabilities: shared ? sharedCapabilities : ClaudeProviderCapabilities,
            turns,
          });
          return {
            ...base,
            openSession: (input) =>
              base.openSession(input).pipe(
                Effect.map((runtime) => ({
                  ...runtime,
                  ...(shared ? { unloadThread: () => Effect.void } : {}),
                  ensureThread: ({ threadId }) =>
                    runtime.ensureThread({ threadId } as never).pipe(
                      Effect.map((pt) => ({
                        ...pt,
                        id: ProviderThreadId.make(`pt:${instanceId}:${threadId}`),
                        nativeThreadRef: {
                          driver: CLAUDE_DRIVER,
                          nativeId: `native:${instanceId}:${threadId}`,
                          strength: "strong" as const,
                        },
                      })),
                    ),
                })),
              ),
          };
        };

        const instanceA = ProviderInstanceId.make(ACCT_CLAUDE_A);
        const instanceB = ProviderInstanceId.make(ACCT_CLAUDE_B);
        const sharedDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
        const preBuiltFailoverLayer = FailoverService.layer.pipe(
          Layer.provideMerge(sharedDb),
          Layer.provide(
            Layer.succeed(
              FailoverTestHooks.AccountFailoverTestHooks,
              FailoverTestHooks.AccountFailoverTestHooks.of({
                accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
              }),
            ),
          ),
        );
        const testLayer = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-weakmap-aba-",
          name: "failover-weakmap-aba",
          databaseLayer: sharedDb,
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
            makeAdapter(instanceA, turnsA, true),
            makeAdapter(instanceB, turnsB, false),
          ]),
        }).pipe(Layer.provideMerge(preBuiltFailoverLayer));

        yield* Effect.gen(function* () {
          const failover = yield* FailoverService.AccountFailoverService;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const sink = yield* EventSink.EventSinkV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const now = yield* DateTime.now;
          const runtimePolicy = {
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            cwd,
          };

          // Shared session kept live by a second thread so both detach and idle-detach stay on the live entry.
          const keeperThreadId = ThreadId.make("thread-weakmap-keeper");
          const sharedSessionId = ProviderSessionId.make("session-weakmap-shared");
          yield* sink.write({
            events: [
              threadCreatedEvent(
                "evt-wm-keeper",
                makeThread(keeperThreadId, now, { providerInstanceId: instanceA }),
                now,
              ),
            ],
          });
          const keeperSession = yield* manager.open({
            threadId: keeperThreadId,
            providerSessionId: sharedSessionId,
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy,
          });
          const keeperPt = yield* keeperSession.ensureThread({
            threadId: keeperThreadId,
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy,
          });

          // (a) Idle-detach cleans up thread entry on live shared session, while held stale handle stays pinned to epoch 1.
          const idleThreadId = ThreadId.make("thread-weakmap-idle");
          const idleAppThread = makeThread(idleThreadId, now, { providerInstanceId: instanceA });
          yield* sink.write({
            events: [threadCreatedEvent("evt-wm-idle", idleAppThread, now)],
          });
          yield* failover.switchHumanAccount({
            threadId: idleThreadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: RunId.make("run-wm-idle-1"),
          });
          const staleIdleHandle = yield* manager.open({
            threadId: idleThreadId,
            providerSessionId: sharedSessionId,
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy,
          });
          const idlePt = yield* staleIdleHandle.ensureThread({
            threadId: idleThreadId,
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy,
          });
          // Hold keeper busy while idleThread finishes a turn and idles past the 2-minute unload timeout.
          yield* manager.holdForTurnStart(
            { providerSessionId: sharedSessionId, providerThreadId: keeperPt.id, runOrdinal: 1 },
            Effect.gen(function* () {
              yield* staleIdleHandle.resumeThread({
                threadId: idleThreadId,
                providerThread: idlePt,
                modelSelection: { instanceId: instanceA, model: "claude-test" },
                runtimePolicy,
              });
              yield* manager.holdForTurnStart(
                { providerSessionId: sharedSessionId, providerThreadId: idlePt.id, runOrdinal: 1 },
                Effect.void,
              );
              yield* TestClock.adjust("3 minutes");
              yield* Effect.yieldNow;
            }),
          );
          assert.isTrue(yield* manager.isLive(sharedSessionId));
          const idleEvents = yield* eventStore
            .read({ threadId: idleThreadId, afterSequence: 0 })
            .pipe(Stream.runCollect);
          assert.isTrue(
            Array.from(idleEvents).some(
              (stored) => stored.event.type === "provider-session.detached",
            ),
          );

          // Switch idleThread A (epoch 1) -> B (epoch 2) -> A (epoch 3).
          yield* failover.switchHumanAccount({
            threadId: idleThreadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: RunId.make("run-wm-idle-2"),
          });
          yield* failover.switchHumanAccount({
            threadId: idleThreadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: RunId.make("run-wm-idle-3"),
          });

          // Fresh open re-attaches cleanly at epoch 3 (proving idle-detach cleaned up old thread state).
          const freshIdleHandle = yield* manager.open({
            threadId: idleThreadId,
            providerSessionId: sharedSessionId,
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy,
          });
          yield* freshIdleHandle.ensureThread({
            threadId: idleThreadId,
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy,
          });
          // Held pre-detach epoch-1 handle MUST still be rejected!
          const staleIdleErr = yield* staleIdleHandle
            .startTurn({
              threadId: idleThreadId,
              appThread: idleAppThread,
              providerThread: idlePt,
              runId: RunId.make("run-wm-idle-stale"),
              attemptId: RunAttemptId.make("attempt-wm-idle-stale"),
              runOrdinal: 2,
              providerTurnOrdinal: 2,
              rootNodeId: NodeId.make("node-wm-idle-stale"),
              modelSelection: { instanceId: instanceA, model: "claude-test" },
              runtimePolicy,
              message: {
                messageId: MessageId.make("msg-wm-idle-stale"),
                text: "must reject",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleIdleErr._tag, "ProviderAdapterTurnStartError");
          assert.strictEqual(
            (staleIdleErr.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );
          assert.strictEqual(
            (staleIdleErr.cause as { readonly tokenEpoch?: number })?.tokenEpoch,
            1,
          );
          assert.strictEqual(
            (staleIdleErr.cause as { readonly activeEpoch?: number })?.activeEpoch,
            3,
          );

          // (b) Explicit A (epoch 1) -> B (epoch 2) -> A (epoch 3) failover + human switch back
          // rejects a held stale epoch-1 session handle while a fresh epoch-3 handle succeeds!
          const abaThreadId = ThreadId.make("thread-weakmap-aba");
          const abaAppThread = makeThread(abaThreadId, now, { providerInstanceId: instanceA });
          yield* sink.write({
            events: [threadCreatedEvent("evt-wm-aba", abaAppThread, now)],
          });
          yield* failover.switchHumanAccount({
            threadId: abaThreadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: RunId.make("run-wm-aba-1"),
          });
          const staleA1 = yield* manager.open({
            threadId: abaThreadId,
            providerSessionId: sharedSessionId,
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy,
          });
          const ptA1 = yield* staleA1.ensureThread({
            threadId: abaThreadId,
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy,
          });

          // Rotate A (1) -> B (2) via live failover (triggers stopSession -> detach).
          const rotatedToB = yield* failover.failoverBetweenTurns({
            threadId: abaThreadId,
            runId: RunId.make("run-wm-aba-2"),
            providerDriver: CLAUDE_DRIVER,
            failedHandleId: ACCT_CLAUDE_A,
            expectedEpoch: AccountEpoch.make(1),
            resetsAt: DateTime.formatIso(DateTime.add(now, { minutes: 30 })),
          });
          assert.strictEqual(rotatedToB.activeHandleId, ACCT_CLAUDE_B);
          assert.strictEqual(rotatedToB.accountEpoch, AccountEpoch.make(2));

          // Also hold a single-thread session handle on B (epoch 2) to verify releaseEntry + B -> A -> B fencing.
          const singleSessionBId = ProviderSessionId.make("session-weakmap-single-b");
          const staleB2 = yield* manager.open({
            threadId: abaThreadId,
            providerSessionId: singleSessionBId,
            modelSelection: { instanceId: instanceB, model: "claude-test" },
            runtimePolicy,
          });
          const ptB2 = yield* staleB2.ensureThread({
            threadId: abaThreadId,
            modelSelection: { instanceId: instanceB, model: "claude-test" },
            runtimePolicy,
          });

          // Switch back B (2) -> A (3) (triggers stopSession -> releaseEntry on singleSessionBId).
          const backToA = yield* failover.switchHumanAccount({
            threadId: abaThreadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: RunId.make("run-wm-aba-3"),
          });
          assert.strictEqual(backToA.activeHandleId, ACCT_CLAUDE_A);
          assert.strictEqual(backToA.accountEpoch, AccountEpoch.make(3));
          assert.isFalse(yield* manager.isLive(singleSessionBId));

          // Re-open fresh epoch-3 handle on the same session and Account A.
          const freshA3 = yield* manager.open({
            threadId: abaThreadId,
            providerSessionId: sharedSessionId,
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy,
          });
          const turnsBeforeStale = turnsA.length;

          // Held stale epoch-1 handle MUST be rejected on ensureThread, resumeThread, and startTurn!
          const staleEnsureErr = yield* staleA1
            .ensureThread({
              threadId: abaThreadId,
              modelSelection: { instanceId: instanceA, model: "claude-test" },
              runtimePolicy,
            })
            .pipe(Effect.flip);
          assert.strictEqual(
            (staleEnsureErr.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );
          const staleResumeErr = yield* staleA1
            .resumeThread({
              threadId: abaThreadId,
              providerThread: ptA1,
              modelSelection: { instanceId: instanceA, model: "claude-test" },
              runtimePolicy,
            })
            .pipe(Effect.flip);
          assert.strictEqual(
            (staleResumeErr.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );
          const staleTurnErr = yield* staleA1
            .startTurn({
              threadId: abaThreadId,
              appThread: abaAppThread,
              providerThread: ptA1,
              runId: RunId.make("run-wm-aba-stale"),
              attemptId: RunAttemptId.make("attempt-wm-aba-stale"),
              runOrdinal: 3,
              providerTurnOrdinal: 3,
              rootNodeId: NodeId.make("node-wm-aba-stale"),
              modelSelection: { instanceId: instanceA, model: "claude-test" },
              runtimePolicy,
              message: {
                messageId: MessageId.make("msg-wm-aba-stale"),
                text: "stale epoch-1 must not run",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleTurnErr._tag, "ProviderAdapterTurnStartError");
          assert.strictEqual(
            (staleTurnErr.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );
          assert.strictEqual(turnsA.length, turnsBeforeStale);

          // Fresh epoch-3 handle starts a turn cleanly on Account A.
          const ptA3 = yield* freshA3.ensureThread({
            threadId: abaThreadId,
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy,
          });
          yield* freshA3.startTurn({
            threadId: abaThreadId,
            appThread: abaAppThread,
            providerThread: ptA3,
            runId: RunId.make("run-wm-aba-fresh"),
            attemptId: RunAttemptId.make("attempt-wm-aba-fresh"),
            runOrdinal: 4,
            providerTurnOrdinal: 4,
            rootNodeId: NodeId.make("node-wm-aba-fresh"),
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimePolicy,
            message: {
              messageId: MessageId.make("msg-wm-aba-fresh"),
              text: "fresh epoch-3 runs cleanly",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          assert.strictEqual(turnsA.length, turnsBeforeStale + 1);

          // Switch A (3) -> B (4), reopen the same single-thread session id, and verify stale epoch-2 handle is rejected.
          const backToB = yield* failover.switchHumanAccount({
            threadId: abaThreadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: RunId.make("run-wm-aba-4"),
          });
          assert.strictEqual(backToB.accountEpoch, AccountEpoch.make(4));
          const freshB4 = yield* manager.open({
            threadId: abaThreadId,
            providerSessionId: singleSessionBId,
            modelSelection: { instanceId: instanceB, model: "claude-test" },
            runtimePolicy,
          });
          const staleSingleErr = yield* staleB2
            .startTurn({
              threadId: abaThreadId,
              appThread: abaAppThread,
              providerThread: ptB2,
              runId: RunId.make("run-wm-aba-stale-b2"),
              attemptId: RunAttemptId.make("attempt-wm-aba-stale-b2"),
              runOrdinal: 5,
              providerTurnOrdinal: 5,
              rootNodeId: NodeId.make("node-wm-aba-stale-b2"),
              modelSelection: { instanceId: instanceB, model: "claude-test" },
              runtimePolicy,
              message: {
                messageId: MessageId.make("msg-wm-aba-stale-b2"),
                text: "stale single-thread handle must reject",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleSingleErr._tag, "ProviderAdapterTurnStartError");
          assert.strictEqual(
            (staleSingleErr.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );
          assert.strictEqual(turnsB.length, 0);
          const ptB4 = yield* freshB4.ensureThread({
            threadId: abaThreadId,
            modelSelection: { instanceId: instanceB, model: "claude-test" },
            runtimePolicy,
          });
          yield* freshB4.startTurn({
            threadId: abaThreadId,
            appThread: abaAppThread,
            providerThread: ptB4,
            runId: RunId.make("run-wm-aba-fresh-b4"),
            attemptId: RunAttemptId.make("attempt-wm-aba-fresh-b4"),
            runOrdinal: 6,
            providerTurnOrdinal: 6,
            rootNodeId: NodeId.make("node-wm-aba-fresh-b4"),
            modelSelection: { instanceId: instanceB, model: "claude-test" },
            runtimePolicy,
            message: {
              messageId: MessageId.make("msg-wm-aba-fresh-b4"),
              text: "fresh epoch-4 runs cleanly",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          assert.strictEqual(turnsB.length, 1);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect(
    "UsageLimitRecoveryWorker filters project-enabled handles atomically so pool [A, B, C] with B project-disabled rotates A -> C without skipping C",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("usage-limit-project-pool-abc");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsC: Array<McpToolkitSupport.ScriptedStartedTurn> = [];

        const makeAdapter = (
          instanceId: ProviderInstanceId,
          turns: Array<McpToolkitSupport.ScriptedStartedTurn>,
        ): ProviderAdapter.ProviderAdapter["Service"] => {
          const base = McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver: CLAUDE_DRIVER,
            model: "claude-test",
            cwd,
            capabilities: ClaudeProviderCapabilities,
            turns,
          });
          return {
            ...base,
            openSession: (input) =>
              base.openSession(input).pipe(
                Effect.map((runtime) => ({
                  ...runtime,
                  ensureThread: ({ threadId }) =>
                    runtime.ensureThread({ threadId } as never).pipe(
                      Effect.map((pt) => ({
                        ...pt,
                        id: ProviderThreadId.make(`provider-thread:${instanceId}:${threadId}`),
                        nativeThreadRef: {
                          driver: CLAUDE_DRIVER,
                          nativeId: `native:${instanceId}:${threadId}`,
                          strength: "strong" as const,
                        },
                      })),
                    ),
                })),
              ),
          };
        };

        const projectId = ProjectId.make("project:limit-pool-abc");
        const instanceA = ProviderInstanceId.make(ACCT_CLAUDE_A);
        const instanceB = ProviderInstanceId.make(ACCT_CLAUDE_B);
        const instanceC = ProviderInstanceId.make(ACCT_CLAUDE_C);
        const sweeps = new Map<string, Effect.Effect<void>>();

        const sharedDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
        const preBuiltFailover = FailoverService.layer.pipe(
          Layer.provideMerge(sharedDb),
          Layer.provide(
            Layer.succeed(
              FailoverTestHooks.AccountFailoverTestHooks,
              FailoverTestHooks.AccountFailoverTestHooks.of({
                accountPool: new Map([
                  [CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B, ACCT_CLAUDE_C]],
                ]),
              }),
            ),
          ),
        );
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-limit-pool-abc-",
          name: "limit-pool-abc",
          databaseLayer: sharedDb,
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
            makeAdapter(instanceA, turnsA),
            makeAdapter(instanceB, turnsB),
            makeAdapter(instanceC, turnsC),
          ]),
          settings: {
            autoResumeLimitedThreads: true,
            snoozeLimitedThreads: true,
            providerInstances: {
              [instanceA]: { driver: CLAUDE_DRIVER, enabled: true },
              [instanceB]: { driver: CLAUDE_DRIVER, enabled: true },
              [instanceC]: { driver: CLAUDE_DRIVER, enabled: true },
            },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [instanceB]: { enabled: false },
                },
              },
            },
          },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:limit-pool-abc"),
            "Limit Pool ABC",
          ),
        }).pipe(Layer.provideMerge(preBuiltFailover));

        const layerTest = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.succeed(TaskScheduler.Scheduler, {
              register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                }),
            }),
          ),
          Layer.provideMerge(base),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const failover = yield* FailoverService.AccountFailoverService;

          const watch = (
            predicate: (event: {
              readonly type: string;
              readonly threadId: ThreadId;
              readonly payload: unknown;
            }) => boolean,
          ) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter((event) => predicate(event)),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          const threadId = ThreadId.make("thread-limit-pool-abc");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-pool-abc"),
            threadId,
            projectId,
            title: "Pool ABC",
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: null,
          });

          const turnARunning = yield* watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-pool-abc"),
            threadId,
            messageId: MessageId.make("msg-pool-abc-1"),
            text: "Start work",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnARunning);

          const turnA = turnsA.find((entry) => entry.turn.threadId === threadId)!;
          const providerTurnA = (yield* orchestrator.getThreadProjection(threadId))
            .providerTurns[0]!;
          const now = yield* DateTime.now;
          const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 30 }));

          const failedRunA = yield* watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "run.updated" &&
              (event.payload as { readonly id?: string; readonly status?: string }).id ===
                turnA.turn.runId &&
              (event.payload as { readonly status?: string }).status === "failed",
          );
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver: CLAUDE_DRIVER,
                providerTurn: { ...providerTurnA, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver: CLAUDE_DRIVER,
                providerThreadId: providerTurnA.providerThreadId,
                providerTurnId: providerTurnA.id,
                runOrdinal: turnA.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached on A.",
                  code: null,
                  retryable: null,
                  resetAt,
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(turnA.events, event),
            { discard: true },
          );
          yield* Fiber.join(failedRunA);
          yield* worker.drain();

          const turnCRunning = yield* watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* sweeps.get("usage-limit-recovery")!;
          yield* worker.drain();
          yield* Fiber.join(turnCRunning);

          const status = yield* failover.getStatus({
            threadId,
            providerDriver: CLAUDE_DRIVER,
          });
          assert.strictEqual(status.state, "ROTATED");
          assert.strictEqual(status.activeHandleId, ACCT_CLAUDE_C);
          assert.strictEqual(status.accountEpoch, AccountEpoch.make(2));

          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(projection.thread.providerInstanceId, instanceC);
          assert.isNull(projection.thread.limitRecovery ?? null);
          assert.strictEqual(turnsB.length, 0);
          assert.strictEqual(turnsC.filter((entry) => entry.turn.threadId === threadId).length, 1);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "aborts failover cleanly without committing the new epoch when revokeAndDrainEpoch is interrupted during session stop or AgentScope kill",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        const stopperEntered = yield* Deferred.make<void>();
        const releaseStopper = yield* Deferred.make<void>();
        const killEntered = yield* Deferred.make<void>();
        const releaseKill = yield* Deferred.make<void>();

        const blockingAgentScope = {
          wrap: ({
            command,
            args,
          }: {
            readonly command: string;
            readonly args: ReadonlyArray<string>;
          }) => Effect.succeed({ command, args }),
          oomKilled: () => Effect.succeed(false),
          stop: () => Effect.void,
          hold: () => Effect.void,
          kill: () =>
            Deferred.succeed(killEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseKill)),
              Effect.as(true),
            ),
          controlGroups: Effect.undefined,
          clear: () => Effect.void,
        };

        const testLayer = makeFailoverTestLayer({
          accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
        });

        yield* Effect.gen(function* () {
          const failover = yield* FailoverService.AccountFailoverService;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const resetsAt = DateTime.formatIso(DateTime.add(now, { minutes: 30 }));

          // Case 1: Interrupt while blocked inside registered session stopper.
          const threadStop = ThreadId.make("thread-interrupt-stopper");
          yield* failover.switchHumanAccount({
            threadId: threadStop,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: RunId.make("run-int-stop-1"),
          });

          const stopperScope = yield* Scope.make();
          yield* failover
            .registerSessionStopper(() =>
              Deferred.succeed(stopperEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseStopper)),
              ),
            )
            .pipe(Effect.provideService(Scope.Scope, stopperScope));

          const failoverFiber = yield* failover
            .failoverBetweenTurns({
              threadId: threadStop,
              runId: RunId.make("run-int-stop-2"),
              providerDriver: CLAUDE_DRIVER,
              failedHandleId: ACCT_CLAUDE_A,
              expectedEpoch: AccountEpoch.make(1),
              resetsAt,
            })
            .pipe(Effect.forkChild);

          yield* Deferred.await(stopperEntered);
          yield* Fiber.interrupt(failoverFiber);
          const stopExit = yield* Fiber.await(failoverFiber);
          assert.isTrue(Exit.isFailure(stopExit) && Cause.hasInterruptsOnly(stopExit.cause));

          const stopRows = yield* sql<{
            readonly active_handle_id: string | null;
            readonly account_epoch: number;
          }>`
            SELECT active_handle_id, account_epoch
            FROM phase2_account_epochs
            WHERE thread_id = ${threadStop}
          `;
          assert.strictEqual(stopRows[0]?.active_handle_id, null);
          assert.strictEqual(stopRows[0]?.account_epoch, 1);

          const cooldownRows = yield* sql<{ readonly handle_id: string }>`
            SELECT handle_id
            FROM phase2_account_cooldowns
            WHERE handle_id = ${ACCT_CLAUDE_A}
          `;
          assert.strictEqual(cooldownRows.length, 0);

          yield* Scope.close(stopperScope, Exit.void);

          // Case 2: Interrupt while blocked inside AgentScope.kill during switchHumanAccount.
          const threadKill = ThreadId.make("thread-interrupt-kill");
          yield* failover.switchHumanAccount({
            threadId: threadKill,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: RunId.make("run-int-kill-1"),
          });

          const switchFiber = yield* failover
            .switchHumanAccount({
              threadId: threadKill,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_B,
              activeRunId: RunId.make("run-int-kill-2"),
            })
            .pipe(Effect.provideService(AgentScope, blockingAgentScope), Effect.forkChild);

          yield* Deferred.await(killEntered);
          yield* Fiber.interrupt(switchFiber);
          const killExit = yield* Fiber.await(switchFiber);
          assert.isTrue(Exit.isFailure(killExit) && Cause.hasInterruptsOnly(killExit.cause));

          const killRows = yield* sql<{
            readonly active_handle_id: string | null;
            readonly account_epoch: number;
          }>`
            SELECT active_handle_id, account_epoch
            FROM phase2_account_epochs
            WHERE thread_id = ${threadKill}
          `;
          assert.strictEqual(killRows[0]?.active_handle_id, null);
          assert.strictEqual(killRows[0]?.account_epoch, 1);
        }).pipe(
          Effect.ensuring(
            Effect.all([
              Deferred.succeed(releaseStopper, undefined).pipe(Effect.ignore),
              Deferred.succeed(releaseKill, undefined).pipe(Effect.ignore),
            ]),
          ),
          Effect.provide(testLayer),
        );
      }),
  );

  it.effect(
    "fences stale resolved requests, non-CAS idle/failed subagents and tools, forged CAS payload edits, and detached active threads while allowing CAS-verified teardown",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("failover-fence-bypass-regression");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapterA = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ProviderInstanceId.make(ACCT_CLAUDE_A),
          driver: CLAUDE_DRIVER,
          model: "claude-test",
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const sharedDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
        const preBuiltFailover = FailoverService.layer.pipe(
          Layer.provideMerge(sharedDb),
          Layer.provide(
            Layer.succeed(
              FailoverTestHooks.AccountFailoverTestHooks,
              FailoverTestHooks.AccountFailoverTestHooks.of({
                accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
              }),
            ),
          ),
        );
        const testLayer = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-fence-bypass-",
          name: "failover-fence-bypass",
          databaseLayer: sharedDb,
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapterA),
        }).pipe(Layer.provideMerge(preBuiltFailover));

        yield* Effect.gen(function* () {
          const failover = yield* FailoverService.AccountFailoverService;
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const later = DateTime.add(now, { seconds: 5 });

          const threadId = ThreadId.make("thread-fence-bypass-reg");
          const sessionId = ProviderSessionId.make("session-fence-bypass-reg");
          const providerThreadId = ProviderThreadId.make("pt-fence-bypass-reg");
          const runId = RunId.make("run-fence-bypass-1");
          const requestNodeId = NodeId.make("node-fb-req-1");
          const requestId = RuntimeRequestId.make("req-fb-1");
          const toolItemId = TurnItemId.make("item-fb-cmd-1");
          const parkedSubagentId = NodeId.make("node-fb-parked-sub");
          const instanceA = ProviderInstanceId.make(ACCT_CLAUDE_A);

          yield* sink.write({
            events: [
              threadCreatedEvent(
                "evt-fb-thread",
                makeThread(threadId, now, { providerInstanceId: instanceA }),
                now,
              ),
            ],
          });
          yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: runId,
          });

          const activeCmdItem = {
            id: toolItemId,
            type: "command_execution" as const,
            threadId,
            runId,
            nodeId: null,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running" as const,
            title: "Run check",
            input: "echo ok",
            output: "",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          };
          const parkedSubagent = {
            id: parkedSubagentId,
            threadId,
            runId,
            parentNodeId: parkedSubagentId,
            origin: "provider_native" as const,
            createdBy: "agent" as const,
            driver: CLAUDE_DRIVER,
            providerInstanceId: instanceA,
            providerThreadId,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "idle worker",
            title: "Idle Worker",
            model: "claude-test",
            status: "idle" as const,
            parked: true as const,
            result: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          };

          yield* sink.write({
            events: [
              providerThreadUpdatedEvent(
                "evt-fb-pt",
                makeProviderThread(threadId, providerThreadId, now, {
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: instanceA,
                  providerSessionId: sessionId,
                  status: "active",
                }),
                now,
              ),
              turnItemUpdatedEvent("evt-fb-cmd", activeCmdItem, now),
              {
                id: EventId.make("evt-fb-parked-sub"),
                type: "subagent.updated",
                threadId,
                runId,
                nodeId: parkedSubagentId,
                driver: CLAUDE_DRIVER,
                providerInstanceId: instanceA,
                occurredAt: now,
                payload: parkedSubagent,
              },
            ],
          });

          // Rotate thread to Account B so Account A is strictly stale.
          yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: RunId.make("run-fence-bypass-2"),
          });

          const expectWriteFenced = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            effect.pipe(
              Effect.flip,
              Effect.map((err) => {
                assert.strictEqual((err as { readonly _tag?: string })._tag, "EventSinkWriteError");
                assert.strictEqual(
                  (
                    (err as { readonly cause?: { readonly _tag?: string } }).cause as {
                      readonly _tag?: string;
                    }
                  )?._tag,
                  "StaleAccountFencedError",
                );
              }),
            );

          // 1. Stale resolved runtime request must be fenced.
          yield* expectWriteFenced(
            sink.write({
              events: [
                {
                  id: EventId.make("evt-fb-stale-resolved-req"),
                  type: "runtime-request.updated",
                  threadId,
                  runId,
                  nodeId: requestNodeId,
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: instanceA,
                  occurredAt: later,
                  payload: {
                    id: requestId,
                    nodeId: requestNodeId,
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "command",
                    status: "resolved",
                    responseCapability: { type: "live", providerSessionId: sessionId },
                    createdAt: now,
                    resolvedAt: later,
                  },
                },
              ],
            }),
          );

          // 2. Stale non-CAS subagent.updated (idle or failed) on sink.write must be fenced.
          yield* expectWriteFenced(
            sink.write({
              events: [
                {
                  id: EventId.make("evt-fb-stale-idle-sub"),
                  type: "subagent.updated",
                  threadId,
                  runId,
                  nodeId: parkedSubagentId,
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: instanceA,
                  occurredAt: later,
                  payload: {
                    ...parkedSubagent,
                    parked: undefined,
                    result: "forged stale result",
                    updatedAt: later,
                  },
                },
              ],
            }),
          );
          yield* expectWriteFenced(
            sink.write({
              events: [
                {
                  id: EventId.make("evt-fb-stale-failed-sub"),
                  type: "subagent.updated",
                  threadId,
                  runId,
                  nodeId: parkedSubagentId,
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: instanceA,
                  occurredAt: later,
                  payload: {
                    ...parkedSubagent,
                    status: "failed",
                    result: "forged failure",
                    updatedAt: later,
                  },
                },
              ],
            }),
          );

          // 3. Stale failed command_execution / dynamic_tool / subagent turn-items on sink.write must be fenced.
          yield* expectWriteFenced(
            sink.write({
              events: [
                {
                  ...turnItemUpdatedEvent(
                    "evt-fb-stale-failed-cmd",
                    {
                      ...activeCmdItem,
                      status: "failed",
                      output: "forged stale output",
                      completedAt: later,
                      updatedAt: later,
                    },
                    later,
                  ),
                  providerInstanceId: instanceA,
                },
              ],
            }),
          );

          // 4. Stale provider-thread.updated claiming status: "active" with providerSessionId: null must be fenced.
          yield* expectWriteFenced(
            sink.write({
              events: [
                providerThreadUpdatedEvent(
                  "evt-fb-stale-detached-active",
                  makeProviderThread(threadId, providerThreadId, later, {
                    driver: CLAUDE_DRIVER,
                    providerInstanceId: instanceA,
                    providerSessionId: null,
                    status: "active",
                  }),
                  later,
                ),
              ],
            }),
          );

          // 5. Forged CAS payload edits (mutating output / result during teardown) must be fenced!
          yield* expectWriteFenced(
            sink.writeIfTurnItemUnchanged({
              expected: activeCmdItem,
              events: [
                {
                  ...turnItemUpdatedEvent(
                    "evt-fb-forged-cas-cmd",
                    {
                      ...activeCmdItem,
                      status: "interrupted",
                      output: "forged cas output",
                      completedAt: later,
                      updatedAt: later,
                    },
                    later,
                  ),
                  providerInstanceId: instanceA,
                },
              ],
            }),
          );
          const { parked: _omittedParked, ...unparkedPayload } = parkedSubagent;
          yield* expectWriteFenced(
            sink.writeIfSubagentUnchanged({
              expected: parkedSubagent,
              events: [
                {
                  id: EventId.make("evt-fb-forged-cas-sub"),
                  type: "subagent.updated",
                  threadId,
                  runId,
                  nodeId: parkedSubagentId,
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: instanceA,
                  occurredAt: later,
                  payload: {
                    ...unparkedPayload,
                    result: "forged cas unpark result",
                    updatedAt: later,
                  },
                },
              ],
            }),
          );

          // 6. Legitimate CAS teardown (unchanged fields except teardown status/parked/timestamps) passes even during active_handle_id=NULL!
          yield* sql`
            UPDATE phase2_account_epochs
            SET active_handle_id = NULL
            WHERE thread_id = ${threadId}
          `;
          const cmdTeardown = yield* sink.writeIfTurnItemUnchanged({
            expected: activeCmdItem,
            events: [
              {
                ...turnItemUpdatedEvent(
                  "evt-fb-legit-cas-cmd",
                  {
                    ...activeCmdItem,
                    status: "interrupted",
                    completedAt: later,
                    updatedAt: later,
                  },
                  later,
                ),
                providerInstanceId: instanceA,
              },
            ],
          });
          assert.isTrue(cmdTeardown.committed);

          const subUnpark = yield* sink.writeIfSubagentUnchanged({
            expected: parkedSubagent,
            events: [
              {
                id: EventId.make("evt-fb-legit-cas-unpark"),
                type: "subagent.updated",
                threadId,
                runId,
                nodeId: parkedSubagentId,
                driver: CLAUDE_DRIVER,
                providerInstanceId: instanceA,
                occurredAt: later,
                payload: {
                  ...unparkedPayload,
                  updatedAt: later,
                },
              },
            ],
          });
          assert.isTrue(subUnpark.committed);

          const proj = yield* projections.getThreadProjection(threadId);
          assert.strictEqual(
            proj.turnItems.find((i) => i.id === toolItemId)?.status,
            "interrupted",
          );
          assert.strictEqual(
            proj.subagents.find((s) => s.id === parkedSubagentId)?.parked,
            undefined,
          );
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect(
    "mid-turn switchHumanAccount stops Account A, settles the active Orchestrator run cleanly without retry loop, fences stale completion writes, and lets Account B complete the next turn",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("failover-midturn-switch-live");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];

        const makeAdapter = (
          instanceId: ProviderInstanceId,
          turns: Array<McpToolkitSupport.ScriptedStartedTurn>,
        ): ProviderAdapter.ProviderAdapter["Service"] => {
          const base = McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver: CLAUDE_DRIVER,
            model: "claude-test",
            cwd,
            capabilities: ClaudeProviderCapabilities,
            turns,
          });
          return {
            ...base,
            openSession: (input) =>
              base.openSession(input).pipe(
                Effect.map((runtime) => ({
                  ...runtime,
                  ensureThread: ({ threadId }) =>
                    runtime.ensureThread({ threadId } as never).pipe(
                      Effect.map((pt) => ({
                        ...pt,
                        id: ProviderThreadId.make(`provider-thread:${instanceId}:${threadId}`),
                        nativeThreadRef: {
                          driver: CLAUDE_DRIVER,
                          nativeId: `native:${instanceId}:${threadId}`,
                          strength: "strong" as const,
                        },
                      })),
                    ),
                })),
              ),
          };
        };

        const projectId = ProjectId.make("project:midturn-switch-live");
        const instanceA = ProviderInstanceId.make(ACCT_CLAUDE_A);
        const instanceB = ProviderInstanceId.make(ACCT_CLAUDE_B);

        const sharedDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
        const preBuiltFailover = FailoverService.layer.pipe(
          Layer.provideMerge(sharedDb),
          Layer.provide(
            Layer.succeed(
              FailoverTestHooks.AccountFailoverTestHooks,
              FailoverTestHooks.AccountFailoverTestHooks.of({
                accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
              }),
            ),
          ),
        );
        const testLayer = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-midturn-switch-live-",
          name: "midturn-switch-live",
          databaseLayer: sharedDb,
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
            makeAdapter(instanceA, turnsA),
            makeAdapter(instanceB, turnsB),
          ]),
          settings: {
            providerInstances: {
              [instanceA]: { driver: CLAUDE_DRIVER, enabled: true },
              [instanceB]: { driver: CLAUDE_DRIVER, enabled: true },
            },
          },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:midturn-switch-live"),
            "Midturn Switch Live",
          ),
        }).pipe(Layer.provideMerge(preBuiltFailover));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const failover = yield* FailoverService.AccountFailoverService;
          const sink = yield* EventSink.EventSinkV2;

          const watch = (
            predicate: (event: {
              readonly type: string;
              readonly threadId: ThreadId;
              readonly payload: unknown;
            }) => boolean,
          ) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter((event) => predicate(event)),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          const threadId = ThreadId.make("thread-midturn-switch-live");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-midturn-live"),
            threadId,
            projectId,
            title: "Midturn Switch Live",
            modelSelection: { instanceId: instanceA, model: "claude-test" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: null,
          });

          const turnARunning = yield* watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-midturn-a"),
            threadId,
            messageId: MessageId.make("msg-midturn-a"),
            text: "Start turn on A",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnARunning);

          const turnA = turnsA.find((entry) => entry.turn.threadId === threadId)!;
          const runAFailed = yield* watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "run.updated" &&
              (event.payload as { readonly id?: string; readonly status?: string }).id ===
                turnA.turn.runId &&
              (event.payload as { readonly status?: string }).status === "failed",
          );

          // Trigger mid-turn human switch to Account B; must stop Account A and let
          // RunExecutionService settle run A to "failed" immediately with ZERO retry delay.
          const switched = yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: turnA.turn.runId,
          });
          assert.strictEqual(switched.activeHandleId, ACCT_CLAUDE_B);
          assert.strictEqual(switched.accountEpoch, AccountEpoch.make(2));

          // Settles immediately without advancing TestClock (proving zero exponential-backoff retry loop!).
          yield* Fiber.join(runAFailed);

          const afterSwitchProj = yield* orchestrator.getThreadProjection(threadId);
          const settledRunA = afterSwitchProj.runs.find((r) => r.id === turnA.turn.runId);
          assert.strictEqual(settledRunA?.status, "failed");

          // Now switch thread model selection to Account B and start turn B.
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("set-model-midturn-b"),
            threadId,
            modelSelection: { instanceId: instanceB, model: "claude-test" },
          });
          const turnBRunning = yield* watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-midturn-b"),
            threadId,
            messageId: MessageId.make("msg-midturn-b"),
            text: "Continue on B",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnBRunning);

          const turnB = turnsB.find((entry) => entry.turn.threadId === threadId)!;
          const projWithB = yield* orchestrator.getThreadProjection(threadId);
          const runningRunB = projWithB.runs.find((r) => r.id === turnB.turn.runId)!;
          const now = yield* DateTime.now;

          // Negative check: stale Account A cannot abuse writeIfRunCurrent to settle Account B's
          // running run to "failed" OR "completed".
          const staleFailAttempt = yield* sink
            .writeIfRunCurrent({
              threadId,
              runId: runningRunB.id,
              activeAttemptId: runningRunB.activeAttemptId!,
              expectedStatus: "running",
              events: [
                {
                  ...runEvent(
                    "evt-stale-fail-b",
                    "run.updated",
                    { ...runningRunB, status: "failed", completedAt: now },
                    now,
                  ),
                  providerInstanceId: instanceA,
                },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleFailAttempt._tag, "EventSinkWriteError");
          assert.strictEqual(
            (staleFailAttempt.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );

          const staleCompleteAttempt = yield* sink
            .writeIfRunCurrent({
              threadId,
              runId: runningRunB.id,
              activeAttemptId: runningRunB.activeAttemptId!,
              expectedStatus: "running",
              events: [
                {
                  ...runEvent(
                    "evt-stale-complete-b",
                    "run.updated",
                    { ...runningRunB, status: "completed", completedAt: now },
                    now,
                  ),
                  providerInstanceId: instanceA,
                },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleCompleteAttempt._tag, "EventSinkWriteError");
          assert.strictEqual(
            (staleCompleteAttempt.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );

          // Account B finishes cleanly.
          const providerTurnB = projWithB.providerTurns.find((pt) => pt.status === "running")!;
          const runBCompleted = yield* watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "run.updated" &&
              (event.payload as { readonly id?: string; readonly status?: string }).id ===
                turnB.turn.runId &&
              (event.payload as { readonly status?: string }).status === "completed",
          );
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver: CLAUDE_DRIVER,
                providerTurn: { ...providerTurnB, status: "completed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver: CLAUDE_DRIVER,
                providerThreadId: providerTurnB.providerThreadId,
                providerTurnId: providerTurnB.id,
                runOrdinal: turnB.turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(turnB.events, event),
            { discard: true },
          );
          yield* Fiber.join(runBCompleted);

          const finalProj = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(
            finalProj.runs.find((r) => r.id === turnB.turn.runId)?.status,
            "completed",
          );
        }).pipe(Effect.provide(testLayer));
      }),
  );
});
