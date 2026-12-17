import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AccountEpoch,
  AccountHandleId,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSessionId,
  CommandId,
  EnvironmentId,
  type FailoverStatusInput,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type ServerProvider,
  type SwitchHumanAccountInput,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { Headers } from "effect/http";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import {
  makeMessage,
  makeRun,
  messageUpdatedEvent,
  runEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as ServerConfig from "../../config.ts";
import * as RpcInstrumentation from "../../observability/RpcInstrumentation.ts";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "../../orchestration-v2/UsageLimitRecoveryWorker.ts";
import { descriptorOf } from "../../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as TaskScheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Phase2Layers from "../Phase2Layers.ts";
import * as Phase2WsHandlers from "../Phase2WsHandlers.ts";
import * as FailoverService from "./service.ts";
import * as FailoverTestHooks from "./testHooks.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const ACCT_CLAUDE_A = AccountHandleId.make("acct-claude-a");
const ACCT_CLAUDE_B = AccountHandleId.make("acct-claude-b");
const ACCT_CLAUDE_C = AccountHandleId.make("acct-claude-c");
const ACCT_CODEX_A = AccountHandleId.make("acct-codex-a");

const INSTANCE_CLAUDE_A = ProviderInstanceId.make(ACCT_CLAUDE_A);
const INSTANCE_CLAUDE_B = ProviderInstanceId.make(ACCT_CLAUDE_B);
const INSTANCE_CLAUDE_C = ProviderInstanceId.make(ACCT_CLAUDE_C);
const INSTANCE_CODEX_A = ProviderInstanceId.make(ACCT_CODEX_A);

const BASE_TIME = DateTime.makeUnsafe("2026-12-16T12:00:00.000Z");

const phase2TagSet = new Set<string>(Phase2WsHandlers.PHASE2_WS_RPC_TAGS);
const instrumentedGroup = WsRpcGroup.middleware(RpcInstrumentation.RpcInstrumentation);
type InstrumentedRpc = RpcGroup.Rpcs<typeof instrumentedGroup>;
type Phase2WsRpcTag = (typeof Phase2WsHandlers.PHASE2_WS_RPC_TAGS)[number];
const phase2RpcGroup = RpcGroup.make(
  ...Array.from(instrumentedGroup.requests.values()).filter(
    (rpc): rpc is Extract<InstrumentedRpc, { readonly _tag: Phase2WsRpcTag }> =>
      phase2TagSet.has(rpc._tag),
  ),
);

interface RawRpcExit {
  readonly _tag: "Success" | "Failure";
  readonly value?: unknown;
  readonly cause?: {
    readonly reasons?: ReadonlyArray<{
      readonly _tag?: string;
      readonly error?: { readonly _tag?: string; readonly message?: string };
    }>;
  };
}

const makeAdapter = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  model: string,
  cwd: string,
  turns: Array<McpToolkitSupport.ScriptedStartedTurn>,
): ProviderAdapter.ProviderAdapter["Service"] => {
  const base = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver,
    model,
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
                  driver,
                  nativeId: `native:${instanceId}:${threadId}`,
                  strength: "strong" as const,
                },
              })),
            ),
        })),
      ),
  };
};

const makeStaticSnapshot = (snapshot: ServerProvider): ManagedServerProvider => ({
  resolveMaintenance: () =>
    Effect.succeed({ provider: snapshot.driver, packageName: null, update: null }),
  getSnapshot: Effect.succeed(snapshot),
  refresh: Effect.succeed(snapshot),
  streamChanges: Stream.empty,
  applyUsageLimits: () => Effect.void,
});

const makeProviderInstanceFixture = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly adapter: ProviderAdapter.ProviderAdapter["Service"];
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly models?: ReadonlyArray<string>;
}): ProviderInstance => {
  const enabled = input.enabled ?? true;
  const installed = input.installed ?? true;
  const snapshot: ServerProvider = {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled,
    installed,
    status: enabled && installed ? "ready" : "disabled",
    auth: { status: "authenticated" },
    version: null,
    checkedAt: "2026-12-16T12:00:00.000Z",
    models: (input.models ?? []).map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
  return {
    instanceId: input.instanceId,
    driverKind: input.driver,
    continuationIdentity: { driverKind: input.driver, continuationKey: input.instanceId },
    displayName: undefined,
    enabled,
    snapshot: makeStaticSnapshot(snapshot),
    orchestrationAdapter: input.adapter,
    textGeneration: TextGenerationOperations.fromRunner("Test", () => Effect.die("unused")),
  };
};

const layerProviderInstances = (instances: ReadonlyArray<ProviderInstance>) =>
  Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        ...empty,
        listInstances: Effect.succeed(instances),
        getInstance: (id) =>
          Effect.succeed(instances.find((instance) => instance.instanceId === id)),
      }),
    ),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));

const callPhase2Ws = Effect.fnUntraced(function* (
  tag:
    | typeof WS_METHODS.phase2FailoverGetStatus
    | typeof WS_METHODS.phase2FailoverSwitchHumanAccount,
  payload: FailoverStatusInput | SwitchHumanAccountInput,
  sessionId = AuthSessionId.make("ws-live-release-session"),
) {
  const responses = yield* Queue.unbounded<unknown>();
  const server = yield* RpcServer.makeNoSerialization(phase2RpcGroup, {
    disableTracing: true,
    disableFatalDefects: true,
    onFromServer: (response) => Queue.offer(responses, response),
  }).pipe(
    Effect.provide(
      Phase2WsHandlers.layer({ sessionId }).pipe(
        Layer.merge(
          RpcAuthorization.layer([
            AuthOrchestrationReadScope,
            AuthProvidersManageScope,
            AuthOrchestrationOperateScope,
          ]),
        ),
        Layer.merge(
          RpcInstrumentation.makeRpcInstrumentationLayer({
            userAgent: undefined,
            surface: undefined,
          }),
        ),
      ),
    ),
  );
  yield* server.write(0, {
    _tag: "Request",
    id: RpcMessage.RequestId(`req-${tag}-${sessionId}`),
    tag,
    payload,
    headers: Headers.empty,
  });
  const response = (yield* Queue.take(responses)) as {
    readonly _tag: string;
    readonly exit?: RawRpcExit;
  };
  assert.strictEqual(response._tag, "Exit", "expected Exit response from Phase 2 WS RPC");
  return response.exit!;
});

const firstFailureTag = (exit: RawRpcExit): string | undefined =>
  exit.cause?.reasons?.find((reason) => reason._tag === "Fail")?.error?._tag;

const makeLiveHarness = (options: {
  readonly prefix: string;
  readonly cwd: string;
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly hooks?: FailoverTestHooks.AccountFailoverTestHooks["Service"];
  readonly providerInstances?: ReadonlyArray<ProviderInstance>;
}) => {
  const sharedDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const preBuiltPreOrchestration = Phase2Layers.layerPreOrchestration.pipe(
    Layer.provideMerge(sharedDb),
    Layer.provide(
      Layer.succeed(
        FailoverTestHooks.AccountFailoverTestHooks,
        FailoverTestHooks.AccountFailoverTestHooks.of(options.hooks ?? {}),
      ),
    ),
  );
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: options.prefix,
    name: options.prefix,
    baseDir: options.cwd,
    databaseLayer: sharedDb,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(options.adapters),
    settings: options.settings,
    environmentDescriptor: descriptorOf(
      EnvironmentId.make(`env:${options.prefix}`),
      options.prefix,
    ),
  }).pipe(Layer.provideMerge(preBuiltPreOrchestration));

  const withControl = Phase2Layers.layerControl.pipe(Layer.provideMerge(base));
  return options.providerInstances === undefined
    ? withControl
    : Layer.merge(withControl, layerProviderInstances(options.providerInstances));
};

describe("Phase 2 Live WS Account Release & Pin Hardening", () => {
  it.effect(
    "fails closed when live OrchestratorV2 is absent or CAS fields are missing, and never mutates on getStatus reads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

        // Part 1: Without OrchestratorV2 in layer/call context, live WS switch fails closed.
        const minimalLayer = Phase2Layers.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-live-release-min-" }),
              NodeCrypto.layerDigest,
              Layer.succeed(
                FailoverTestHooks.AccountFailoverTestHooks,
                FailoverTestHooks.AccountFailoverTestHooks.of({
                  accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
                }),
              ),
            ).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );

        yield* Effect.gen(function* () {
          const failover = yield* FailoverService.AccountFailoverService;
          const sql = yield* SqlClient.SqlClient;
          const threadId = ThreadId.make("thread-ws-no-orchestrator");

          yield* failover.switchHumanAccount({
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: null,
          });

          const missingDepsExit = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: null,
            expectedEpoch: AccountEpoch.make(1),
            expectedHandleId: ACCT_CLAUDE_A,
          } satisfies SwitchHumanAccountInput);
          assert.strictEqual(missingDepsExit._tag, "Failure");
          assert.strictEqual(firstFailureTag(missingDepsExit), "StaleAccountFencedError");

          const rows = yield* sql<{
            readonly active_handle_id: string | null;
            readonly account_epoch: number;
          }>`
            SELECT active_handle_id, account_epoch
            FROM phase2_account_epochs
            WHERE thread_id = ${threadId}
          `;
          assert.deepStrictEqual(rows, [{ active_handle_id: ACCT_CLAUDE_A, account_epoch: 1 }]);
        }).pipe(Effect.scoped, Effect.provide(minimalLayer));

        // Part 2: With full live harness, missing expectedEpoch/expectedHandleId reject and getStatus stays read-only.
        const cwd = yield* checkpointWorkspace("live-release-cas-required");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const testLayer = makeLiveHarness({
          prefix: "t3-live-release-cas-",
          cwd,
          adapters: [
            makeAdapter(INSTANCE_CLAUDE_A, CLAUDE_DRIVER, "claude-test", cwd, turnsA),
            makeAdapter(INSTANCE_CLAUDE_B, CLAUDE_DRIVER, "claude-test", cwd, turnsB),
          ],
          settings: {
            providerInstances: {
              [INSTANCE_CLAUDE_A]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CLAUDE_B]: { driver: CLAUDE_DRIVER, enabled: true },
            },
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project:cas-required");
          const threadId = ThreadId.make("thread-ws-cas-required");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-cas-required"),
            threadId,
            projectId,
            title: "CAS Required",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-test" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          // Read status on an unbound thread must stay strictly read-only (default opt-out preserved).
          const statusExit = yield* callPhase2Ws(WS_METHODS.phase2FailoverGetStatus, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
          });
          assert.strictEqual(statusExit._tag, "Success");
          assert.deepInclude(statusExit.value, { canSwitchAccount: true });
          assert.deepStrictEqual(
            statusExit.value && {
              activeHandleId: (statusExit.value as { activeHandleId: unknown }).activeHandleId,
              accountEpoch: (statusExit.value as { accountEpoch: unknown }).accountEpoch,
              humanFloorEpoch: (statusExit.value as { humanFloorEpoch: unknown }).humanFloorEpoch,
              activeRunId: (statusExit.value as { activeRunId: unknown }).activeRunId,
            },
            {
              activeHandleId: null,
              accountEpoch: AccountEpoch.make(0),
              humanFloorEpoch: AccountEpoch.make(0),
              activeRunId: null,
            },
          );
          const rowsAfterRead = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM phase2_account_epochs WHERE thread_id = ${threadId}
          `;
          assert.strictEqual(rowsAfterRead.length, 0);

          // Missing expectedEpoch / expectedHandleId must fail closed.
          const missingBoth = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: null,
          });
          assert.strictEqual(missingBoth._tag, "Failure");
          assert.strictEqual(firstFailureTag(missingBoth), "StaleAccountFencedError");

          const missingHandle = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: null,
            expectedEpoch: AccountEpoch.make(0),
          });
          assert.strictEqual(missingHandle._tag, "Failure");
          assert.strictEqual(firstFailureTag(missingHandle), "StaleAccountFencedError");

          const missingEpoch = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: null,
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(missingEpoch._tag, "Failure");
          assert.strictEqual(firstFailureTag(missingEpoch), "StaleAccountFencedError");

          const failover = yield* FailoverService.AccountFailoverService;
          yield* failover.recordCooldown({
            handleId: ACCT_CLAUDE_A,
            providerDriver: CLAUDE_DRIVER,
            resetsAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 5 })),
          });
          const cooling = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: null,
            expectedEpoch: AccountEpoch.make(0),
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(firstFailureTag(cooling), "StaleAccountFencedError");

          const rowsAfterRejects = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM phase2_account_epochs WHERE thread_id = ${threadId}
          `;
          assert.strictEqual(rowsAfterRejects.length, 0);
        }).pipe(Effect.scoped, Effect.provide(testLayer));
      }),
  );

  it.effect(
    "suppresses cross-driver status metadata including epoch, humanFloorEpoch, updatedAt, activeRunId, and cooldowns",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("live-release-cross-driver-status");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsCodex: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const testLayer = makeLiveHarness({
          prefix: "t3-live-cross-driver-status-",
          cwd,
          adapters: [
            makeAdapter(INSTANCE_CLAUDE_A, CLAUDE_DRIVER, "claude-test", cwd, turnsA),
            makeAdapter(INSTANCE_CODEX_A, CODEX_DRIVER, "codex-test", cwd, turnsCodex),
          ],
          settings: {
            providerInstances: {
              [INSTANCE_CLAUDE_A]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CODEX_A]: { driver: CODEX_DRIVER, enabled: true },
            },
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const failover = yield* FailoverService.AccountFailoverService;
          const threadId = ThreadId.make("thread-cross-driver-status");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-cross-driver-status"),
            threadId,
            projectId: ProjectId.make("project:cross-driver-status"),
            title: "Cross Driver Status",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-test" },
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
          yield* failover.recordCooldown({
            handleId: ACCT_CLAUDE_B,
            providerDriver: CLAUDE_DRIVER,
            resetsAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 20 })),
          });

          const turnRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.threadId === threadId &&
                event.type === "provider-turn.updated" &&
                (event.payload as { readonly status?: string }).status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-cross-driver-turn"),
            threadId,
            messageId: MessageId.make("msg-cross-driver-turn"),
            text: "Run on Claude",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnRunning);

          yield* TestClock.adjust("5 minutes");
          const expectedNowIso = DateTime.formatIso(yield* DateTime.now);

          const claudeStatusExit = yield* callPhase2Ws(WS_METHODS.phase2FailoverGetStatus, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
          });
          assert.strictEqual(claudeStatusExit._tag, "Success");
          const claudeStatus = claudeStatusExit.value as {
            readonly accountEpoch: number;
            readonly humanFloorEpoch: number;
            readonly activeHandleId: string | null;
            readonly activeRunId: string | null;
            readonly updatedAt: string;
            readonly cooldowns: ReadonlyArray<{ readonly handleId: string }>;
          };
          assert.strictEqual(claudeStatus.accountEpoch, 1);
          assert.strictEqual(claudeStatus.humanFloorEpoch, 1);
          assert.strictEqual(claudeStatus.activeHandleId, ACCT_CLAUDE_A);
          assert.isNotNull(claudeStatus.activeRunId);
          assert.notStrictEqual(claudeStatus.updatedAt, expectedNowIso);

          const codexStatusExit = yield* callPhase2Ws(WS_METHODS.phase2FailoverGetStatus, {
            threadId,
            providerDriver: CODEX_DRIVER,
          });
          assert.strictEqual(codexStatusExit._tag, "Success");
          const codexStatus = codexStatusExit.value as {
            readonly accountEpoch: number;
            readonly humanFloorEpoch: number;
            readonly activeHandleId: string | null;
            readonly activeRunId: string | null;
            readonly state: string;
            readonly updatedAt: string;
            readonly cooldowns: ReadonlyArray<unknown>;
          };
          assert.strictEqual(codexStatus.activeHandleId, null);
          assert.strictEqual(codexStatus.accountEpoch, 0);
          assert.strictEqual(codexStatus.humanFloorEpoch, 0);
          assert.strictEqual(codexStatus.activeRunId, null);
          assert.strictEqual(codexStatus.state, "BOUND");
          assert.deepStrictEqual(codexStatus.cooldowns, []);
          assert.strictEqual(codexStatus.updatedAt, expectedNowIso);
        }).pipe(Effect.scoped, Effect.provide(testLayer));
      }),
  );

  it.effect(
    "allows explicit human pin on an unbound thread at epoch 0 only for its current selected handle, then accepts Release into live model, next fence, non-pinned status, duplicate rejection, and automatic same-provider recovery",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("live-release-full-lifecycle");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const sweeps = new Map<string, Effect.Effect<void>>();

        const baseHarness = makeLiveHarness({
          prefix: "t3-live-release-lifecycle-",
          cwd,
          adapters: [
            makeAdapter(INSTANCE_CLAUDE_A, CLAUDE_DRIVER, "claude-opus-test", cwd, turnsA),
            makeAdapter(INSTANCE_CLAUDE_B, CLAUDE_DRIVER, "claude-opus-test", cwd, turnsB),
          ],
          settings: {
            autoResumeLimitedThreads: true,
            snoozeLimitedThreads: true,
            providerInstances: {
              [INSTANCE_CLAUDE_A]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CLAUDE_B]: { driver: CLAUDE_DRIVER, enabled: true },
            },
          },
          hooks: {
            accountPool: new Map([[CLAUDE_DRIVER, [ACCT_CLAUDE_A, ACCT_CLAUDE_B]]]),
          },
        });
        const testLayer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.succeed(TaskScheduler.Scheduler, {
              register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                }),
            }),
          ),
          Layer.provideMerge(baseHarness),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const fenceGuard = yield* FailoverService.AdapterFenceGuard;
          const sink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project:live-release-lifecycle");
          const threadId = ThreadId.make("thread-live-release-lifecycle");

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

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-lifecycle"),
            threadId,
            projectId,
            title: "Release Lifecycle",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-opus-test" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          // Unbound thread cannot be implicitly switched to a different account at epoch 0.
          const switchOnUnbound = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: null,
            expectedEpoch: AccountEpoch.make(0),
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(switchOnUnbound._tag, "Failure");
          assert.strictEqual(firstFailureTag(switchOnUnbound), "StaleAccountFencedError");

          // Explicit human pin on the unbound thread's actual selected handle succeeds at epoch 0 -> 1.
          const pinnedExit = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: RunId.make("forged-caller-run-id"),
            expectedEpoch: AccountEpoch.make(0),
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(
            pinnedExit._tag,
            "Success",
            "expected explicit pin at epoch 0 to succeed",
          );
          assert.deepStrictEqual(pinnedExit.value, {
            threadId,
            activeHandleId: ACCT_CLAUDE_A,
            accountEpoch: AccountEpoch.make(1),
            humanFloorEpoch: AccountEpoch.make(1),
          });

          // Release from pinned A -> B commits live modelSelection.instanceId AND epoch 2 with humanFloorEpoch 1.
          const releasedExit = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: RunId.make("forged-release-run-id"),
            expectedEpoch: AccountEpoch.make(1),
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(releasedExit._tag, "Success", "expected live Release to succeed");
          assert.deepStrictEqual(releasedExit.value, {
            threadId,
            activeHandleId: ACCT_CLAUDE_B,
            accountEpoch: AccountEpoch.make(2),
            humanFloorEpoch: AccountEpoch.make(1),
          });

          // Live thread projection reflects Account B and preserves the authoritative model.
          const projAfterRelease = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(projAfterRelease.thread.providerInstanceId, INSTANCE_CLAUDE_B);
          assert.strictEqual(projAfterRelease.thread.modelSelection.instanceId, INSTANCE_CLAUDE_B);
          assert.strictEqual(projAfterRelease.thread.modelSelection.model, "claude-opus-test");

          // Persisted row ignores caller activeRunId and leaves human_floor_epoch < account_epoch.
          const epochRows = yield* sql<{
            readonly active_handle_id: string | null;
            readonly account_epoch: number;
            readonly human_floor_epoch: number;
            readonly active_run_id: string | null;
          }>`
            SELECT active_handle_id, account_epoch, human_floor_epoch, active_run_id
            FROM phase2_account_epochs
            WHERE thread_id = ${threadId}
          `;
          assert.deepStrictEqual(epochRows, [
            {
              active_handle_id: ACCT_CLAUDE_B,
              account_epoch: 2,
              human_floor_epoch: 1,
              active_run_id: null,
            },
          ]);

          // Status is ROTATED (not "pinned by you") with live activeRunId = null.
          const statusAfterRelease = yield* callPhase2Ws(WS_METHODS.phase2FailoverGetStatus, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
          });
          assert.strictEqual(statusAfterRelease._tag, "Success");
          const parsedStatus = statusAfterRelease.value as {
            readonly state: string;
            readonly activeHandleId: string | null;
            readonly accountEpoch: number;
            readonly humanFloorEpoch: number;
            readonly activeRunId: string | null;
          };
          assert.strictEqual(parsedStatus.state, "ROTATED");
          assert.strictEqual(parsedStatus.activeHandleId, ACCT_CLAUDE_B);
          assert.strictEqual(parsedStatus.accountEpoch, 2);
          assert.strictEqual(parsedStatus.humanFloorEpoch, 1);
          assert.strictEqual(parsedStatus.activeRunId, null);
          assert.deepInclude(statusAfterRelease.value, { rotatedFromRunId: null });

          // Duplicate/stale Release at epoch 1 is rejected.
          const duplicateExit = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: null,
            expectedEpoch: AccountEpoch.make(1),
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(duplicateExit._tag, "Failure");
          assert.strictEqual(firstFailureTag(duplicateExit), "StaleAccountFencedError");

          // Re-releasing an already released (non-pinned) thread at epoch 2 is rejected.
          const unpinnedReleaseExit = yield* callPhase2Ws(
            WS_METHODS.phase2FailoverSwitchHumanAccount,
            {
              threadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(2),
              expectedHandleId: ACCT_CLAUDE_B,
            },
          );
          assert.strictEqual(unpinnedReleaseExit._tag, "Failure");
          assert.strictEqual(firstFailureTag(unpinnedReleaseExit), "StaleAccountFencedError");

          // Next fence rejects stale Account A writes and lets Account B run cleanly.
          assert.strictEqual(yield* fenceGuard.activeEpoch(threadId), AccountEpoch.make(2));
          const now = yield* DateTime.now;
          const staleWriteErr = yield* sink
            .write({
              events: [
                {
                  ...messageUpdatedEvent(
                    "evt-stale-a-after-release",
                    makeMessage(threadId, MessageId.make("msg-stale-a"), now, {
                      role: "assistant",
                      text: "stale account A write",
                    }),
                    now,
                  ),
                  providerInstanceId: INSTANCE_CLAUDE_A,
                },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleWriteErr._tag, "EventSinkWriteError");
          assert.strictEqual(
            (staleWriteErr.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );

          // Start a turn on Account B, hit a usage limit, and verify automatic same-provider recovery rotates B -> A!
          const turnBRunning = yield* watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-turn-on-b"),
            threadId,
            messageId: MessageId.make("msg-turn-on-b"),
            text: "Continue on replacement account B",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnBRunning);

          const turnB = turnsB.find((entry) => entry.turn.threadId === threadId)!;
          const providerTurnB = (yield* orchestrator.getThreadProjection(
            threadId,
          )).providerTurns.find((pt) => pt.status === "running")!;
          const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 30 }));
          const failedRunB = yield* watch(
            (event) =>
              event.threadId === threadId &&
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
                  message: "Usage limit on B.",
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

          const turnARunning = yield* watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* sweeps.get("usage-limit-recovery")!;
          yield* worker.drain();
          yield* Fiber.join(turnARunning);

          const projAfterAutoRecovery = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(projAfterAutoRecovery.thread.providerInstanceId, INSTANCE_CLAUDE_A);
          assert.strictEqual(yield* fenceGuard.activeEpoch(threadId), AccountEpoch.make(3));
          const recovered = yield* callPhase2Ws(WS_METHODS.phase2FailoverGetStatus, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
          });
          assert.strictEqual(recovered._tag, "Success");
          assert.deepInclude(recovered.value, {
            state: "ROTATED",
            activeRunId: turnsA.at(-1)!.turn.runId,
            rotatedFromRunId: turnB.turn.runId,
          });
        }).pipe(Effect.scoped, Effect.provide(testLayer));
      }),
  );

  it.effect(
    "rejects Release while a turn is actually running even if caller sends activeRunId: null, without draining or fencing the running turn",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("live-release-running-reject");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        let drainCalls = 0;

        const testLayer = makeLiveHarness({
          prefix: "t3-live-release-running-",
          cwd,
          adapters: [
            makeAdapter(INSTANCE_CLAUDE_A, CLAUDE_DRIVER, "claude-test", cwd, turnsA),
            makeAdapter(INSTANCE_CLAUDE_B, CLAUDE_DRIVER, "claude-test", cwd, turnsB),
          ],
          settings: {
            providerInstances: {
              [INSTANCE_CLAUDE_A]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CLAUDE_B]: { driver: CLAUDE_DRIVER, enabled: true },
            },
          },
          hooks: {
            onEpochDrain: () =>
              Effect.sync(() => {
                drainCalls += 1;
              }),
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const fenceGuard = yield* FailoverService.AdapterFenceGuard;
          const threadId = ThreadId.make("thread-live-running-reject");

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

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-running-reject"),
            threadId,
            projectId: ProjectId.make("project:running-reject"),
            title: "Running Reject",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-test" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          const pinExit = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: null,
            expectedEpoch: AccountEpoch.make(0),
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(pinExit._tag, "Success");

          const turnARunning = yield* watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-running-a"),
            threadId,
            messageId: MessageId.make("msg-running-a"),
            text: "Active turn on A",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnARunning);

          const turnA = turnsA.find((entry) => entry.turn.threadId === threadId)!;

          // Caller lies and claims activeRunId: null while turn A is running -> must reject without draining.
          const runningRejectExit = yield* callPhase2Ws(
            WS_METHODS.phase2FailoverSwitchHumanAccount,
            {
              threadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_B,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(1),
              expectedHandleId: ACCT_CLAUDE_A,
            },
          );
          assert.strictEqual(runningRejectExit._tag, "Failure");
          assert.strictEqual(firstFailureTag(runningRejectExit), "StaleAccountFencedError");
          assert.strictEqual(drainCalls, 0);
          assert.strictEqual(yield* fenceGuard.activeEpoch(threadId), AccountEpoch.make(1));

          // Active turn A completes cleanly without being fenced or drained.
          const projBeforeComplete = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(projBeforeComplete.thread.providerInstanceId, INSTANCE_CLAUDE_A);
          const providerTurnA = projBeforeComplete.providerTurns.find(
            (pt) => pt.status === "running",
          )!;
          const now = yield* DateTime.now;
          const runACompleted = yield* watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "run.updated" &&
              (event.payload as { readonly id?: string; readonly status?: string }).id ===
                turnA.turn.runId &&
              (event.payload as { readonly status?: string }).status === "completed",
          );
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver: CLAUDE_DRIVER,
                providerTurn: { ...providerTurnA, status: "completed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver: CLAUDE_DRIVER,
                providerThreadId: providerTurnA.providerThreadId,
                providerTurnId: providerTurnA.id,
                runOrdinal: turnA.turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(turnA.events, event),
            { discard: true },
          );
          yield* Fiber.join(runACompleted);

          const finalProj = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(
            finalProj.runs.find((run) => run.id === turnA.turn.runId)?.status,
            "completed",
          );
          const held = makeRun(threadId, RunId.make("held-on-a"), now, {
            ordinal: turnA.turn.runOrdinal + 1,
            status: "queued",
            queueHeld: true,
            queuePosition: 1,
            providerInstanceId: INSTANCE_CLAUDE_A,
            modelSelection: finalProj.thread.modelSelection,
          });
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({ events: [runEvent("held-on-a-created", "run.created", held)] });
          const heldRelease = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            activeRunId: null,
            targetHandleId: ACCT_CLAUDE_B,
            expectedEpoch: AccountEpoch.make(1),
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(firstFailureTag(heldRelease), "StaleAccountFencedError");
          assert.strictEqual(drainCalls, 0);
          assert.strictEqual(yield* fenceGuard.activeEpoch(threadId), AccountEpoch.make(1));
          const heldStatus = yield* callPhase2Ws(WS_METHODS.phase2FailoverGetStatus, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
          });
          assert.strictEqual(heldStatus._tag, "Success");
          assert.deepInclude(heldStatus.value, { activeRunId: null, canSwitchAccount: false });
        }).pipe(Effect.scoped, Effect.provide(testLayer));
      }),
  );

  it.effect(
    "rejects invalid targets (same handle, cooling, cross-driver, project-disabled, stale disabled settings, incompatible model, archived/missing threads) with zero side effects",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("live-release-invalid-targets");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapterA = makeAdapter(INSTANCE_CLAUDE_A, CLAUDE_DRIVER, "claude-opus-4", cwd, turns);
        const adapterB = makeAdapter(INSTANCE_CLAUDE_B, CLAUDE_DRIVER, "claude-opus-4", cwd, turns);
        const adapterC = makeAdapter(INSTANCE_CLAUDE_C, CLAUDE_DRIVER, "claude-opus-4", cwd, turns);
        const adapterDisabled = makeAdapter(
          ProviderInstanceId.make("acct-claude-disabled"),
          CLAUDE_DRIVER,
          "claude-opus-4",
          cwd,
          turns,
        );
        const adapterWrongModel = makeAdapter(
          ProviderInstanceId.make("acct-claude-incompat"),
          CLAUDE_DRIVER,
          "claude-haiku-only",
          cwd,
          turns,
        );
        const adapterCodex = makeAdapter(INSTANCE_CODEX_A, CODEX_DRIVER, "codex-test", cwd, turns);

        const projectId = ProjectId.make("project:invalid-targets");
        const disabledInstanceId = ProviderInstanceId.make("acct-claude-disabled");
        const incompatInstanceId = ProviderInstanceId.make("acct-claude-incompat");
        let drainCalls = 0;

        const testLayer = makeLiveHarness({
          prefix: "t3-live-release-invalid-",
          cwd,
          adapters: [
            adapterA,
            adapterB,
            adapterC,
            adapterDisabled,
            adapterWrongModel,
            adapterCodex,
          ],
          providerInstances: [
            makeProviderInstanceFixture({
              instanceId: INSTANCE_CLAUDE_A,
              driver: CLAUDE_DRIVER,
              adapter: adapterA,
              models: ["claude-opus-4", "claude-sonnet-4"],
            }),
            makeProviderInstanceFixture({
              instanceId: INSTANCE_CLAUDE_B,
              driver: CLAUDE_DRIVER,
              adapter: adapterB,
              models: ["claude-opus-4"],
            }),
            makeProviderInstanceFixture({
              instanceId: INSTANCE_CLAUDE_C,
              driver: CLAUDE_DRIVER,
              adapter: adapterC,
              models: ["claude-opus-4"],
            }),
            // Stale registry still thinks disabledInstanceId is enabled, while ServerSettings disabled it.
            makeProviderInstanceFixture({
              instanceId: disabledInstanceId,
              driver: CLAUDE_DRIVER,
              adapter: adapterDisabled,
              enabled: true,
              models: ["claude-opus-4"],
            }),
            makeProviderInstanceFixture({
              instanceId: incompatInstanceId,
              driver: CLAUDE_DRIVER,
              adapter: adapterWrongModel,
              models: ["claude-haiku-only"],
            }),
            makeProviderInstanceFixture({
              instanceId: INSTANCE_CODEX_A,
              driver: CODEX_DRIVER,
              adapter: adapterCodex,
              models: ["codex-test"],
            }),
          ],
          settings: {
            providerInstances: {
              [INSTANCE_CLAUDE_A]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CLAUDE_B]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CLAUDE_C]: { driver: CLAUDE_DRIVER, enabled: true },
              [disabledInstanceId]: { driver: CLAUDE_DRIVER, enabled: false },
              [incompatInstanceId]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CODEX_A]: { driver: CODEX_DRIVER, enabled: true },
            },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [INSTANCE_CLAUDE_C]: { enabled: false },
                },
              },
            },
          },
          hooks: {
            onEpochDrain: () =>
              Effect.sync(() => {
                drainCalls += 1;
              }),
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const failover = yield* FailoverService.AccountFailoverService;
          const fenceGuard = yield* FailoverService.AdapterFenceGuard;
          const threadId = ThreadId.make("thread-invalid-targets");
          const archivedThreadId = ThreadId.make("thread-invalid-archived");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-invalid-main"),
            threadId,
            projectId,
            title: "Invalid Targets",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-opus-4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-invalid-archived"),
            threadId: archivedThreadId,
            projectId,
            title: "Archived Thread",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-opus-4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          // Pin both threads first.
          assert.strictEqual(
            (yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
              threadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(0),
              expectedHandleId: ACCT_CLAUDE_A,
            }))._tag,
            "Success",
          );
          assert.strictEqual(
            (yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
              threadId: archivedThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(0),
              expectedHandleId: ACCT_CLAUDE_A,
            }))._tag,
            "Success",
          );

          // Archive archivedThreadId and mark ACCT_CLAUDE_B cooling down.
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("archive-invalid-thread"),
            threadId: archivedThreadId,
          });
          yield* failover.recordCooldown({
            handleId: ACCT_CLAUDE_B,
            providerDriver: CLAUDE_DRIVER,
            resetsAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 20 })),
          });

          const cases: ReadonlyArray<{
            readonly name: string;
            readonly input: SwitchHumanAccountInput;
          }> = [
            {
              name: "same handle",
              input: {
                threadId,
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: ACCT_CLAUDE_A,
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(1),
                expectedHandleId: ACCT_CLAUDE_A,
              },
            },
            {
              name: "cooling target",
              input: {
                threadId,
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: ACCT_CLAUDE_B,
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(1),
                expectedHandleId: ACCT_CLAUDE_A,
              },
            },
            {
              name: "project-disabled target",
              input: {
                threadId,
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: ACCT_CLAUDE_C,
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(1),
                expectedHandleId: ACCT_CLAUDE_A,
              },
            },
            {
              name: "globally disabled in settings (stale registry)",
              input: {
                threadId,
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: AccountHandleId.make(disabledInstanceId),
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(1),
                expectedHandleId: ACCT_CLAUDE_A,
              },
            },
            {
              name: "incompatible model target",
              input: {
                threadId,
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: AccountHandleId.make(incompatInstanceId),
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(1),
                expectedHandleId: ACCT_CLAUDE_A,
              },
            },
            {
              name: "cross-driver target",
              input: {
                threadId,
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: ACCT_CODEX_A,
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(1),
                expectedHandleId: ACCT_CLAUDE_A,
              },
            },
            {
              name: "archived thread",
              input: {
                threadId: archivedThreadId,
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: ACCT_CLAUDE_B,
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(1),
                expectedHandleId: ACCT_CLAUDE_A,
              },
            },
            {
              name: "non-existent thread",
              input: {
                threadId: ThreadId.make("thread-does-not-exist"),
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: ACCT_CLAUDE_B,
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(0),
                expectedHandleId: ACCT_CLAUDE_A,
              },
            },
          ];

          for (const testCase of cases) {
            const exit = yield* callPhase2Ws(
              WS_METHODS.phase2FailoverSwitchHumanAccount,
              testCase.input,
            );
            assert.strictEqual(exit._tag, "Failure", `expected failure for ${testCase.name}`);
            assert.strictEqual(
              firstFailureTag(exit),
              "StaleAccountFencedError",
              `expected StaleAccountFencedError for ${testCase.name}`,
            );
          }

          assert.strictEqual(drainCalls, 0);
          assert.strictEqual(yield* fenceGuard.activeEpoch(threadId), AccountEpoch.make(1));
          const finalProj = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(finalProj.thread.providerInstanceId, INSTANCE_CLAUDE_A);
        }).pipe(Effect.scoped, Effect.provide(testLayer));
      }),
  );

  it.effect(
    "preserves selection/epoch consistency across overlapping interrupts, blocked drain cancellation, fail-closed rollback, and sanitized logging",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("live-release-cancellation-safeguard");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const capturedLogs: Array<string> = [];
        const captureLogger = Logger.make((entry) => {
          capturedLogs.push(Logger.formatLogFmt.log(entry));
        });

        const selectionWritten = yield* Deferred.make<void>();
        const allowSelectionReturn = yield* Deferred.make<void>();
        const drainEntered = yield* Deferred.make<void>();
        const neverReleasedDrain = yield* Deferred.make<void>();
        const drainEnteredDie = yield* Deferred.make<void>();
        const neverReleasedDrainDie = yield* Deferred.make<void>();
        const commitWritten = yield* Deferred.make<void>();
        const allowCommitReturn = yield* Deferred.make<void>();

        let drainMode: "noop" | "block" | "block-die" | "die-private" = "noop";

        const testLayer = makeLiveHarness({
          prefix: "t3-live-release-cancel-",
          cwd,
          adapters: [
            makeAdapter(INSTANCE_CLAUDE_A, CLAUDE_DRIVER, "claude-test", cwd, turnsA),
            makeAdapter(INSTANCE_CLAUDE_B, CLAUDE_DRIVER, "claude-test", cwd, turnsB),
          ],
          settings: {
            providerInstances: {
              [INSTANCE_CLAUDE_A]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CLAUDE_B]: { driver: CLAUDE_DRIVER, enabled: true },
            },
          },
          hooks: {
            onEpochDrain: () => {
              if (drainMode === "block") {
                return Deferred.succeed(drainEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(neverReleasedDrain)),
                );
              }
              if (drainMode === "block-die") {
                return Deferred.succeed(drainEnteredDie, undefined).pipe(
                  Effect.andThen(Deferred.await(neverReleasedDrainDie)),
                );
              }
              if (drainMode === "die-private") {
                return Effect.die(new Error("private-drain-secret-9f3a"));
              }
              return Effect.void;
            },
          },
        }).pipe(Layer.provideMerge(Logger.layer([captureLogger], { mergeWithExisting: false })));

        const makeControlledRuntime = (
          orchestrator: Orchestrator.OrchestratorV2["Service"],
          serverSettings: ServerSettings.ServerSettingsService["Service"],
          controls: {
            readonly afterSelectionWrite?: {
              readonly entered: Deferred.Deferred<void>;
              readonly release: Deferred.Deferred<void>;
            };
            readonly rollbackBehavior?: "normal" | "return-false" | "die-private";
          },
        ): FailoverService.LiveHumanAccountReleaseRuntime => {
          const withOrchestratorThreadLock = orchestrator.withThreadLock!;
          return {
            withThreadLock: (threadId, run) =>
              withOrchestratorThreadLock(threadId, (locked) =>
                run({
                  getThreadState: orchestrator.getThreadRecords(threadId, ["runs"]).pipe(
                    Effect.map(({ thread, runs }) => ({
                      projectId: thread.projectId,
                      modelSelection: thread.modelSelection,
                      providerInstanceId: thread.providerInstanceId,
                      isEligible:
                        thread.id === threadId &&
                        thread.deletedAt === null &&
                        thread.archivedAt === null,
                      isIdle: runs.length === 0,
                    })),
                    Effect.orElseSucceed(() => undefined),
                  ),
                  getProviderInstanceInfo: locked.getProviderInstanceInfo,
                  setModelSelection: (req) => {
                    if (req.commandName === "release-rollback") {
                      if (controls.rollbackBehavior === "return-false") {
                        return Effect.succeed(false);
                      }
                      if (controls.rollbackBehavior === "die-private") {
                        return Effect.die(new Error("private-rollback-secret-7c2b"));
                      }
                    }
                    return locked.setModelSelection(req).pipe(
                      Effect.as(true),
                      Effect.tap(() => {
                        const gate =
                          req.commandName === "release" ? controls.afterSelectionWrite : undefined;
                        return gate === undefined
                          ? Effect.void
                          : Deferred.succeed(gate.entered, undefined).pipe(
                              Effect.andThen(Deferred.await(gate.release)),
                            );
                      }),
                      Effect.catchCause((cause) =>
                        Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(false),
                      ),
                    );
                  },
                }),
              ),
            getServerSettings: serverSettings.getSettings.pipe(
              Effect.orElseSucceed(() => undefined),
            ),
          };
        };

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const serverSettings = yield* ServerSettings.ServerSettingsService;
          const failover = yield* FailoverService.AccountFailoverService;
          const fenceGuard = yield* FailoverService.AdapterFenceGuard;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project:cancel-safeguard");

          const createPinnedThread = Effect.fnUntraced(function* (
            threadId: ThreadId,
            suffix: string,
          ) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create-${suffix}`),
              threadId,
              projectId,
              title: `Cancel Safeguard ${suffix}`,
              modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-test" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
              createdBy: "user",
              creationSource: "web",
            });
            const pinExit = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
              threadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(0),
              expectedHandleId: ACCT_CLAUDE_A,
            });
            assert.strictEqual(pinExit._tag, "Success");
          });

          const readEpochRow = Effect.fnUntraced(function* (threadId: ThreadId) {
            const rows = yield* sql<{
              readonly active_handle_id: string | null;
              readonly account_epoch: number;
              readonly human_floor_epoch: number;
            }>`
              SELECT active_handle_id, account_epoch, human_floor_epoch
              FROM phase2_account_epochs
              WHERE thread_id = ${threadId}
            `;
            return rows[0];
          });

          // 1. Interrupt overlapping durable selection write must not split modelSelection and epoch.
          const selectionThreadId = ThreadId.make("thread-cancel-selection");
          yield* createPinnedThread(selectionThreadId, "cancel-selection");
          drainMode = "noop";
          const selectionReleaseFiber = yield* failover
            .releaseHumanAccount(
              {
                threadId: selectionThreadId,
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: ACCT_CLAUDE_B,
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(1),
                expectedHandleId: ACCT_CLAUDE_A,
              },
              makeControlledRuntime(orchestrator, serverSettings, {
                afterSelectionWrite: {
                  entered: selectionWritten,
                  release: allowSelectionReturn,
                },
              }),
            )
            .pipe(Effect.forkChild);

          yield* Deferred.await(selectionWritten);
          const cancelSelection = yield* Fiber.interrupt(selectionReleaseFiber).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.succeed(allowSelectionReturn, undefined);
          yield* Fiber.join(cancelSelection);
          const selectionExit = yield* Fiber.await(selectionReleaseFiber);
          assert.isTrue(
            Exit.isFailure(selectionExit) && Cause.hasInterruptsOnly(selectionExit.cause),
          );

          const projAfterSelectionCancel =
            yield* orchestrator.getThreadProjection(selectionThreadId);
          assert.strictEqual(projAfterSelectionCancel.thread.providerInstanceId, INSTANCE_CLAUDE_A);
          assert.strictEqual(
            projAfterSelectionCancel.thread.modelSelection.instanceId,
            INSTANCE_CLAUDE_A,
          );
          assert.deepStrictEqual(yield* readEpochRow(selectionThreadId), {
            active_handle_id: ACCT_CLAUDE_A,
            account_epoch: 1,
            human_floor_epoch: 1,
          });

          // 2. Interrupt during blocked drain cancels immediately, rolls back under lock, and allows retry.
          drainMode = "block";
          const blockedDrainFiber = yield* failover
            .releaseHumanAccount(
              {
                threadId: selectionThreadId,
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: ACCT_CLAUDE_B,
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(1),
                expectedHandleId: ACCT_CLAUDE_A,
              },
              makeControlledRuntime(orchestrator, serverSettings, {}),
            )
            .pipe(Effect.forkChild);

          yield* Deferred.await(drainEntered);
          yield* Fiber.interrupt(blockedDrainFiber);
          const blockedDrainExit = yield* Fiber.await(blockedDrainFiber);
          assert.isTrue(
            Exit.isFailure(blockedDrainExit) && Cause.hasInterruptsOnly(blockedDrainExit.cause),
          );
          const projAfterDrainCancel = yield* orchestrator.getThreadProjection(selectionThreadId);
          assert.strictEqual(projAfterDrainCancel.thread.providerInstanceId, INSTANCE_CLAUDE_A);
          assert.deepStrictEqual(yield* readEpochRow(selectionThreadId), {
            active_handle_id: ACCT_CLAUDE_A,
            account_epoch: 1,
            human_floor_epoch: 1,
          });

          drainMode = "noop";
          const retryResult = yield* failover.releaseHumanAccount(
            {
              threadId: selectionThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_B,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(1),
              expectedHandleId: ACCT_CLAUDE_A,
            },
            makeControlledRuntime(orchestrator, serverSettings, {}),
          );
          assert.strictEqual(retryResult.activeHandleId, ACCT_CLAUDE_B);
          assert.strictEqual(retryResult.accountEpoch, AccountEpoch.make(2));

          // 3. Interrupt overlapping final SQL commit must not clobber the committed epoch.
          const commitThreadId = ThreadId.make("thread-cancel-commit");
          yield* createPinnedThread(commitThreadId, "cancel-commit");
          let gateAfterFinalCommit = false;
          const gatedSql: SqlClient.SqlClient = new Proxy(sql, {
            get(target, prop) {
              if (prop === "withTransaction") {
                return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  target.withTransaction(effect).pipe(
                    Effect.tap(() => {
                      if (!gateAfterFinalCommit) return Effect.void;
                      gateAfterFinalCommit = false;
                      return Deferred.succeed(commitWritten, undefined).pipe(
                        Effect.andThen(Deferred.await(allowCommitReturn)),
                      );
                    }),
                  );
              }
              return Reflect.get(target, prop, target);
            },
          });
          const gatedLayer = Layer.fresh(FailoverService.layer).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(SqlClient.SqlClient, gatedSql),
                Layer.succeed(
                  FailoverTestHooks.AccountFailoverTestHooks,
                  FailoverTestHooks.AccountFailoverTestHooks.of({
                    onEpochDrain: () =>
                      Effect.sync(() => {
                        gateAfterFinalCommit = true;
                      }),
                  }),
                ),
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const gatedFailover = yield* FailoverService.AccountFailoverService;
            const commitReleaseFiber = yield* gatedFailover
              .releaseHumanAccount(
                {
                  threadId: commitThreadId,
                  providerDriver: CLAUDE_DRIVER,
                  targetHandleId: ACCT_CLAUDE_B,
                  activeRunId: null,
                  expectedEpoch: AccountEpoch.make(1),
                  expectedHandleId: ACCT_CLAUDE_A,
                },
                makeControlledRuntime(orchestrator, serverSettings, {}),
              )
              .pipe(Effect.forkChild);

            yield* Deferred.await(commitWritten);
            const cancelCommit = yield* Fiber.interrupt(commitReleaseFiber).pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Deferred.succeed(allowCommitReturn, undefined);
            yield* Fiber.join(cancelCommit);
          }).pipe(Effect.provide(gatedLayer));

          const projAfterCommitCancel = yield* orchestrator.getThreadProjection(commitThreadId);
          assert.strictEqual(projAfterCommitCancel.thread.providerInstanceId, INSTANCE_CLAUDE_B);
          assert.strictEqual(
            projAfterCommitCancel.thread.modelSelection.instanceId,
            INSTANCE_CLAUDE_B,
          );
          assert.deepStrictEqual(yield* readEpochRow(commitThreadId), {
            active_handle_id: ACCT_CLAUDE_B,
            account_epoch: 2,
            human_floor_epoch: 1,
          });
          assert.strictEqual(yield* fenceGuard.activeEpoch(commitThreadId), AccountEpoch.make(2));

          // 4. Failed/rejected rollback model write must fail closed (never set a mismatched epoch) and sanitize logs.
          const rollbackFalseThreadId = ThreadId.make("thread-cancel-rollback-false");
          yield* createPinnedThread(rollbackFalseThreadId, "rollback-false");
          drainMode = "die-private";
          const rollbackFalseExit = yield* failover
            .releaseHumanAccount(
              {
                threadId: rollbackFalseThreadId,
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: ACCT_CLAUDE_B,
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(1),
                expectedHandleId: ACCT_CLAUDE_A,
              },
              makeControlledRuntime(orchestrator, serverSettings, {
                rollbackBehavior: "return-false",
              }),
            )
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(rollbackFalseExit));
          if (Exit.isFailure(rollbackFalseExit)) {
            assert.strictEqual(
              (Cause.squash(rollbackFalseExit.cause) as { readonly _tag?: string })?._tag,
              "StaleAccountFencedError",
            );
          }
          const projAfterRollbackFalse =
            yield* orchestrator.getThreadProjection(rollbackFalseThreadId);
          assert.strictEqual(
            projAfterRollbackFalse.thread.modelSelection.instanceId,
            INSTANCE_CLAUDE_B,
          );
          assert.deepStrictEqual(yield* readEpochRow(rollbackFalseThreadId), {
            active_handle_id: null,
            account_epoch: 1,
            human_floor_epoch: 1,
          });
          const fenceA = yield* fenceGuard
            .verifyLiveBoundary({
              threadId: rollbackFalseThreadId,
              boundary: "event_sink",
              handleId: ACCT_CLAUDE_A,
              expectedEpoch: AccountEpoch.make(1),
            })
            .pipe(Effect.flip);
          assert.strictEqual(fenceA._tag, "StaleAccountFencedError");
          const fenceB = yield* fenceGuard
            .verifyLiveBoundary({
              threadId: rollbackFalseThreadId,
              boundary: "event_sink",
              handleId: ACCT_CLAUDE_B,
              expectedEpoch: AccountEpoch.make(1),
            })
            .pipe(Effect.flip);
          assert.strictEqual(fenceB._tag, "StaleAccountFencedError");

          const rollbackDieThreadId = ThreadId.make("thread-cancel-rollback-die");
          yield* createPinnedThread(rollbackDieThreadId, "rollback-die");
          drainMode = "block-die";
          const rollbackDieFiber = yield* failover
            .releaseHumanAccount(
              {
                threadId: rollbackDieThreadId,
                providerDriver: CLAUDE_DRIVER,
                targetHandleId: ACCT_CLAUDE_B,
                activeRunId: null,
                expectedEpoch: AccountEpoch.make(1),
                expectedHandleId: ACCT_CLAUDE_A,
              },
              makeControlledRuntime(orchestrator, serverSettings, {
                rollbackBehavior: "die-private",
              }),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(drainEnteredDie);
          yield* Fiber.interrupt(rollbackDieFiber);
          assert.deepStrictEqual(yield* readEpochRow(rollbackDieThreadId), {
            active_handle_id: null,
            account_epoch: 1,
            human_floor_epoch: 1,
          });

          const renderedLogs = capturedLogs.join("\n");
          assert.include(renderedLogs, "phase2.failover.live-release-model-rollback-failed");
          assert.include(renderedLogs, "phase2.failover.live-release-commit-failed");
          assert.notInclude(renderedLogs, "private-drain-secret-9f3a");
          assert.notInclude(renderedLogs, "private-rollback-secret-7c2b");
        }).pipe(
          Effect.ensuring(
            Effect.all([
              Deferred.succeed(allowSelectionReturn, undefined).pipe(Effect.ignore),
              Deferred.succeed(neverReleasedDrain, undefined).pipe(Effect.ignore),
              Deferred.succeed(neverReleasedDrainDie, undefined).pipe(Effect.ignore),
              Deferred.succeed(allowCommitReturn, undefined).pipe(Effect.ignore),
            ]),
          ),
          Effect.scoped,
          Effect.provide(testLayer),
        );
      }),
  );

  it.effect(
    "rolls back both modelSelection and epoch safely when drain fails after dispatch, leaving no stale fence and allowing a clean retry",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("live-release-rollback");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        let shouldFailDrain = true;

        const testLayer = makeLiveHarness({
          prefix: "t3-live-release-rollback-",
          cwd,
          adapters: [
            makeAdapter(INSTANCE_CLAUDE_A, CLAUDE_DRIVER, "claude-test", cwd, turnsA),
            makeAdapter(INSTANCE_CLAUDE_B, CLAUDE_DRIVER, "claude-test", cwd, turnsB),
          ],
          settings: {
            providerInstances: {
              [INSTANCE_CLAUDE_A]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CLAUDE_B]: { driver: CLAUDE_DRIVER, enabled: true },
            },
          },
          hooks: {
            onEpochDrain: () =>
              shouldFailDrain ? Effect.die("simulated drain failure") : Effect.void,
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sql = yield* SqlClient.SqlClient;
          const threadId = ThreadId.make("thread-live-rollback");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-rollback"),
            threadId,
            projectId: ProjectId.make("project:rollback"),
            title: "Rollback Safety",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-test" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          const pinExit = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_A,
            activeRunId: null,
            expectedEpoch: AccountEpoch.make(0),
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(pinExit._tag, "Success");

          // Trigger drain failure after model-selection dispatch -> must roll back both modelSelection and epoch!
          const failedRelease = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: null,
            expectedEpoch: AccountEpoch.make(1),
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(failedRelease._tag, "Failure");
          assert.strictEqual(firstFailureTag(failedRelease), "StaleAccountFencedError");

          const projAfterFailure = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(projAfterFailure.thread.providerInstanceId, INSTANCE_CLAUDE_A);
          assert.strictEqual(projAfterFailure.thread.modelSelection.instanceId, INSTANCE_CLAUDE_A);

          const rowsAfterFailure = yield* sql<{
            readonly active_handle_id: string | null;
            readonly account_epoch: number;
            readonly human_floor_epoch: number;
          }>`
            SELECT active_handle_id, account_epoch, human_floor_epoch
            FROM phase2_account_epochs
            WHERE thread_id = ${threadId}
          `;
          assert.deepStrictEqual(rowsAfterFailure, [
            { active_handle_id: ACCT_CLAUDE_A, account_epoch: 1, human_floor_epoch: 1 },
          ]);

          // Retry once drain is healthy -> succeeds cleanly on Account B at epoch 2.
          shouldFailDrain = false;
          const retryExit = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: null,
            expectedEpoch: AccountEpoch.make(1),
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(
            retryExit._tag,
            "Success",
            "expected Release retry after rollback to succeed",
          );
          assert.deepStrictEqual(retryExit.value, {
            threadId,
            activeHandleId: ACCT_CLAUDE_B,
            accountEpoch: AccountEpoch.make(2),
            humanFloorEpoch: AccountEpoch.make(1),
          });
          const projAfterRetry = yield* orchestrator.getThreadProjection(threadId);
          assert.strictEqual(projAfterRetry.thread.providerInstanceId, INSTANCE_CLAUDE_B);
        }).pipe(Effect.scoped, Effect.provide(testLayer));
      }),
  );

  it.effect(
    "serializes safely against concurrent ordinary model-selection changes and newly started runs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("live-release-races");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsCodex: Array<McpToolkitSupport.ScriptedStartedTurn> = [];

        const drainEntered = yield* Deferred.make<void>();
        const releaseDrain = yield* Deferred.make<void>();
        let gateDrain = false;

        const testLayer = makeLiveHarness({
          prefix: "t3-live-release-races-",
          cwd,
          adapters: [
            makeAdapter(INSTANCE_CLAUDE_A, CLAUDE_DRIVER, "claude-opus-4", cwd, turnsA),
            makeAdapter(INSTANCE_CLAUDE_B, CLAUDE_DRIVER, "claude-opus-4", cwd, turnsB),
            makeAdapter(INSTANCE_CODEX_A, CODEX_DRIVER, "codex-test", cwd, turnsCodex),
          ],
          settings: {
            providerInstances: {
              [INSTANCE_CLAUDE_A]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CLAUDE_B]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CODEX_A]: { driver: CODEX_DRIVER, enabled: true },
            },
          },
          hooks: {
            onEpochDrain: () =>
              gateDrain
                ? Deferred.succeed(drainEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseDrain)),
                  )
                : Effect.void,
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const fenceGuard = yield* FailoverService.AdapterFenceGuard;
          const sink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project:races");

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

          // Race 1: Concurrent message.dispatch waits until Release commits BOTH model and epoch,
          // so the newly started turn runs cleanly on Account B without hitting a stale fence!
          const raceRunThreadId = ThreadId.make("thread-race-start-run");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-race-run"),
            threadId: raceRunThreadId,
            projectId,
            title: "Race Run",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-opus-4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          assert.strictEqual(
            (yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
              threadId: raceRunThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(0),
              expectedHandleId: ACCT_CLAUDE_A,
            }))._tag,
            "Success",
          );

          gateDrain = true;
          const releaseFiber = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId: raceRunThreadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: null,
            expectedEpoch: AccountEpoch.make(1),
            expectedHandleId: ACCT_CLAUDE_A,
          }).pipe(Effect.forkChild);

          yield* Deferred.await(drainEntered);

          // Concurrent message.dispatch must block on Orchestrator's thread lock until Release commits epoch 2.
          const concurrentSendFiber = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("race-concurrent-send"),
              threadId: raceRunThreadId,
              messageId: MessageId.make("msg-race-concurrent-send"),
              text: "Start turn racing Release",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.forkChild);

          yield* Deferred.succeed(releaseDrain, undefined);
          const releaseOutcome = yield* Fiber.join(releaseFiber);
          assert.strictEqual(releaseOutcome._tag, "Success");
          yield* Fiber.join(concurrentSendFiber);
          yield* worker.drain();

          const raceRunProj = yield* orchestrator.getThreadProjection(raceRunThreadId);
          assert.strictEqual(raceRunProj.thread.providerInstanceId, INSTANCE_CLAUDE_B);
          assert.strictEqual(raceRunProj.runs[0]?.providerInstanceId, INSTANCE_CLAUDE_B);

          // Race 2: Concurrent ordinary model-selection switch to Codex vs Release to Claude B
          // leaves thread modelSelection and failover epoch completely consistent.
          gateDrain = false;
          const raceModelThreadId = ThreadId.make("thread-race-model-switch");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-race-model"),
            threadId: raceModelThreadId,
            projectId,
            title: "Race Model",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-opus-4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          assert.strictEqual(
            (yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
              threadId: raceModelThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(0),
              expectedHandleId: ACCT_CLAUDE_A,
            }))._tag,
            "Success",
          );

          // First switch to Codex, then attempt stale Release to Claude B -> must reject!
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("switch-to-codex-before-release"),
            threadId: raceModelThreadId,
            modelSelection: { instanceId: INSTANCE_CODEX_A, model: "codex-test" },
          });
          const staleAfterModelChange = yield* callPhase2Ws(
            WS_METHODS.phase2FailoverSwitchHumanAccount,
            {
              threadId: raceModelThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_B,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(1),
              expectedHandleId: ACCT_CLAUDE_A,
            },
          );
          assert.strictEqual(staleAfterModelChange._tag, "Failure");
          assert.strictEqual(firstFailureTag(staleAfterModelChange), "StaleAccountFencedError");

          const modelRaceProj = yield* orchestrator.getThreadProjection(raceModelThreadId);
          assert.strictEqual(modelRaceProj.thread.providerInstanceId, INSTANCE_CODEX_A);
          assert.strictEqual(modelRaceProj.thread.modelSelection.model, "codex-test");
          const modelRaceEpoch = yield* sql<{
            readonly provider_driver: string;
            readonly active_handle_id: string | null;
            readonly account_epoch: number;
            readonly human_floor_epoch: number;
          }>`
            SELECT provider_driver, active_handle_id, account_epoch, human_floor_epoch
            FROM phase2_account_epochs
            WHERE thread_id = ${raceModelThreadId}
          `;
          assert.deepStrictEqual(modelRaceEpoch, [
            {
              provider_driver: CODEX_DRIVER,
              active_handle_id: ACCT_CODEX_A,
              account_epoch: 2,
              human_floor_epoch: 1,
            },
          ]);

          // Old Claude A session, epoch 1 token, and event writes are fenced while Codex runs cleanly.
          const staleTokenErr = yield* fenceGuard
            .assertActive(
              {
                threadId: raceModelThreadId,
                runId: RunId.make("stale-claude-a-after-codex"),
                accountEpoch: AccountEpoch.make(1),
              },
              "event_sink",
            )
            .pipe(Effect.flip);
          assert.strictEqual(staleTokenErr._tag, "StaleAccountFencedError");

          const staleSessionErr = yield* fenceGuard
            .verifyLiveBoundary({
              threadId: raceModelThreadId,
              boundary: "event_sink",
              runtimeBoundary: "session_resume",
              handleId: ACCT_CLAUDE_A,
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleSessionErr._tag, "StaleAccountFencedError");

          const raceNow = yield* DateTime.now;
          const staleClaudeWriteErr = yield* sink
            .write({
              events: [
                {
                  ...messageUpdatedEvent(
                    "evt-stale-claude-a-after-codex",
                    makeMessage(raceModelThreadId, MessageId.make("msg-stale-claude-a"), raceNow, {
                      role: "assistant",
                      text: "stale claude write after codex switch",
                    }),
                    raceNow,
                  ),
                  providerInstanceId: INSTANCE_CLAUDE_A,
                },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleClaudeWriteErr._tag, "EventSinkWriteError");
          assert.strictEqual(
            (staleClaudeWriteErr.cause as { readonly _tag?: string })?._tag,
            "StaleAccountFencedError",
          );

          const codexTurnRunning = yield* watch(
            (event) =>
              event.threadId === raceModelThreadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-codex-turn-after-switch"),
            threadId: raceModelThreadId,
            messageId: MessageId.make("msg-codex-turn-after-switch"),
            text: "Run legitimate turn on Codex",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(codexTurnRunning);

          const startedCodexTurn = turnsCodex.find(
            (entry) => entry.turn.threadId === raceModelThreadId,
          )!;
          const runningCodexProviderTurn = (yield* orchestrator.getThreadProjection(
            raceModelThreadId,
          )).providerTurns.find((pt) => pt.status === "running")!;
          const codexRunCompleted = yield* watch(
            (event) =>
              event.threadId === raceModelThreadId &&
              event.type === "run.updated" &&
              (event.payload as { readonly id?: string; readonly status?: string }).id ===
                startedCodexTurn.turn.runId &&
              (event.payload as { readonly status?: string }).status === "completed",
          );
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver: CODEX_DRIVER,
                providerTurn: {
                  ...runningCodexProviderTurn,
                  status: "completed",
                  completedAt: raceNow,
                },
              },
              {
                type: "turn.terminal",
                driver: CODEX_DRIVER,
                providerThreadId: runningCodexProviderTurn.providerThreadId,
                providerTurnId: runningCodexProviderTurn.id,
                runOrdinal: startedCodexTurn.turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(startedCodexTurn.events, event),
            { discard: true },
          );
          yield* Fiber.join(codexRunCompleted);
          const codexDoneProj = yield* orchestrator.getThreadProjection(raceModelThreadId);
          assert.strictEqual(
            codexDoneProj.runs.find((run) => run.id === startedCodexTurn.turn.runId)?.status,
            "completed",
          );

          // Race 3: Ordinary same-account model update before Release is preserved onto replacement handle B.
          const sameAccountModelThreadId = ThreadId.make("thread-race-same-account-model");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-race-same-account-model"),
            threadId: sameAccountModelThreadId,
            projectId,
            title: "Same Account Model Update",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-opus-4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          assert.strictEqual(
            (yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
              threadId: sameAccountModelThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(0),
              expectedHandleId: ACCT_CLAUDE_A,
            }))._tag,
            "Success",
          );
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("update-model-on-a-before-release"),
            threadId: sameAccountModelThreadId,
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-sonnet-4" },
          });
          const releasedWithUpdatedModel = yield* callPhase2Ws(
            WS_METHODS.phase2FailoverSwitchHumanAccount,
            {
              threadId: sameAccountModelThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_B,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(1),
              expectedHandleId: ACCT_CLAUDE_A,
            },
          );
          assert.strictEqual(releasedWithUpdatedModel._tag, "Success");
          const updatedModelProj =
            yield* orchestrator.getThreadProjection(sameAccountModelThreadId);
          assert.strictEqual(updatedModelProj.thread.modelSelection.instanceId, INSTANCE_CLAUDE_B);
          assert.strictEqual(updatedModelProj.thread.modelSelection.model, "claude-sonnet-4");
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseDrain, undefined).pipe(Effect.ignore)),
          Effect.scoped,
          Effect.provide(testLayer),
        );
      }),
  );

  it.effect(
    "allows explicit same-driver and cross-driver switches after pin and release via model-selection and message.dispatch while fencing old accounts and preserving unbound defaults",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const cwd = yield* checkpointWorkspace("live-release-explicit-provider-switch");
        const turnsA: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsB: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsC: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const turnsCodex: Array<McpToolkitSupport.ScriptedStartedTurn> = [];

        const testLayer = makeLiveHarness({
          prefix: "t3-live-release-explicit-switch-",
          cwd,
          adapters: [
            makeAdapter(INSTANCE_CLAUDE_A, CLAUDE_DRIVER, "claude-opus-4", cwd, turnsA),
            makeAdapter(INSTANCE_CLAUDE_B, CLAUDE_DRIVER, "claude-opus-4", cwd, turnsB),
            makeAdapter(INSTANCE_CLAUDE_C, CLAUDE_DRIVER, "claude-opus-4", cwd, turnsC),
            makeAdapter(INSTANCE_CODEX_A, CODEX_DRIVER, "codex-test", cwd, turnsCodex),
          ],
          settings: {
            providerInstances: {
              [INSTANCE_CLAUDE_A]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CLAUDE_B]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CLAUDE_C]: { driver: CLAUDE_DRIVER, enabled: true },
              [INSTANCE_CODEX_A]: { driver: CODEX_DRIVER, enabled: true },
            },
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const fenceGuard = yield* FailoverService.AdapterFenceGuard;
          const sink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project:explicit-provider-switch");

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

          const completeRunningTurn = Effect.fnUntraced(function* (
            threadId: ThreadId,
            driver: ProviderDriverKind,
            startedTurn: McpToolkitSupport.ScriptedStartedTurn,
          ) {
            const now = yield* DateTime.now;
            const proj = yield* orchestrator.getThreadProjection(threadId);
            const providerTurn = proj.providerTurns.find((pt) => pt.status === "running")!;
            const runCompleted = yield* watch(
              (event) =>
                event.threadId === threadId &&
                event.type === "run.updated" &&
                (event.payload as { readonly id?: string; readonly status?: string }).id ===
                  startedTurn.turn.runId &&
                (event.payload as { readonly status?: string }).status === "completed",
            );
            yield* Effect.forEach(
              [
                {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: { ...providerTurn, status: "completed", completedAt: now },
                },
                {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: providerTurn.providerThreadId,
                  providerTurnId: providerTurn.id,
                  runOrdinal: startedTurn.turn.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
              (event) => Queue.offer(startedTurn.events, event),
              { discard: true },
            );
            yield* Fiber.join(runCompleted);
            const after = yield* orchestrator.getThreadProjection(threadId);
            assert.strictEqual(
              after.runs.find((run) => run.id === startedTurn.turn.runId)?.status,
              "completed",
            );
          });

          const assertHandleFenced = Effect.fnUntraced(function* (
            threadId: ThreadId,
            staleInstanceId: ProviderInstanceId,
            staleEpoch: AccountEpoch,
            eventId: string,
          ) {
            const now = yield* DateTime.now;
            const tokenErr = yield* fenceGuard
              .assertActive(
                {
                  threadId,
                  runId: RunId.make(`stale-token-${eventId}`),
                  accountEpoch: staleEpoch,
                },
                "event_sink",
              )
              .pipe(Effect.flip);
            assert.strictEqual(tokenErr._tag, "StaleAccountFencedError");

            const sessionErr = yield* fenceGuard
              .verifyLiveBoundary({
                threadId,
                boundary: "event_sink",
                runtimeBoundary: "session_resume",
                handleId: AccountHandleId.make(staleInstanceId),
              })
              .pipe(Effect.flip);
            assert.strictEqual(sessionErr._tag, "StaleAccountFencedError");

            const writeErr = yield* sink
              .write({
                events: [
                  {
                    ...messageUpdatedEvent(
                      eventId,
                      makeMessage(threadId, MessageId.make(`msg-${eventId}`), now, {
                        role: "assistant",
                        text: "stale write",
                      }),
                      now,
                    ),
                    providerInstanceId: staleInstanceId,
                  },
                ],
              })
              .pipe(Effect.flip);
            assert.strictEqual(writeErr._tag, "EventSinkWriteError");
            assert.strictEqual(
              (writeErr.cause as { readonly _tag?: string })?._tag,
              "StaleAccountFencedError",
            );
          });

          // 1. After Pin A: ordinary same-driver switch to Claude C via thread.model-selection.set
          // overrides the obsolete binding without forging a human pin, keeps stale Release rejected
          // and Account A fenced, and allows a legitimate turn on C to complete.
          const sameDriverThreadId = ThreadId.make("thread-explicit-same-driver-after-pin");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-explicit-same-driver"),
            threadId: sameDriverThreadId,
            projectId,
            title: "Same Driver After Pin",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-opus-4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          assert.strictEqual(
            (yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
              threadId: sameDriverThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(0),
              expectedHandleId: ACCT_CLAUDE_A,
            }))._tag,
            "Success",
          );
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("switch-pinned-a-to-c"),
            threadId: sameDriverThreadId,
            modelSelection: { instanceId: INSTANCE_CLAUDE_C, model: "claude-opus-4" },
          });

          const staleReleaseA = yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
            threadId: sameDriverThreadId,
            providerDriver: CLAUDE_DRIVER,
            targetHandleId: ACCT_CLAUDE_B,
            activeRunId: null,
            expectedEpoch: AccountEpoch.make(1),
            expectedHandleId: ACCT_CLAUDE_A,
          });
          assert.strictEqual(staleReleaseA._tag, "Failure");
          assert.strictEqual(firstFailureTag(staleReleaseA), "StaleAccountFencedError");

          // Ordinary model switch must not forge a human pin on C (no write-permission bypass).
          const unpinnedReleaseC = yield* callPhase2Ws(
            WS_METHODS.phase2FailoverSwitchHumanAccount,
            {
              threadId: sameDriverThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_B,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(2),
              expectedHandleId: ACCT_CLAUDE_C,
            },
          );
          assert.strictEqual(unpinnedReleaseC._tag, "Failure");
          assert.strictEqual(firstFailureTag(unpinnedReleaseC), "StaleAccountFencedError");

          const sameDriverEpochRows = yield* sql<{
            readonly provider_driver: string;
            readonly active_handle_id: string | null;
            readonly account_epoch: number;
            readonly human_floor_epoch: number;
          }>`
            SELECT provider_driver, active_handle_id, account_epoch, human_floor_epoch
            FROM phase2_account_epochs
            WHERE thread_id = ${sameDriverThreadId}
          `;
          assert.deepStrictEqual(sameDriverEpochRows, [
            {
              provider_driver: CLAUDE_DRIVER,
              active_handle_id: ACCT_CLAUDE_C,
              account_epoch: 2,
              human_floor_epoch: 1,
            },
          ]);
          yield* assertHandleFenced(
            sameDriverThreadId,
            INSTANCE_CLAUDE_A,
            AccountEpoch.make(1),
            "evt-stale-a-same-driver",
          );

          const turnCRunning = yield* watch(
            (event) =>
              event.threadId === sameDriverThreadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-turn-on-c-after-pin-switch"),
            threadId: sameDriverThreadId,
            messageId: MessageId.make("msg-turn-on-c-after-pin-switch"),
            text: "Run legitimate turn on Claude C",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnCRunning);
          yield* completeRunningTurn(
            sameDriverThreadId,
            CLAUDE_DRIVER,
            turnsC.find((entry) => entry.turn.threadId === sameDriverThreadId)!,
          );

          // 2. After Pin A + Release A -> B: explicit message.dispatch instance switches
          // (same-driver B -> C, then cross-driver C -> Codex) succeed while fencing older accounts.
          const afterReleaseThreadId = ThreadId.make("thread-explicit-dispatch-after-release");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-explicit-after-release"),
            threadId: afterReleaseThreadId,
            projectId,
            title: "Dispatch Switch After Release",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-opus-4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          assert.strictEqual(
            (yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
              threadId: afterReleaseThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_A,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(0),
              expectedHandleId: ACCT_CLAUDE_A,
            }))._tag,
            "Success",
          );
          assert.strictEqual(
            (yield* callPhase2Ws(WS_METHODS.phase2FailoverSwitchHumanAccount, {
              threadId: afterReleaseThreadId,
              providerDriver: CLAUDE_DRIVER,
              targetHandleId: ACCT_CLAUDE_B,
              activeRunId: null,
              expectedEpoch: AccountEpoch.make(1),
              expectedHandleId: ACCT_CLAUDE_A,
            }))._tag,
            "Success",
          );

          const dispatchCRunning = yield* watch(
            (event) =>
              event.threadId === afterReleaseThreadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("dispatch-switch-b-to-c"),
            threadId: afterReleaseThreadId,
            messageId: MessageId.make("msg-dispatch-switch-b-to-c"),
            modelSelection: { instanceId: INSTANCE_CLAUDE_C, model: "claude-opus-4" },
            text: "Switch to C via message.dispatch after release",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(dispatchCRunning);
          yield* completeRunningTurn(
            afterReleaseThreadId,
            CLAUDE_DRIVER,
            turnsC.find((entry) => entry.turn.threadId === afterReleaseThreadId)!,
          );
          yield* assertHandleFenced(
            afterReleaseThreadId,
            INSTANCE_CLAUDE_A,
            AccountEpoch.make(1),
            "evt-stale-a-after-release-dispatch",
          );
          yield* assertHandleFenced(
            afterReleaseThreadId,
            INSTANCE_CLAUDE_B,
            AccountEpoch.make(2),
            "evt-stale-b-after-release-dispatch",
          );

          const switchedProvider = yield* watch(
            (event) =>
              event.threadId === afterReleaseThreadId && event.type === "thread.provider-switched",
          );
          const dispatchCodexRunning = yield* watch(
            (event) =>
              event.threadId === afterReleaseThreadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("dispatch-switch-c-to-codex"),
            threadId: afterReleaseThreadId,
            messageId: MessageId.make("msg-dispatch-switch-c-to-codex"),
            modelSelection: { instanceId: INSTANCE_CODEX_A, model: "codex-test" },
            text: "Switch cross-driver to Codex via message.dispatch",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          // Completing the previous checkpoint can queue the handoff after the first drain.
          yield* Fiber.join(switchedProvider);
          yield* worker.drain();
          yield* Fiber.join(dispatchCodexRunning);
          yield* completeRunningTurn(
            afterReleaseThreadId,
            CODEX_DRIVER,
            turnsCodex.find((entry) => entry.turn.threadId === afterReleaseThreadId)!,
          );
          yield* assertHandleFenced(
            afterReleaseThreadId,
            INSTANCE_CLAUDE_C,
            AccountEpoch.make(3),
            "evt-stale-c-after-codex-dispatch",
          );

          const afterReleaseRows = yield* sql<{
            readonly provider_driver: string;
            readonly active_handle_id: string | null;
            readonly account_epoch: number;
            readonly human_floor_epoch: number;
          }>`
            SELECT provider_driver, active_handle_id, account_epoch, human_floor_epoch
            FROM phase2_account_epochs
            WHERE thread_id = ${afterReleaseThreadId}
          `;
          assert.deepStrictEqual(afterReleaseRows, [
            {
              provider_driver: CODEX_DRIVER,
              active_handle_id: ACCT_CODEX_A,
              account_epoch: 4,
              human_floor_epoch: 1,
            },
          ]);

          // 3. Unbound thread remains unbound on explicit provider switch (no auto-binding).
          const unboundThreadId = ThreadId.make("thread-explicit-unbound-switch");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-explicit-unbound"),
            threadId: unboundThreadId,
            projectId,
            title: "Unbound Explicit Switch",
            modelSelection: { instanceId: INSTANCE_CLAUDE_A, model: "claude-opus-4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("switch-unbound-a-to-c"),
            threadId: unboundThreadId,
            modelSelection: { instanceId: INSTANCE_CLAUDE_C, model: "claude-opus-4" },
          });
          const unboundTurnRunning = yield* watch(
            (event) =>
              event.threadId === unboundThreadId &&
              event.type === "provider-turn.updated" &&
              (event.payload as { readonly status?: string }).status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-unbound-c-turn"),
            threadId: unboundThreadId,
            messageId: MessageId.make("msg-unbound-c-turn"),
            text: "Run unbound turn on C",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(unboundTurnRunning);
          yield* completeRunningTurn(
            unboundThreadId,
            CLAUDE_DRIVER,
            turnsC.find((entry) => entry.turn.threadId === unboundThreadId)!,
          );
          const unboundRows = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM phase2_account_epochs WHERE thread_id = ${unboundThreadId}
          `;
          assert.strictEqual(unboundRows.length, 0);
        }).pipe(Effect.scoped, Effect.provide(testLayer));
      }),
  );
});
