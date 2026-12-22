import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type OrchestrationV2ServerCommand,
  SecretProviderId,
  SecretProviderKind,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "./SecretRequests.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const threadId = ThreadId.make("thread-orchestrator");
const turnItemId = TurnItemId.make("turn-item:secret-request:1");
const turnItemId2 = TurnItemId.make("turn-item:secret-request:2");
const turnItemId3 = TurnItemId.make("turn-item:secret-request:3");
const projectId = ProjectId.make("project-1");
const otherProjectId = ProjectId.make("project-other");
const otherThreadId = ThreadId.make("thread-other-project");
const otherTurnItemId = TurnItemId.make("turn-item:secret-request:other");
const storeNameFor = (ref: SecretRef) => `secret-request-${ref.slice("secret-ref:".length)}`;
const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const providerSessionId = ProviderSessionId.make("session-1");
const providerThreadId = ProviderThreadId.make("provider-thread-1");
const runId = RunId.make("run-1");
const rootNodeId = NodeId.make("node-root");
const attemptId = RunAttemptId.make("attempt-1");
const providerTurnId = ProviderTurnId.make("provider-turn-1");

const stubAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("SecretRequests.test does not open provider sessions"),
};

const FAKE_KIND = SecretProviderKind.make("fake");
const vault = SecretProviderId.make("vault");
/** Reads `fake://` references from `values` while unlocked, as a password manager would. */
const fakeVault = () => {
  const state = { unlocked: true, values: new Map([["fake://github/token", "ghp_from_vault"]]) };
  const secretDriver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: (_config, references) =>
      Effect.sync(() =>
        references.map((reference) => (state.unlocked ? state.values.get(reference) : undefined)),
      ),
  });
  return {
    state,
    layer: SecretResolver.layer({
      drivers: [secretDriver],
      secretProviders: Effect.succeed({ [vault]: { kind: FAKE_KIND, label: "Vault", config: {} } }),
    }).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  };
};

const readStoredEntries = (fs: FileSystem.FileSystem, path: Path.Path, secretsDir: string) =>
  Effect.gen(function* () {
    if (!(yield* fs.exists(secretsDir))) return [];
    const entries = yield* fs.readDirectory(secretsDir);
    const out: Array<readonly [string, string]> = [];
    for (const file of entries) {
      if (!file.endsWith(".bin") || file === "secret-request-salt.bin") continue;
      const bytes = yield* fs.readFile(path.join(secretsDir, file));
      out.push([file.slice(0, -".bin".length), new TextDecoder().decode(bytes)]);
    }
    return out;
  });

const seedSecretRequestThread = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  input: {
    readonly eventPrefix: string;
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly runId: RunId;
    readonly rootNodeId: NodeId;
    readonly attemptId: RunAttemptId;
    readonly providerTurnId: ProviderTurnId;
    readonly userMessageId: MessageId;
    readonly turnItemIds: ReadonlyArray<TurnItemId>;
    readonly runStatus: "running" | "completed";
    readonly delivery?: "file" | undefined;
    readonly fields?:
      | ReadonlyArray<{
          readonly name: string;
          readonly label: string;
          readonly optional?: boolean;
        }>
      | undefined;
  },
) =>
  Effect.gen(function* () {
    yield* projections.apply({
      id: EventId.make(`${input.eventPrefix}:thread`),
      type: "thread.created",
      threadId: input.threadId,
      occurredAt: now,
      payload: {
        id: input.threadId,
        projectId: input.projectId,
        title: "Secret request thread",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
        activeProviderThreadId: input.providerThreadId,
        lineage: {
          rootThreadId: input.threadId,
          parentThreadId: null,
          relationshipToParent: null,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${input.eventPrefix}:provider-session`),
      type: "provider-session.attached",
      threadId: input.threadId,
      occurredAt: now,
      payload: {
        id: input.providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${input.eventPrefix}:provider-thread`),
      type: "provider-thread.updated",
      threadId: input.threadId,
      occurredAt: now,
      payload: {
        id: input.providerThreadId,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: input.providerSessionId,
        appThreadId: input.threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: `native-${input.eventPrefix}`, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${input.eventPrefix}:run`),
      type: "run.created",
      threadId: input.threadId,
      occurredAt: now,
      payload: {
        id: input.runId,
        threadId: input.threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId: input.providerThreadId,
        userMessageId: input.userMessageId,
        rootNodeId: input.rootNodeId,
        activeAttemptId: input.attemptId,
        status: input.runStatus,
        requestedAt: now,
        startedAt: now,
        completedAt: input.runStatus === "completed" ? now : null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${input.eventPrefix}:node`),
      type: "node.updated",
      threadId: input.threadId,
      occurredAt: now,
      payload: {
        id: input.rootNodeId,
        threadId: input.threadId,
        runId: input.runId,
        parentNodeId: null,
        rootNodeId: input.rootNodeId,
        kind: "root_turn",
        status: input.runStatus,
        countsForRun: true,
        providerThreadId: input.providerThreadId,
        providerTurnId: input.providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: input.runStatus === "completed" ? now : null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${input.eventPrefix}:attempt`),
      type: "run-attempt.created",
      threadId: input.threadId,
      occurredAt: now,
      payload: {
        id: input.attemptId,
        runId: input.runId,
        attemptOrdinal: 1,
        rootNodeId: input.rootNodeId,
        providerInstanceId: instanceId,
        providerThreadId: input.providerThreadId,
        providerTurnId: input.providerTurnId,
        reason: "initial",
        status: input.runStatus,
        startedAt: now,
        completedAt: input.runStatus === "completed" ? now : null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${input.eventPrefix}:turn`),
      type: "provider-turn.updated",
      threadId: input.threadId,
      occurredAt: now,
      payload: {
        id: input.providerTurnId,
        providerThreadId: input.providerThreadId,
        nodeId: input.rootNodeId,
        runAttemptId: input.attemptId,
        nativeTurnRef: { driver, nativeId: `turn-${input.eventPrefix}`, strength: "strong" },
        ordinal: 1,
        status: input.runStatus,
        startedAt: now,
        completedAt: input.runStatus === "completed" ? now : null,
      },
    });
    for (const [index, itemId] of input.turnItemIds.entries()) {
      yield* projections.apply({
        id: EventId.make(
          index === 0
            ? `${input.eventPrefix}:secret-request`
            : `${input.eventPrefix}:secret-request:${index + 1}`,
        ),
        type: "turn-item.updated",
        threadId: input.threadId,
        runId: input.runId,
        nodeId: input.rootNodeId,
        occurredAt: now,
        payload: {
          id: itemId,
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerThreadId: input.providerThreadId,
          providerTurnId: input.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: index + 1,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "secret_request",
          label: "GitHub token",
          reason: "Used as GH_TOKEN.",
          url: "https://github.com/settings/tokens",
          ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
          ...(input.fields === undefined ? {} : { fields: input.fields }),
          secretStatus: "pending",
        },
      });
    }
  });

const withService = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly storedValues: Effect.Effect<ReadonlyArray<string>>;
    readonly storedNames: Effect.Effect<ReadonlyArray<string>>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
  }) => Effect.Effect<A, E>,
  options: {
    readonly threadId?: ThreadId;
    readonly delivery?: "file";
    readonly fields?: ReadonlyArray<{
      readonly name: string;
      readonly label: string;
      readonly optional?: boolean;
    }>;
    readonly directory?: string;
    readonly runStatus?: "running" | "completed";
    readonly failedRecords?: number;
    readonly resolver?: Layer.Layer<SecretResolver.SecretResolver>;
    readonly extraTurnItemIds?: ReadonlyArray<TurnItemId>;
    readonly extraThreads?: ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly turnItemId: TurnItemId;
    }>;
    readonly decorateSecretStore?: (
      real: ServerSecretStore.ServerSecretStore["Service"],
    ) => ServerSecretStore.ServerSecretStore["Service"];
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const secretsDir =
      options.directory ?? (yield* fs.makeTempDirectoryScoped({ prefix: "secret-store-test-" }));
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let failedRecords = options.failedRecords ?? 0;
    const requestThreadId = options.threadId ?? threadId;

    const layerServerConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, secretsDir })),
    ).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "secret-requests-test-" })),
    );

    const layerDb = SqlitePersistence.layerMemory;
    const layerSettings = ServerSettings.layerTest();
    const layerProjection = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(layerDb),
    );
    const layerCore = ProviderReplayHarness.layerWithRegistry(
      { name: "secret-requests" },
      ProviderAdapterRegistry.layerFromAdapters([stubAdapter]),
      { databaseLayer: layerDb, runEffectWorker: false },
    );
    const layerRealThreads = ThreadManagementService.layer.pipe(
      Layer.provideMerge(layerCore),
      Layer.provide(
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerCore), Layer.provide(layerDb)),
      ),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDb))),
      Layer.provideMerge(layerSettings),
    );
    const layerThreads = Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          dispatch: (command) => {
            if (command.type === "secret_request.record" && failedRecords > 0) {
              failedRecords -= 1;
              return Effect.fail(
                new Orchestrator.OrchestratorCommandRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: new Error("orchestrator unavailable"),
                }),
              );
            }
            dispatched.push(command);
            return real.dispatch(command);
          },
        }),
      ),
    ).pipe(Layer.provide(layerRealThreads));

    const layerRealSecretStore = ServerSecretStore.layer.pipe(
      Layer.provide(layerServerConfig),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    );
    const { decorateSecretStore } = options;
    const layerSecretStore =
      decorateSecretStore === undefined
        ? layerRealSecretStore
        : Layer.effect(
            ServerSecretStore.ServerSecretStore,
            Effect.map(ServerSecretStore.ServerSecretStore, (real) =>
              ServerSecretStore.ServerSecretStore.of(decorateSecretStore(real)),
            ),
          ).pipe(Layer.provide(layerRealSecretStore));
    const layerDeps = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      options.resolver ?? fakeVault().layer,
      layerSecretStore,
      layerCore,
      layerProjection,
      layerThreads,
    );
    const layerAll = SecretRequests.layer.pipe(Layer.provideMerge(layerDeps));

    return yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runStatus = options.runStatus ?? "running";
      yield* seedSecretRequestThread(projections, {
        eventPrefix: "seed",
        threadId: requestThreadId,
        projectId,
        providerSessionId,
        providerThreadId,
        runId,
        rootNodeId,
        attemptId,
        providerTurnId,
        userMessageId: MessageId.make("message-1"),
        turnItemIds: [turnItemId, ...(options.extraTurnItemIds ?? [])],
        runStatus,
        delivery: options.delivery,
        fields: options.fields,
      });
      for (const [index, extra] of (options.extraThreads ?? []).entries()) {
        const suffix = `extra-${index + 1}`;
        yield* seedSecretRequestThread(projections, {
          eventPrefix: `seed-${suffix}`,
          threadId: extra.threadId,
          projectId: extra.projectId,
          providerSessionId: ProviderSessionId.make(`session-${suffix}`),
          providerThreadId: ProviderThreadId.make(`provider-thread-${suffix}`),
          runId: RunId.make(`run-${suffix}`),
          rootNodeId: NodeId.make(`node-root-${suffix}`),
          attemptId: RunAttemptId.make(`attempt-${suffix}`),
          providerTurnId: ProviderTurnId.make(`provider-turn-${suffix}`),
          userMessageId: MessageId.make(`message-${suffix}`),
          turnItemIds: [extra.turnItemId],
          runStatus,
        });
      }

      const service = yield* SecretRequests.SecretRequests;
      const storedValues = readStoredEntries(fs, path, secretsDir).pipe(
        Effect.map((entries) => entries.map(([, value]) => value)),
        Effect.orDie,
      );
      const storedNames = readStoredEntries(fs, path, secretsDir).pipe(
        Effect.map((entries) => entries.map(([name]) => name)),
        Effect.orDie,
      );
      return yield* body({ service, storedValues, storedNames, dispatched });
    }).pipe(Effect.provide(layerAll));
  }).pipe(Effect.provide(NodeServices.layer));

const saveSecretRef = (
  service: SecretRequests.SecretRequests["Service"],
  input: {
    readonly threadId: ThreadId;
    readonly turnItemId: TurnItemId;
    readonly secret: string;
  },
) =>
  service
    .answer({
      threadId: input.threadId,
      turnItemId: input.turnItemId,
      answer: { type: "save", secret: input.secret },
    })
    .pipe(
      Effect.andThen(service.savedRef({ threadId: input.threadId, turnItemId: input.turnItemId })),
      Effect.map(Option.getOrThrow),
    );

const requireConsumeMany = (service: SecretRequests.SecretRequests["Service"]) =>
  service.consumeMany ?? assert.fail("expected SecretRequests.consumeMany");

/** Overrides wall-clock reads without advancing the layer's background sweep timer. */
const withClockAt =
  (nowMs: () => number) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Clock.clockWith((clock) => {
      const currentNanos = () => BigInt(nowMs()) * 1_000_000n;
      return effect.pipe(
        Effect.provideService(Clock.Clock, {
          currentTimeMillisUnsafe: nowMs,
          currentTimeMillis: Effect.sync(nowMs),
          currentTimeNanosUnsafe: currentNanos,
          currentTimeNanos: Effect.sync(currentNanos),
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          sleep: (duration) => clock.sleep(duration),
        }),
      );
    });

const singleFile = (saved: { readonly file: string } | { readonly files: unknown }) =>
  "file" in saved ? saved.file : assert.fail("expected a single file");

const firstSecretRecord = (dispatched: ReadonlyArray<OrchestrationV2ServerCommand>) => {
  const [first] = dispatched;
  if (first?.type !== "secret_request.record") {
    return assert.fail("expected a secret_request.record command");
  }
  return first;
};

it.effect("a saved answer becomes a one-use ref, and the thread only learns it was saved", () =>
  withService(({ service, storedValues, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      assert.equal(dispatched.length, 1);
      const record = firstSecretRecord(dispatched);
      assert.include(record, {
        type: "secret_request.record",
        secretStatus: "saved",
        url: "https://github.com/settings/tokens",
      });
      assert.notInclude(Object.values(record).map(String), "ghp_secret");

      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      assert.isFalse((yield* storedValues).some((value) => value.includes("ghp_secret")));
      const again = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
      assert.include(again.message, "already used");
    }),
  ),
);

it.effect(
  "consumeMany validates all project-bound refs atomically without burning on failure",
  () =>
    withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_atomic_secret" },
        });
        const validRef = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        const missingRef = SecretRef.make("secret-ref:deadbeefdeadbeefdeadbeefdeadbeef");

        const failed = yield* service.consumeMany!({
          refs: [validRef, missingRef],
          projectId,
        }).pipe(Effect.flip);
        assert.equal(failed.reason, "ref_unavailable");

        // Valid ref must still be intact and consumable after failed multi-ref batch.
        const consumed = yield* service.consumeMany!({
          refs: [validRef],
          projectId,
        });
        assert.equal(consumed.get(validRef), "ghp_atomic_secret");
      }),
    ),
);

it.effect(
  "consumeMany consumes multiple project-bound refs once, deduplicates repeats, and never traces values",
  () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      yield* withService(
        ({ service, storedValues }) =>
          Effect.gen(function* () {
            const consumeMany = requireConsumeMany(service);
            const ref1 = yield* saveSecretRef(service, {
              threadId,
              turnItemId,
              secret: "ghp_batch_alpha",
            });
            const ref2 = yield* saveSecretRef(service, {
              threadId,
              turnItemId: turnItemId2,
              secret: "ghp_batch_beta",
            });

            const consumed = yield* consumeMany({ refs: [ref1, ref2, ref1], projectId });
            assert.equal(consumed.size, 2);
            assert.equal(consumed.get(ref1), "ghp_batch_alpha");
            assert.equal(consumed.get(ref2), "ghp_batch_beta");
            assert.deepEqual(yield* storedValues, []);

            for (const ref of [ref1, ref2]) {
              const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
              assert.equal(reused.reason, "ref_unavailable");
            }
          }),
        { extraTurnItemIds: [turnItemId2] },
      ).pipe(Effect.withTracer(tracer));

      const recorded = spans.flatMap((span) => [
        span.name,
        ...Array.from(span.attributes.values(), String),
      ]);
      assert.include(recorded, "SecretRequests.consumeMany");
      assert.isFalse(
        recorded.some(
          (value) => value.includes("ghp_batch_alpha") || value.includes("ghp_batch_beta"),
        ),
      );
    }),
);

it.effect(
  "consumeMany refuses a cross-project later ref without burning earlier or other-project refs",
  () =>
    withService(
      ({ service }) =>
        Effect.gen(function* () {
          const consumeMany = requireConsumeMany(service);
          const ref1 = yield* saveSecretRef(service, {
            threadId,
            turnItemId,
            secret: "ghp_project_one",
          });
          const otherRef = yield* saveSecretRef(service, {
            threadId: otherThreadId,
            turnItemId: otherTurnItemId,
            secret: "ghp_project_other",
          });

          const failed = yield* consumeMany({ refs: [ref1, otherRef], projectId }).pipe(
            Effect.flip,
          );
          assert.equal(failed.reason, "ref_unavailable");

          assert.equal(yield* service.consume({ ref: ref1, projectId }), "ghp_project_one");
          assert.equal(
            yield* service.consume({ ref: otherRef, projectId: otherProjectId }),
            "ghp_project_other",
          );
        }),
      {
        extraThreads: [
          { threadId: otherThreadId, projectId: otherProjectId, turnItemId: otherTurnItemId },
        ],
      },
    ),
);

it.effect("consumeMany refuses an expired later ref while leaving earlier fresh refs usable", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        const consumeMany = requireConsumeMany(service);
        const expiredRef = yield* saveSecretRef(service, {
          threadId,
          turnItemId: turnItemId2,
          secret: "ghp_expired_later",
        });
        yield* TestClock.setTime(60_000);
        const freshRef = yield* saveSecretRef(service, {
          threadId,
          turnItemId,
          secret: "ghp_fresh_earlier",
        });

        yield* Effect.gen(function* () {
          const failed = yield* consumeMany({ refs: [freshRef, expiredRef], projectId }).pipe(
            Effect.flip,
          );
          assert.equal(failed.reason, "ref_expired");

          assert.equal(yield* service.consume({ ref: freshRef, projectId }), "ghp_fresh_earlier");
          const gone = yield* service.consume({ ref: expiredRef, projectId }).pipe(Effect.flip);
          assert.equal(gone.reason, "ref_unavailable");
        }).pipe(withClockAt(() => SECRET_FILE_TTL_MS + 1));
      }),
    { extraTurnItemIds: [turnItemId2] },
  ),
);

it.effect(
  "consumeMany serializes concurrent consumers so secrets are delivered once and overlapping batches do not burn untouched refs",
  () =>
    Effect.gen(function* () {
      const firstInside = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      let gateStoreName: string | undefined = undefined;
      let gatedOnce = false;

      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const consumeMany = requireConsumeMany(service);
            const ref1 = yield* saveSecretRef(service, {
              threadId,
              turnItemId,
              secret: "ghp_concurrent_1",
            });
            const ref2 = yield* saveSecretRef(service, {
              threadId,
              turnItemId: turnItemId2,
              secret: "ghp_concurrent_2",
            });
            const ref3 = yield* saveSecretRef(service, {
              threadId,
              turnItemId: turnItemId3,
              secret: "ghp_concurrent_3",
            });
            gateStoreName = storeNameFor(ref1);

            const first = yield* Effect.forkChild(
              Effect.exit(consumeMany({ refs: [ref1, ref2], projectId })),
              { startImmediately: true },
            );
            yield* Deferred.await(firstInside);

            const duplicate = yield* Effect.forkChild(
              Effect.exit(consumeMany({ refs: [ref1, ref2], projectId })),
              { startImmediately: true },
            );
            const overlapping = yield* Effect.forkChild(
              Effect.exit(consumeMany({ refs: [ref3, ref2], projectId })),
              { startImmediately: true },
            );

            yield* Deferred.succeed(releaseFirst, undefined);
            const firstExit = yield* Fiber.join(first);
            const duplicateExit = yield* Fiber.join(duplicate);
            const overlappingExit = yield* Fiber.join(overlapping);

            assert.isTrue(Exit.isSuccess(firstExit));
            if (Exit.isSuccess(firstExit)) {
              assert.equal(firstExit.value.get(ref1), "ghp_concurrent_1");
              assert.equal(firstExit.value.get(ref2), "ghp_concurrent_2");
            }
            for (const loserExit of [duplicateExit, overlappingExit]) {
              assert.isTrue(Exit.isFailure(loserExit));
              if (Exit.isFailure(loserExit)) {
                assert.equal(
                  Option.getOrThrow(Cause.findErrorOption(loserExit.cause)).reason,
                  "ref_unavailable",
                );
              }
            }
            assert.equal(yield* service.consume({ ref: ref3, projectId }), "ghp_concurrent_3");
          }),
        {
          extraTurnItemIds: [turnItemId2, turnItemId3],
          decorateSecretStore: (real) => ({
            ...real,
            get: (name) =>
              gateStoreName === name && !gatedOnce
                ? Effect.suspend(() => {
                    gatedOnce = true;
                    return Deferred.succeed(firstInside, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseFirst)),
                      Effect.andThen(real.get(name)),
                    );
                  })
                : real.get(name),
          }),
        },
      );
    }),
);

it.effect(
  "consumeMany restores earlier removed refs on a later remove I/O failure without leaking values",
  () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      let ref1StoreName: string | undefined = undefined;
      let failStoreName: string | undefined = undefined;
      let failedOnce = false;
      let firstWasRemovedBeforeFailure = false;

      yield* withService(
        ({ service, storedNames }) =>
          Effect.gen(function* () {
            const consumeMany = requireConsumeMany(service);
            const ref1 = yield* saveSecretRef(service, {
              threadId,
              turnItemId,
              secret: "ghp_io_first",
            });
            const ref2 = yield* saveSecretRef(service, {
              threadId,
              turnItemId: turnItemId2,
              secret: "ghp_io_second",
            });
            ref1StoreName = storeNameFor(ref1);
            failStoreName = storeNameFor(ref2);

            const failed = yield* consumeMany({ refs: [ref1, ref2], projectId }).pipe(Effect.flip);
            assert.equal(failed.reason, "consume_failed");
            assert.isTrue(firstWasRemovedBeforeFailure);
            assert.include(yield* storedNames, storeNameFor(ref1));
            assert.include(yield* storedNames, storeNameFor(ref2));

            const recovered = yield* consumeMany({ refs: [ref1, ref2], projectId });
            assert.equal(recovered.get(ref1), "ghp_io_first");
            assert.equal(recovered.get(ref2), "ghp_io_second");
            assert.deepEqual(yield* storedNames, []);

            const reused = yield* service.consume({ ref: ref1, projectId }).pipe(Effect.flip);
            assert.equal(reused.reason, "ref_unavailable");
          }),
        {
          extraTurnItemIds: [turnItemId2],
          decorateSecretStore: (real) => ({
            ...real,
            remove: (name) =>
              failStoreName === name && !failedOnce
                ? Effect.gen(function* () {
                    failedOnce = true;
                    firstWasRemovedBeforeFailure = Option.isNone(
                      yield* real.get(ref1StoreName ?? ""),
                    );
                    return yield* new ServerSecretStore.SecretStoreRemoveError({
                      resource: `secret ${name}`,
                      cause: new Error("EIO removing second secret"),
                    });
                  })
                : real.remove(name),
          }),
        },
      ).pipe(Effect.withTracer(tracer));

      const recorded = spans.flatMap((span) => [
        span.name,
        ...Array.from(span.attributes.values(), String),
      ]);
      assert.isFalse(
        recorded.some((value) => value.includes("ghp_io_first") || value.includes("ghp_io_second")),
      );
    }),
);

it.effect("consumeMany restores earlier removed refs when cancelled mid-removal", () =>
  Effect.gen(function* () {
    const reachedSecondRemove = yield* Deferred.make<void>();
    const blockSecondRemove = yield* Deferred.make<void>();
    let blockStoreName: string | undefined = undefined;
    let blockedOnce = false;
    let secondRemoveSettled = false;
    const events: Array<string> = [];

    yield* withService(
      ({ service, storedNames }) =>
        Effect.gen(function* () {
          const consumeMany = requireConsumeMany(service);
          const ref1 = yield* saveSecretRef(service, {
            threadId,
            turnItemId,
            secret: "ghp_cancel_first",
          });
          const ref2 = yield* saveSecretRef(service, {
            threadId,
            turnItemId: turnItemId2,
            secret: "ghp_cancel_second",
          });
          blockStoreName = storeNameFor(ref2);

          const fiber = yield* Effect.forkChild(consumeMany({ refs: [ref1, ref2], projectId }), {
            startImmediately: true,
          });
          yield* Deferred.await(reachedSecondRemove);
          assert.notInclude(yield* storedNames, storeNameFor(ref1));

          const cancelling = yield* Effect.forkChild(Fiber.interrupt(fiber), {
            startImmediately: true,
          });
          yield* Effect.yieldNow;
          assert.isUndefined(fiber.pollUnsafe());
          assert.deepEqual(events, []);

          yield* Deferred.succeed(blockSecondRemove, undefined);
          yield* Fiber.join(cancelling);
          const exit = yield* Fiber.await(fiber);
          assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
          assert.deepEqual(events, [
            "remove-settled",
            `restore:${storeNameFor(ref2)}`,
            `restore:${storeNameFor(ref1)}`,
          ]);
          assert.include(yield* storedNames, storeNameFor(ref1));
          assert.include(yield* storedNames, storeNameFor(ref2));

          const recovered = yield* consumeMany({ refs: [ref1, ref2], projectId });
          assert.equal(recovered.get(ref1), "ghp_cancel_first");
          assert.equal(recovered.get(ref2), "ghp_cancel_second");
          assert.deepEqual(yield* storedNames, []);

          for (const ref of [ref1, ref2]) {
            const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
            assert.equal(reused.reason, "ref_unavailable");
          }
        }).pipe(Effect.ensuring(Deferred.succeed(blockSecondRemove, undefined))),
      {
        extraTurnItemIds: [turnItemId2],
        decorateSecretStore: (real) => ({
          ...real,
          get: (name) =>
            Effect.suspend(() => {
              if (blockedOnce && !secondRemoveSettled) {
                events.push(`get-before-settle:${name}`);
              }
              return real.get(name);
            }),
          create: (name, value) =>
            Effect.suspend(() => {
              if (blockedOnce) {
                events.push(`restore:${name}`);
              }
              return real.create(name, value);
            }),
          remove: (name) =>
            blockStoreName === name && !blockedOnce
              ? Effect.suspend(() => {
                  blockedOnce = true;
                  return Deferred.succeed(reachedSecondRemove, undefined).pipe(
                    Effect.andThen(Deferred.await(blockSecondRemove)),
                    Effect.andThen(real.remove(name)),
                    Effect.tap(() =>
                      Effect.sync(() => {
                        secondRemoveSettled = true;
                        events.push("remove-settled");
                      }),
                    ),
                  );
                })
              : real.remove(name),
        }),
      },
    );
  }),
);

it.effect(
  "consumeMany rollback restores a failing entry that unlinked before reporting an error",
  () =>
    Effect.gen(function* () {
      let failStoreName: string | undefined = undefined;
      let failedOnce = false;

      yield* withService(
        ({ service, storedNames }) =>
          Effect.gen(function* () {
            const consumeMany = requireConsumeMany(service);
            const ref1 = yield* saveSecretRef(service, {
              threadId,
              turnItemId,
              secret: "ghp_unlinked_first",
            });
            const ref2 = yield* saveSecretRef(service, {
              threadId,
              turnItemId: turnItemId2,
              secret: "ghp_unlinked_second",
            });
            failStoreName = storeNameFor(ref2);

            const failed = yield* consumeMany({ refs: [ref1, ref2], projectId }).pipe(Effect.flip);
            assert.equal(failed.reason, "consume_failed");
            assert.include(yield* storedNames, storeNameFor(ref1));
            assert.include(yield* storedNames, storeNameFor(ref2));

            const recovered = yield* consumeMany({ refs: [ref1, ref2], projectId });
            assert.equal(recovered.get(ref1), "ghp_unlinked_first");
            assert.equal(recovered.get(ref2), "ghp_unlinked_second");
            assert.deepEqual(yield* storedNames, []);

            for (const ref of [ref1, ref2]) {
              const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
              assert.equal(reused.reason, "ref_unavailable");
            }
          }),
        {
          extraTurnItemIds: [turnItemId2],
          decorateSecretStore: (real) => ({
            ...real,
            remove: (name) =>
              failStoreName === name && !failedOnce
                ? Effect.gen(function* () {
                    failedOnce = true;
                    yield* real.remove(name);
                    return yield* new ServerSecretStore.SecretStoreRemoveError({
                      resource: `secret ${name}`,
                      cause: new Error("EIO after unlinking second secret"),
                    });
                  })
                : real.remove(name),
          }),
        },
      );
    }),
);

// Boundary: rollback guards against expiry and superseding, and `consumeLock` serializes
// SecretRequests' own consumers, answer cleanups, and sweeps. ServerSecretStore has no
// multi-key transaction or existence-reporting remove, so out-of-band external deletions
// bypassing SecretRequests cannot be distinguished.
it.effect(
  "consumeMany rollback never restores a ref that expired or overwrites a superseded entry",
  () =>
    Effect.gen(function* () {
      let expireFailStoreName: string | undefined = undefined;
      let expireFailedOnce = false;
      let expireNowMs = SECRET_FILE_TTL_MS;
      yield* withService(
        ({ service, storedNames }) =>
          Effect.gen(function* () {
            const consumeMany = requireConsumeMany(service);
            const ref1 = yield* saveSecretRef(service, {
              threadId,
              turnItemId,
              secret: "ghp_expiring_first",
            });
            yield* TestClock.setTime(60_000);
            const ref2 = yield* saveSecretRef(service, {
              threadId,
              turnItemId: turnItemId2,
              secret: "ghp_fresh_second",
            });
            expireFailStoreName = storeNameFor(ref2);

            yield* Effect.gen(function* () {
              const failed = yield* consumeMany({ refs: [ref1, ref2], projectId }).pipe(
                Effect.flip,
              );
              assert.equal(failed.reason, "consume_failed");
              assert.notInclude(yield* storedNames, storeNameFor(ref1));
              assert.equal(
                (yield* service.consume({ ref: ref1, projectId }).pipe(Effect.flip)).reason,
                "ref_unavailable",
              );
              assert.equal(yield* service.consume({ ref: ref2, projectId }), "ghp_fresh_second");
            }).pipe(withClockAt(() => expireNowMs));
          }),
        {
          extraTurnItemIds: [turnItemId2],
          decorateSecretStore: (real) => ({
            ...real,
            remove: (name) =>
              expireFailStoreName === name && !expireFailedOnce
                ? Effect.suspend(() => {
                    expireFailedOnce = true;
                    expireNowMs = SECRET_FILE_TTL_MS + 1;
                    return Effect.fail(
                      new ServerSecretStore.SecretStoreRemoveError({
                        resource: `secret ${name}`,
                        cause: new Error("EIO after first ref expired"),
                      }),
                    );
                  })
                : real.remove(name),
          }),
        },
      );

      let supersedeTargetStoreName: string | undefined = undefined;
      let supersedeFailStoreName: string | undefined = undefined;
      let supersedeFailedOnce = false;
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const consumeMany = requireConsumeMany(service);
            const ref1 = yield* saveSecretRef(service, {
              threadId,
              turnItemId,
              secret: "ghp_original_first",
            });
            const ref2 = yield* saveSecretRef(service, {
              threadId,
              turnItemId: turnItemId2,
              secret: "ghp_second_ref",
            });
            supersedeTargetStoreName = storeNameFor(ref1);
            supersedeFailStoreName = storeNameFor(ref2);

            const failed = yield* consumeMany({ refs: [ref1, ref2], projectId }).pipe(Effect.flip);
            assert.equal(failed.reason, "consume_failed");
            assert.equal(yield* service.consume({ ref: ref1, projectId }), "ghp_superseded_first");
            assert.equal(yield* service.consume({ ref: ref2, projectId }), "ghp_second_ref");
          }),
        {
          extraTurnItemIds: [turnItemId2],
          decorateSecretStore: (real) => ({
            ...real,
            remove: (name) =>
              supersedeFailStoreName === name && !supersedeFailedOnce
                ? Effect.gen(function* () {
                    supersedeFailedOnce = true;
                    const savedAt = yield* Clock.currentTimeMillis;
                    yield* real.create(
                      supersedeTargetStoreName ?? "",
                      new TextEncoder().encode(
                        JSON.stringify({
                          projectId,
                          value: "ghp_superseded_first",
                          savedAt,
                        }),
                      ),
                    );
                    return yield* new ServerSecretStore.SecretStoreRemoveError({
                      resource: `secret ${name}`,
                      cause: new Error("EIO after first ref superseded"),
                    });
                  })
                : real.remove(name),
          }),
        },
      );
    }),
);

it.effect("a secret provider reference is read once and saved like a typed value", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: {
          type: "reference",
          reference: { provider: vault, reference: "fake://github/token" },
        },
      });
      assert.include(firstSecretRecord(dispatched), { secretStatus: "saved" });
      assert.notInclude(JSON.stringify(dispatched), "fake://");
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
    }),
  ),
);

it.effect(
  "an unreadable reference leaves the request pending, and a retry after unlocking works",
  () => {
    const { state, layer } = fakeVault();
    state.unlocked = false;
    return withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          const reference = { provider: vault, reference: "fake://github/token" };
          const locked = yield* service
            .answer({ threadId, turnItemId, answer: { type: "reference", reference } })
            .pipe(Effect.flip);
          assert.equal(locked.reason, "reference_unreadable");
          assert.include(locked.message, '"Vault"');
          assert.deepEqual(dispatched, []);
          assert.deepEqual(yield* storedValues, []);

          state.unlocked = true;
          yield* service.answer({ threadId, turnItemId, answer: { type: "reference", reference } });
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
        }),
      { resolver: layer },
    );
  },
);

it.effect(
  "a pasted secret can be read through a reference, and a locked provider writes nothing",
  () => {
    const { state, layer } = fakeVault();
    state.unlocked = false;
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const input = {
              threadId,
              requestNamespace: "composer",
              requestKey: "key-1",
              reference: { provider: vault, reference: "fake://github/token" },
            };
            const locked = yield* service.savePasted(input).pipe(Effect.flip);
            assert.equal(locked.reason, "reference_unreadable");
            assert.isFalse(yield* fs.exists(`${directory}/files`));

            state.unlocked = true;
            const file = yield* service.savePasted(input);
            assert.equal(yield* fs.readFileString(file), "ghp_from_vault");
          }),
        { directory, resolver: layer },
      );
    }).pipe(Effect.provide(NodeServices.layer));
  },
);

it.effect("a ref only works in the project it was entered for", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      const elsewhere = yield* service
        .consume({ ref, projectId: ProjectId.make("project-other") })
        .pipe(Effect.flip);
      assert.include(elsewhere.message, "does not exist");
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
    }),
  ),
);

it.effect("declining stores nothing, and a request is answered once", () =>
  withService(({ service, storedValues, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
      assert.deepEqual(yield* storedValues, []);
      assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
      const late = yield* service
        .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
        .pipe(Effect.flip);
      assert.include(late.message, "already answered");
      assert.equal(dispatched.length, 1);
      assert.deepEqual(yield* storedValues, []);
    }),
  ),
);

it.effect("traces and counts a saved answer without ever recording the value", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const counted = Metric.snapshot.pipe(
      Effect.map((snapshots) => {
        const found = snapshots.find(
          (snapshot) =>
            snapshot.id === "t3_secret_refs_consumed_total" &&
            snapshot.attributes?.result === "used",
        );
        return found?.type === "Counter" ? Number(found.state.count) : 0;
      }),
    );
    const before = yield* counted;
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        yield* service.consume({ ref, projectId });
      }),
    ).pipe(Effect.withTracer(tracer));
    assert.equal((yield* counted) - before, 1);
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.answer");
    assert.include(recorded, "SecretRequests.consume");
    assert.isFalse(recorded.some((value) => value.includes("ghp_secret")));
  }),
);

it.effect("works in threads with long ids, such as a delegated subagent's", () => {
  const delegatedThreadId = ThreadId.make(
    `thread:delegated-task:command%3Amcp%3A${"a".repeat(36)}%3Adelegate-task%3Arelease-notes-v0.2.0-${"b".repeat(40)}`,
  );
  return withService(
    ({ service, storedNames }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId: delegatedThreadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        assert.isTrue((yield* storedNames).every((name) => name.length < 100));
        const ref = Option.getOrThrow(
          yield* service.savedRef({ threadId: delegatedThreadId, turnItemId }),
        );
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { threadId: delegatedThreadId },
  );
});

it.effect("refuses an answer once the agent that asked has stopped", () =>
  withService(
    ({ service, storedValues, dispatched }) =>
      Effect.gen(function* () {
        const late = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.include(late.message, "has stopped");
        assert.deepEqual(yield* storedValues, []);
        assert.equal(dispatched.length, 0);
      }),
    { runStatus: "completed" },
  ),
);

it.effect("a file request moves its value to an owner-only file, once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const file = yield* withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token'$(id)" },
          });
          assert.include(firstSecretRecord(dispatched), {
            secretStatus: "saved",
            delivery: "file",
          });
          const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
          assert.equal(yield* fs.readFileString(file), "cf_token'$(id)");
          assert.deepEqual(yield* storedValues, []);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // A retried request_secret gets the same file; the value is never a ref again.
          assert.deepEqual(yield* service.saveToFile({ threadId, turnItemId }), { file });
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }),
      { delivery: "file", directory },
    );

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a fields request keeps each value apart and delivers one file per field", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          const answer = (values: Record<string, string>) =>
            service.answer({ threadId, turnItemId, answer: { type: "save", values } });
          // An older client answers with one secret; a partial answer is just as wrong.
          for (const wrong of [
            service.answer({ threadId, turnItemId, answer: { type: "save", secret: "pw" } }),
            answer({ email: "qa@acme.dev" }),
            answer({ email: "qa@acme.dev", password: "pw", extra: "x" }),
          ]) {
            assert.equal((yield* wrong.pipe(Effect.flip)).reason, "fields_mismatch");
          }
          assert.deepEqual(yield* storedValues, []);
          // A failed record removes every field's value, not just the first.
          const failed = yield* answer({ email: "qa@acme.dev", password: "pw" }).pipe(Effect.flip);
          assert.equal(failed.reason, "record_failed");
          assert.deepEqual(yield* storedValues, []);

          yield* answer({ email: "qa@acme.dev", password: "hunter2" });
          const record = firstSecretRecord(dispatched);
          assert.include(record, { secretStatus: "saved", delivery: "file" });
          assert.deepEqual(record.fields, [
            { name: "email", label: "Email" },
            { name: "password", label: "Password" },
            { name: "host", label: "Host", optional: true },
          ]);
          assert.notInclude(JSON.stringify(dispatched), "hunter2");
          const saved = yield* service.saveToFile({ threadId, turnItemId });
          assert.isTrue("files" in saved);
          const files = "files" in saved ? saved.files : {};
          assert.deepEqual(Object.keys(files), ["email", "password"]);
          assert.equal(yield* fs.readFileString(files.email ?? ""), "qa@acme.dev");
          assert.equal(yield* fs.readFileString(files.password ?? ""), "hunter2");
          assert.deepEqual(yield* storedValues, []);
        }),
      {
        delivery: "file",
        directory,
        failedRecords: 1,
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
          // Left empty: no value is stored and `files` leaves it out.
          { name: "host", label: "Host", optional: true },
        ],
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a secret the card promised to keep from the agent is never written to a file", () =>
  withService(({ service, storedValues }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const refused = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
      assert.equal(refused.reason, "not_a_file_request");
      assert.isTrue((yield* storedValues).some((value) => value.includes("ghp_secret")));
    }),
  ),
);

it.effect("a pasted secret goes straight to an owner-only file, with no card", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const pasted = "4829'$(id) 16";
    const file = yield* withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          const file = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-1",
            value: pasted,
          });
          assert.equal(path.dirname(file), path.join(directory, "files"));
          assert.match(path.basename(file), /^[0-9a-f]{32}$/);
          assert.equal(yield* fs.readFileString(file), pasted);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // No card and no stored copy: the thread never hears of it.
          assert.deepEqual(dispatched, []);
          assert.deepEqual(yield* storedValues, []);
          // A retry with the same key gets the same file, unchanged even if the value differs.
          assert.equal(
            yield* service.savePasted({
              threadId,
              requestNamespace: "session-a",
              requestKey: "key-1",
              value: "other",
            }),
            file,
          );
          assert.equal(yield* fs.readFileString(file), pasted);
          // Another key, or the same key from another provider session, gets its own file.
          const other = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-2",
            value: "x",
          });
          assert.notEqual(other, file);
          const otherSession = yield* service.savePasted({
            threadId,
            requestNamespace: "session-b",
            requestKey: "key-1",
            value: "y",
          });
          assert.notEqual(otherSession, file);
          assert.equal(yield* fs.readFileString(file), pasted);
          // Its name is not a ref to the value.
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }).pipe(Effect.withTracer(tracer)),
      { directory },
    );
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.savePasted");
    assert.isFalse(recorded.some((value) => value.includes("4829")));

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);
