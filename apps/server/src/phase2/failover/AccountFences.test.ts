import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AccountEpoch, AccountHandleId } from "@t3tools/contracts/phase2/failover";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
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
import { descriptorOf } from "../../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { layerProviderInstances, makeProviderInstanceFixture } from "./accountFixtures.testkit.ts";
import * as FencedSessions from "./fencedSessions.ts";
import * as FailoverService from "./service.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

const ACCT_CLAUDE_A = AccountHandleId.make("acct-claude-a");
const ACCT_CLAUDE_B = AccountHandleId.make("acct-claude-b");

const BASE_TIME = DateTime.makeUnsafe("2026-12-16T12:00:00.000Z");

/** What a usage limit does to the thread's binding; resolves to the epoch now in force. */
const moveTo = (threadId: ThreadId, account: AccountHandleId) =>
  Effect.gen(function* () {
    const failover = yield* FailoverService.AccountFailoverService;
    // Discards the undo: these switches land.
    void (yield* failover.beginSwitch({
      threadId,
      target: ProviderInstanceId.make(account),
      limitedRunId: RunId.make(`limited:${threadId}`),
    }));
    return (yield* failover.getBinding(threadId))?.accountEpoch;
  });

describe("account fences", () => {
  it.effect(
    "enforces live EventSink fencing for revoked/rotated threads while letting unmanaged threads and teardown events pass",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const now = yield* DateTime.now;
        const sql = yield* SqlClient.SqlClient;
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
        yield* moveTo(managedThreadId, ACCT_CLAUDE_A);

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
        yield* moveTo(managedThreadId, ACCT_CLAUDE_B);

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
          EventSink.layer.pipe(
            Layer.provideMerge(FailoverService.layer),
            Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
            Layer.provideMerge(
              Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layerDigest),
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

        const sharedDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
        const testLayer = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-session-fence-",
          name: "failover-session-fence",
          databaseLayer: sharedDb,
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
        }).pipe(Layer.provideMerge(FailoverService.layer.pipe(Layer.provideMerge(sharedDb))));

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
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
          yield* moveTo(managedThreadId, ACCT_CLAUDE_A);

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
            yield* moveTo(managedThreadId, ACCT_CLAUDE_A);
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
          yield* moveTo(managedToolThread, ACCT_CLAUDE_A);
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
          yield* moveTo(managedToolThread, ACCT_CLAUDE_B);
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
    "a switch stops the live session and kills the agent's processes, even if that kill fails",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("failover-real-teardown");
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
            Effect.sync(() => {
              killedThreads.push(threadId);
            }).pipe(Effect.andThen(Effect.die(new Error("systemd scope unsupported")))),
          controlGroups: Effect.undefined,
          clear: () => Effect.void,
        };

        const envDescriptor = descriptorOf(
          EnvironmentId.make("env-failover-teardown"),
          "Failover Teardown",
        );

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
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-teardown-",
          name: "failover-teardown",
          databaseLayer: sharedDb,
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapterA),
          environmentDescriptor: envDescriptor,
        });

        const threadId = ThreadId.make("thread-real-teardown");
        const sessionId = ProviderSessionId.make("session-real-teardown");

        const testLayer = base.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              FailoverService.layer.pipe(Layer.provideMerge(sharedDb)),
              Layer.succeed(AgentScope, mockAgentScope),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;

          yield* moveTo(threadId, ACCT_CLAUDE_A);

          // Open a real provider session for this thread.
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

          assert.strictEqual(yield* moveTo(threadId, ACCT_CLAUDE_B), AccountEpoch.make(2));
          assert.isFalse(yield* sessionManager.isLive(sessionId));
          assert.deepStrictEqual(killedThreads, [threadId, threadId]);
        }).pipe(Effect.provide(testLayer));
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
        const preBuiltFailoverLayer = FailoverService.layer.pipe(Layer.provideMerge(sharedDb));
        const testLayer = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-teardown-sink-",
          name: "failover-teardown-sink",
          databaseLayer: sharedDb,
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapterA),
        }).pipe(Layer.provideMerge(preBuiltFailoverLayer));

        yield* Effect.gen(function* () {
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
          yield* moveTo(threadId, ACCT_CLAUDE_A);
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
          yield* moveTo(threadId, ACCT_CLAUDE_B);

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
        const preBuiltFailoverLayer = FailoverService.layer.pipe(Layer.provideMerge(sharedDb));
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
          yield* moveTo(idleThreadId, ACCT_CLAUDE_A);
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
          yield* moveTo(idleThreadId, ACCT_CLAUDE_B);
          yield* moveTo(idleThreadId, ACCT_CLAUDE_A);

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
          yield* moveTo(abaThreadId, ACCT_CLAUDE_A);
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
          assert.strictEqual(yield* moveTo(abaThreadId, ACCT_CLAUDE_B), AccountEpoch.make(2));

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
          assert.strictEqual(yield* moveTo(abaThreadId, ACCT_CLAUDE_A), AccountEpoch.make(3));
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
          assert.strictEqual(yield* moveTo(abaThreadId, ACCT_CLAUDE_B), AccountEpoch.make(4));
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
        const preBuiltFailover = FailoverService.layer.pipe(Layer.provideMerge(sharedDb));
        const testLayer = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-fence-bypass-",
          name: "failover-fence-bypass",
          databaseLayer: sharedDb,
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapterA),
        }).pipe(Layer.provideMerge(preBuiltFailover));

        yield* Effect.gen(function* () {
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
          yield* moveTo(threadId, ACCT_CLAUDE_A);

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
          yield* moveTo(threadId, ACCT_CLAUDE_B);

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
    "an account switch mid-turn stops Account A, settles the active Orchestrator run cleanly without retry loop, fences stale completion writes, and lets Account B complete the next turn",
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
        const preBuiltFailover = FailoverService.layer.pipe(Layer.provideMerge(sharedDb));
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
          yield* moveTo(threadId, ACCT_CLAUDE_A);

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
          assert.strictEqual(yield* moveTo(threadId, ACCT_CLAUDE_B), AccountEpoch.make(2));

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

  it.effect("records the epoch verified after opening so get() enforces it on later turns", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:fenced-open-epoch");
      const accountA = ProviderInstanceId.make(ACCT_CLAUDE_A);
      const sessA = ProviderSessionId.make("sess:fenced-open-epoch");
      const openEntered = yield* Deferred.make<void>();
      const releaseOpen = yield* Deferred.make<void>();
      const runtime = {
        providerSessionId: sessA,
        driver: CLAUDE_DRIVER,
        instanceId: accountA,
        providerSession: {} as never,
        ensureThread: () => Effect.succeed({} as never),
        resumeThread: () => Effect.succeed({} as never),
        startTurn: () => Effect.succeed({} as never),
      } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
      const inner = {
        open: () =>
          Deferred.succeed(openEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseOpen)),
            Effect.as(runtime),
          ),
        get: () => Effect.succeedSome(runtime),
        isLive: () => Effect.succeed(true),
        detach: () => Effect.void,
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2Shape;

      const testLayer = FailoverService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            SqlitePersistence.layerMemory,
            layerProviderInstances([
              makeProviderInstanceFixture({ instanceId: accountA, driver: CLAUDE_DRIVER }),
            ]),
            Layer.succeed(AgentScope, {
              kill: () => Effect.void,
            } as unknown as (typeof AgentScope)["Service"]),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: threadId,
          project_id: "project:fenced-open-epoch",
          title: "Fenced open epoch",
          default_provider: CLAUDE_DRIVER,
          provider_instance_id: accountA,
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: DateTime.formatIso(BASE_TIME),
          updated_at: DateTime.formatIso(BASE_TIME),
          payload_json: "{}",
        })}`;
        const failover = yield* FailoverService.AccountFailoverService;
        const wrapped = yield* FencedSessions.wrap(inner);
        const opening = yield* Effect.forkScoped(
          wrapped.open({
            threadId,
            providerSessionId: sessA,
            modelSelection: { instanceId: accountA, model: "claude-test" },
          } as never),
        );
        yield* Deferred.await(openEntered);
        yield* failover.setPin({
          threadId,
          providerDriver: CLAUDE_DRIVER,
          pinned: true,
          expectedHandleId: ACCT_CLAUDE_A,
        });
        yield* Deferred.succeed(releaseOpen, undefined);
        yield* Fiber.join(opening);

        yield* sql`UPDATE phase2_account_epochs SET account_epoch = 3 WHERE thread_id = ${threadId}`;
        const fetched = Option.getOrThrow(yield* wrapped.get(sessA));
        const exit = yield* Effect.exit(
          fetched.startTurn({
            threadId,
            runId: RunId.make("run:stale-after-open"),
            providerThread: { id: ProviderThreadId.make("pt:stale-after-open") } as never,
          } as never),
        );
        assert.isTrue(Exit.isFailure(exit));
      }).pipe(Effect.scoped, Effect.provide(testLayer));
    }),
  );

  it.effect(
    "retries all undrained sessions of a thread when opening a session on its new account",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:fenced-undrained-retry");
        const accountA = ProviderInstanceId.make(ACCT_CLAUDE_A);
        const accountB = ProviderInstanceId.make(ACCT_CLAUDE_B);
        const sessA = ProviderSessionId.make("sess:undrained-a");
        const sessB = ProviderSessionId.make("sess:undrained-b");
        const detachCalls: Array<ProviderSessionId> = [];
        let failFirstDetach = true;
        const runtimeFor = (id: ProviderSessionId, instanceId: ProviderInstanceId) =>
          ({
            providerSessionId: id,
            driver: CLAUDE_DRIVER,
            instanceId,
            providerSession: {} as never,
            ensureThread: () => Effect.die("unused"),
            resumeThread: () => Effect.die("unused"),
            startTurn: () => Effect.die("unused"),
          }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
        const inner = {
          open: (input: {
            readonly providerSessionId: ProviderSessionId;
            readonly modelSelection: { readonly instanceId: ProviderInstanceId };
          }) =>
            Effect.succeed(runtimeFor(input.providerSessionId, input.modelSelection.instanceId)),
          get: () => Effect.succeedNone,
          isLive: () => Effect.succeed(true),
          detach: (input: { readonly providerSessionId: ProviderSessionId }) =>
            Effect.suspend(() => {
              detachCalls.push(input.providerSessionId);
              if (failFirstDetach && input.providerSessionId === sessA) {
                failFirstDetach = false;
                return Effect.fail("transient detach failure" as never);
              }
              return Effect.void;
            }),
        } as unknown as ProviderSessionManager.ProviderSessionManagerV2Shape;

        const testLayer = FailoverService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              layerProviderInstances([
                makeProviderInstanceFixture({ instanceId: accountA, driver: CLAUDE_DRIVER }),
                makeProviderInstanceFixture({ instanceId: accountB, driver: CLAUDE_DRIVER }),
              ]),
              Layer.succeed(AgentScope, {
                kill: () => Effect.void,
              } as unknown as (typeof AgentScope)["Service"]),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
            thread_id: threadId,
            project_id: "project:fenced-undrained-retry",
            title: "Undrained retry",
            default_provider: CLAUDE_DRIVER,
            provider_instance_id: accountA,
            runtime_mode: "full-access",
            interaction_mode: "default",
            created_at: DateTime.formatIso(BASE_TIME),
            updated_at: DateTime.formatIso(BASE_TIME),
            payload_json: "{}",
          })}`;
          const failover = yield* FailoverService.AccountFailoverService;
          const wrapped = yield* FencedSessions.wrap(inner);
          yield* wrapped.open({
            threadId,
            providerSessionId: sessA,
            modelSelection: { instanceId: accountA, model: "claude-test" },
          } as never);
          void (yield* failover.beginSwitch({
            threadId,
            target: accountB,
            limitedRunId: RunId.make("run:undrained-1"),
          }));
          yield* wrapped.open({
            threadId,
            providerSessionId: sessB,
            modelSelection: { instanceId: accountB, model: "claude-test" },
          } as never);
          yield* wrapped.open({
            threadId,
            providerSessionId: sessB,
            modelSelection: { instanceId: accountB, model: "claude-test" },
          } as never);
          assert.deepStrictEqual(detachCalls, [sessA, sessA]);
        }).pipe(Effect.scoped, Effect.provide(testLayer));
      }),
  );

  it.effect(
    "keeps a newly undrained session from a concurrent drain when open finishes closing an older one",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:fenced-undrained-race");
        const accountA = ProviderInstanceId.make(ACCT_CLAUDE_A);
        const accountB = ProviderInstanceId.make(ACCT_CLAUDE_B);
        const sessA = ProviderSessionId.make("sess:undrained-race-a");
        const sessB = ProviderSessionId.make("sess:undrained-race-b");
        const sessC = ProviderSessionId.make("sess:undrained-race-c");
        const sessD = ProviderSessionId.make("sess:undrained-race-d");
        const detachAEntered = yield* Deferred.make<void>();
        const releaseDetachA = yield* Deferred.make<void>();
        const detachCalls: Array<ProviderSessionId> = [];
        let aDetaches = 0;
        let failCOnce = true;
        const runtimeFor = (id: ProviderSessionId, instanceId: ProviderInstanceId) =>
          ({
            providerSessionId: id,
            driver: CLAUDE_DRIVER,
            instanceId,
            providerSession: {} as never,
            ensureThread: () => Effect.die("unused"),
            resumeThread: () => Effect.die("unused"),
            startTurn: () => Effect.die("unused"),
          }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
        const inner = {
          open: (input: {
            readonly providerSessionId: ProviderSessionId;
            readonly modelSelection: { readonly instanceId: ProviderInstanceId };
          }) =>
            Effect.succeed(runtimeFor(input.providerSessionId, input.modelSelection.instanceId)),
          get: () => Effect.succeedNone,
          isLive: () => Effect.succeed(true),
          detach: (input: { readonly providerSessionId: ProviderSessionId }) =>
            Effect.gen(function* () {
              detachCalls.push(input.providerSessionId);
              if (input.providerSessionId === sessA) {
                aDetaches += 1;
                if (aDetaches <= 2) {
                  return yield* Effect.fail("transient detach failure" as never);
                }
                yield* Deferred.succeed(detachAEntered, undefined);
                yield* Deferred.await(releaseDetachA);
                return;
              }
              if (input.providerSessionId === sessC && failCOnce) {
                failCOnce = false;
                return yield* Effect.fail("transient detach failure" as never);
              }
            }),
        } as unknown as ProviderSessionManager.ProviderSessionManagerV2Shape;

        const testLayer = FailoverService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              layerProviderInstances([
                makeProviderInstanceFixture({ instanceId: accountA, driver: CLAUDE_DRIVER }),
                makeProviderInstanceFixture({ instanceId: accountB, driver: CLAUDE_DRIVER }),
              ]),
              Layer.succeed(AgentScope, {
                kill: () => Effect.void,
              } as unknown as (typeof AgentScope)["Service"]),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
            thread_id: threadId,
            project_id: "project:fenced-undrained-race",
            title: "Undrained concurrent drain race",
            default_provider: CLAUDE_DRIVER,
            provider_instance_id: accountA,
            runtime_mode: "full-access",
            interaction_mode: "default",
            created_at: DateTime.formatIso(BASE_TIME),
            updated_at: DateTime.formatIso(BASE_TIME),
            payload_json: "{}",
          })}`;
          const failover = yield* FailoverService.AccountFailoverService;
          const wrapped = yield* FencedSessions.wrap(inner);

          yield* wrapped.open({
            threadId,
            providerSessionId: sessA,
            modelSelection: { instanceId: accountA, model: "claude-test" },
          } as never);
          void (yield* failover.beginSwitch({
            threadId,
            target: accountB,
            limitedRunId: RunId.make("run:undrained-race-1"),
          }));

          yield* wrapped.open({
            threadId,
            providerSessionId: sessC,
            modelSelection: { instanceId: accountB, model: "claude-test" },
          } as never);

          const openB = yield* Effect.forkScoped(
            wrapped
              .open({
                threadId,
                providerSessionId: sessB,
                modelSelection: { instanceId: accountB, model: "claude-test" },
              } as never)
              .pipe(Effect.ignore),
          );
          yield* Deferred.await(detachAEntered);

          void (yield* failover.beginSwitch({
            threadId,
            target: accountA,
            limitedRunId: RunId.make("run:undrained-race-2"),
          }));

          yield* Deferred.succeed(releaseDetachA, undefined);
          yield* Fiber.join(openB);

          yield* wrapped.open({
            threadId,
            providerSessionId: sessD,
            modelSelection: { instanceId: accountA, model: "claude-test" },
          } as never);
          assert.strictEqual(detachCalls.filter((id) => id === sessC).length, 2);
        }).pipe(Effect.scoped, Effect.provide(testLayer));
      }),
  );
});
