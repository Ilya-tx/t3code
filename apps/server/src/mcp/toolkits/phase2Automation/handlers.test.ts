import { describe, expect, it } from "@effect/vitest";
import {
  AutomationEventId,
  type IngestAutomationEventInput,
  PHASE2_JOB_MEMORY_MAX_BYTES,
} from "@t3tools/contracts/phase2/automation";
import { EnvironmentId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as AutomationService from "../../../phase2/automation/service.ts";
import { AutomationTestHooks } from "../../../phase2/automation/testHooks.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as Phase2AutomationHandlers from "./handlers.ts";
import { Phase2AutomationToolkit } from "./tools.ts";

const BASE_TIME = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");
const CALLER_THREAD_ID = ThreadId.make("thread:phase2-automation-mcp");

const seedTask = Effect.fn("Phase2AutomationMcpTest.seedTask")(function* (
  taskId: ScheduledTaskId,
  enabled: boolean,
  modes: {
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly threadId?: ThreadId | null;
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO scheduled_tasks ${sql.insert({
      task_id: taskId,
      title: `Task ${taskId}`,
      prompt: "Run supervised automation",
      enabled: enabled ? 1 : 0,
      schedule_json: '{"type":"interval","everyMs":60000}',
      project_id: "project:phase2-automation-mcp",
      thread_id: modes.threadId ?? null,
      workspace_strategy_json: '{"type":"root"}',
      model_selection_json: '{"instanceId":"replay","model":"replay"}',
      runtime_mode: modes.runtimeMode ?? "auto",
      interaction_mode: modes.interactionMode ?? "default",
      created_by: "user",
      creation_source: "web",
      created_at: nowIso,
      updated_at: nowIso,
      next_run_at: null,
      last_run_at: null,
      last_run_status: "never",
      last_run_error: null,
      run_count: 0,
    })}
  `;
});

const makeToolkitHarness = (
  options: {
    readonly readOnlyClient?: boolean;
    readonly callerModes?: {
      readonly runtimeMode?: RuntimeMode;
      readonly interactionMode?: ProviderInteractionMode;
    };
    readonly cappedClient?: McpInvocationContext.McpClientCaller;
    readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const enqueued: Array<IngestAutomationEventInput> = [];
    const hooks = AutomationTestHooks.of({
      onEnqueueSupervisedTask: (input) =>
        Effect.sync(() => {
          enqueued.push(input);
        }),
    });

    const contextLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:phase2-automation"),
      requestNamespace: "provider:phase2-automation",
      thread: options.cappedClient
        ? undefined
        : {
            threadId: CALLER_THREAD_ID,
            providerSessionId: "provider:phase2-automation",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
      client: options.cappedClient
        ? options.cappedClient
        : options.readOnlyClient
          ? {
              sessionId: "client:readonly",
              label: "Read-only client",
              access: "read-only" as const,
            }
          : undefined,
      capabilities: options.capabilities ?? new Set(["orchestration" as const]),
      issuedAt: 0,
    });

    const threadLayer = Layer.succeed(ThreadManagement.ThreadManagementService, {
      getThreadShell: () => Effect.succeed(liveThreadShell(CALLER_THREAD_ID, options.callerModes)),
    } as unknown as ThreadManagement.ThreadManagementService["Service"]);

    const existingAutomation = yield* Effect.serviceOption(
      AutomationService.AutomationTriggerService,
    );
    const serviceLayer = Option.isSome(existingAutomation)
      ? Layer.succeed(AutomationService.AutomationTriggerService, existingAutomation.value)
      : AutomationService.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
          Layer.provideMerge(Layer.succeed(AutomationTestHooks, hooks)),
        );

    const toolkitLayer = McpToolAccess.HandlersLayer.layer(Phase2AutomationHandlers.layer).pipe(
      Layer.provideMerge(Layer.mergeAll(contextLayer, threadLayer, serviceLayer)),
    );

    const callTrigger = (
      params: (typeof Phase2AutomationToolkit.tools)["t3_automation_trigger"]["parametersSchema"]["Encoded"],
    ) =>
      Phase2AutomationToolkit.pipe(
        Effect.flatMap((toolkit) => toolkit.handle("t3_automation_trigger", params)),
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.provide(toolkitLayer),
      );

    const callMemory = (
      params: (typeof Phase2AutomationToolkit.tools)["t3_automation_memory"]["parametersSchema"]["Encoded"],
    ) =>
      Phase2AutomationToolkit.pipe(
        Effect.flatMap((toolkit) => toolkit.handle("t3_automation_memory", params)),
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.provide(toolkitLayer),
      );

    return { enqueued, callTrigger, callMemory };
  });

describe("phase2Automation MCP toolkit", () => {
  it.effect(
    "t3_automation_trigger ingests, dedupes, coalesces, evaluates missed runs, and disables",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const disabledTaskId = ScheduledTaskId.make("task:mcp-disabled");
        const armedTaskId = ScheduledTaskId.make("task:mcp-armed");
        yield* seedTask(disabledTaskId, false);
        yield* seedTask(armedTaskId, true);

        const { enqueued, callTrigger } = yield* makeToolkitHarness();

        const disabledOutcome = yield* callTrigger({
          action: "ingest",
          taskId: disabledTaskId,
          eventId: AutomationEventId.make("evt:mcp-disabled-1"),
          source: "git.push",
        });
        expect(disabledOutcome).toMatchObject({ code: "capability_denied" });
        expect(enqueued).toHaveLength(0);

        const first = yield* callTrigger({
          action: "ingest",
          taskId: armedTaskId,
          eventId: AutomationEventId.make("evt:mcp-1"),
          source: "ci.status",
          coalesceKey: "branch:main",
        });
        expect(first).toEqual({
          taskId: armedTaskId,
          eventId: AutomationEventId.make("evt:mcp-1"),
          outcome: "ENQUEUED_SUPERVISED_TASK",
        });

        const duplicate = yield* callTrigger({
          action: "ingest",
          taskId: armedTaskId,
          eventId: AutomationEventId.make("evt:mcp-1"),
          source: "ci.status",
          coalesceKey: "branch:main",
        });
        expect(duplicate).toEqual({
          taskId: armedTaskId,
          eventId: AutomationEventId.make("evt:mcp-1"),
          outcome: "DEDUPED",
        });

        const coalesced = yield* callTrigger({
          action: "ingest",
          taskId: armedTaskId,
          eventId: AutomationEventId.make("evt:mcp-2"),
          source: "ci.status",
          coalesceKey: "branch:main",
        });
        expect(coalesced).toEqual({
          taskId: armedTaskId,
          eventId: AutomationEventId.make("evt:mcp-2"),
          outcome: "COALESCED",
        });
        expect(enqueued).toHaveLength(1);

        const missed = yield* callTrigger({
          action: "evaluate_missed",
          taskId: armedTaskId,
          now: DateTime.formatIso(BASE_TIME),
          scheduledSlots: ["2026-06-01T11:55:00.000Z", "2026-06-01T11:58:00.000Z"],
          policy: {
            graceMs: 600_000,
            spreadMs: 10_000,
            coalescePolicy: "latest",
          },
        });
        expect(missed).toMatchObject({
          taskId: armedTaskId,
          coalescedCount: 2,
          selectedSlot: "2026-06-01T11:58:00.000Z",
        });

        const disabled = yield* callTrigger({
          action: "disable",
          taskId: armedTaskId,
          reason: "mcp operator pause",
        });
        expect(disabled).toEqual({
          taskId: armedTaskId,
          enabled: false,
          cancelledPendingCount: 1,
        });

        const afterDisable = yield* callTrigger({
          action: "ingest",
          taskId: armedTaskId,
          eventId: AutomationEventId.make("evt:mcp-3"),
          source: "ci.status",
        });
        expect(afterDisable).toMatchObject({ code: "capability_denied" });
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("t3_automation_memory reads, persists, and rejects >32KB overflows atomically", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
      const taskId = ScheduledTaskId.make("task:mcp-memory");
      yield* seedTask(taskId, true);

      const { callMemory } = yield* makeToolkitHarness();

      const empty = yield* callMemory({ taskId, action: "read" });
      expect(empty).toMatchObject({
        taskId,
        contentMd: "",
        byteLen: 0,
        maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
      });

      const saved = yield* callMemory({
        taskId,
        action: "write",
        contentMd: "# Checkpoints\n- Green\n",
      });
      expect(saved).toMatchObject({
        taskId,
        contentMd: "# Checkpoints\n- Green\n",
        byteLen: 22,
      });

      const overflow = yield* callMemory({
        taskId,
        action: "write",
        contentMd: "x".repeat(PHASE2_JOB_MEMORY_MAX_BYTES + 1),
      });
      expect(overflow).toMatchObject({ code: "invalid_request" });

      const preserved = yield* callMemory({ taskId });
      expect(preserved).toMatchObject({
        taskId,
        contentMd: "# Checkpoints\n- Green\n",
        byteLen: 22,
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "enforces read-only client access on automation mutations and full job memory reads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const taskId = ScheduledTaskId.make("task:mcp-readonly");
        yield* seedTask(taskId, true);

        const authorized = yield* makeToolkitHarness();
        yield* authorized.callMemory({
          taskId,
          action: "write",
          contentMd: "# Internal notes\n- confidential checkpoint\n",
        });

        const { callTrigger, callMemory } = yield* makeToolkitHarness({ readOnlyClient: true });

        expect(yield* callMemory({ taskId, action: "read" })).toMatchObject({
          code: "capability_denied",
        });
        expect(yield* callMemory({ taskId })).toMatchObject({
          code: "capability_denied",
        });

        const evalMissed = yield* callTrigger({
          action: "evaluate_missed",
          taskId,
          scheduledSlots: ["2026-06-01T11:58:00.000Z"],
          policy: { graceMs: 600_000, spreadMs: 0, coalescePolicy: "latest" },
        });
        expect(evalMissed).toMatchObject({
          taskId,
          coalescedCount: 1,
          selectedSlot: "2026-06-01T11:58:00.000Z",
        });

        expect(
          yield* callTrigger({
            action: "ingest",
            taskId,
            eventId: AutomationEventId.make("evt:ro-1"),
            source: "git.push",
          }),
        ).toMatchObject({ code: "capability_denied" });

        expect(yield* callMemory({ taskId, action: "write", contentMd: "denied" })).toMatchObject({
          code: "capability_denied",
        });
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "blocks restricted/plan threads and capped MCP clients from reading or mutating a full-access task",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const fullAccessTaskId = ScheduledTaskId.make("task:mcp-full-access");
        const autoTaskId = ScheduledTaskId.make("task:mcp-auto-access");
        yield* seedTask(fullAccessTaskId, true, {
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* seedTask(autoTaskId, true, {
          runtimeMode: "auto",
          interactionMode: "default",
        });

        const fullAccess = yield* makeToolkitHarness({
          callerModes: { runtimeMode: "full-access", interactionMode: "default" },
        });
        yield* fullAccess.callMemory({
          taskId: fullAccessTaskId,
          action: "write",
          contentMd: "# Privileged notes\n",
        });
        yield* fullAccess.callMemory({
          taskId: autoTaskId,
          action: "write",
          contentMd: "# Auto notes\n",
        });

        const restrictedCallers = [
          {
            label: "plan interaction caller",
            harnessOptions: {
              callerModes: {
                runtimeMode: "full-access" as const,
                interactionMode: "plan" as const,
              },
            },
            expectedCode: "interaction_mode_escalation_denied",
          },
          {
            label: "approval-required runtime caller",
            harnessOptions: {
              callerModes: {
                runtimeMode: "approval-required" as const,
                interactionMode: "default" as const,
              },
            },
            expectedCode: "runtime_mode_escalation_denied",
          },
          {
            label: "auto runtime caller",
            harnessOptions: {
              callerModes: { runtimeMode: "auto" as const, interactionMode: "default" as const },
            },
            expectedCode: "runtime_mode_escalation_denied",
          },
          {
            label: "capped MCP client",
            harnessOptions: {
              cappedClient: {
                sessionId: "client:capped",
                label: "Capped client",
                access: "auto" as const,
              },
            },
            expectedCode: "runtime_mode_escalation_denied",
          },
        ] as const;

        for (const [index, caller] of restrictedCallers.entries()) {
          const { enqueued, callTrigger, callMemory } = yield* makeToolkitHarness(
            caller.harnessOptions,
          );

          expect(
            yield* callTrigger({
              action: "ingest",
              taskId: fullAccessTaskId,
              eventId: AutomationEventId.make(`evt:denied-${index}`),
              source: "git.push",
            }),
          ).toMatchObject({ code: "capability_denied" });

          expect(
            yield* callTrigger({
              action: "disable",
              taskId: fullAccessTaskId,
              reason: `${caller.label} attempted disable`,
            }),
          ).toMatchObject({ code: "capability_denied" });

          expect(
            yield* callMemory({
              taskId: fullAccessTaskId,
              action: "write",
              contentMd: "poisoned instructions",
            }),
          ).toMatchObject({ code: caller.expectedCode });

          expect(yield* callMemory({ taskId: fullAccessTaskId, action: "read" })).toMatchObject({
            code: caller.expectedCode,
          });
          expect(yield* callMemory({ taskId: fullAccessTaskId })).toMatchObject({
            code: caller.expectedCode,
          });

          expect(enqueued).toHaveLength(0);
        }

        const taskRows = yield* sql<{ readonly enabled: number }>`
          SELECT enabled FROM scheduled_tasks WHERE task_id = ${fullAccessTaskId}
        `;
        expect(taskRows).toEqual([{ enabled: 1 }]);

        // A caller within the task's modes can still read and update its memory.
        const autoCaller = yield* makeToolkitHarness({
          callerModes: { runtimeMode: "auto", interactionMode: "default" },
        });
        expect(yield* autoCaller.callMemory({ taskId: autoTaskId, action: "read" })).toMatchObject({
          taskId: autoTaskId,
          contentMd: "# Auto notes\n",
        });

        // A full-access/default caller can still read and mutate the full-access task.
        expect(
          yield* fullAccess.callMemory({ taskId: fullAccessTaskId, action: "read" }),
        ).toMatchObject({
          taskId: fullAccessTaskId,
          contentMd: "# Privileged notes\n",
        });
        expect(
          yield* fullAccess.callTrigger({
            action: "ingest",
            taskId: fullAccessTaskId,
            eventId: AutomationEventId.make("evt:allowed-full"),
            source: "git.push",
          }),
        ).toMatchObject({ outcome: "ENQUEUED_SUPERVISED_TASK" });
        expect(fullAccess.enqueued).toHaveLength(1);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "denies linked callers, missing orchestration capability, and orphan tasks on t3_automation_memory read",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const sql = yield* SqlClient.SqlClient;
        const taskId = ScheduledTaskId.make("task:mcp-auth-extra");
        const orphanTaskId = ScheduledTaskId.make("task:mcp-orphan-memory");
        yield* seedTask(taskId, true);

        const authorized = yield* makeToolkitHarness();
        yield* authorized.callMemory({
          taskId,
          action: "write",
          contentMd: "# Secret task notes\n",
        });
        yield* sql`
          INSERT INTO phase2_job_memories (task_id, content_md, byte_len, updated_at)
          VALUES (${orphanTaskId}, ${"# Orphan notes"}, ${14}, ${DateTime.formatIso(BASE_TIME)})
        `;

        const linkedCaller = yield* makeToolkitHarness({
          cappedClient: {
            sessionId: "client:peer-link",
            label: "Linked peer",
            access: "full-access",
            linked: true,
          },
        });
        expect(yield* linkedCaller.callMemory({ taskId, action: "read" })).toMatchObject({
          code: "capability_denied",
        });

        const noCapability = yield* makeToolkitHarness({
          capabilities: new Set(),
        });
        expect(yield* noCapability.callMemory({ taskId, action: "read" })).toMatchObject({
          code: "capability_denied",
        });

        expect(
          yield* authorized.callMemory({ taskId: orphanTaskId, action: "read" }),
        ).toMatchObject({
          code: "task_not_found",
        });
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "preserves source and payloadSummary on ingest and exposes latestTriggerContext via t3_automation_memory read without mutating job memory",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
        const taskId = ScheduledTaskId.make("task:mcp-trigger-context");
        yield* seedTask(taskId, true);

        const { callTrigger, callMemory } = yield* makeToolkitHarness();

        const beforeMemory = yield* callMemory({ taskId, action: "read" });
        expect(beforeMemory).toEqual({
          taskId,
          contentMd: "",
          byteLen: 0,
          maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
          updatedAt: DateTime.formatIso(BASE_TIME),
        });

        const ingested = yield* callTrigger({
          action: "ingest",
          taskId,
          eventId: AutomationEventId.make("evt:ctx-1"),
          source: "github.pr",
          coalesceKey: "repo:pr:42",
          occurredAt: DateTime.formatIso(BASE_TIME),
          payloadSummary: "PR #42 opened: fix scheduler race",
        });
        expect(ingested).toEqual({
          taskId,
          eventId: AutomationEventId.make("evt:ctx-1"),
          outcome: "ENQUEUED_SUPERVISED_TASK",
        });

        const afterMemory = yield* callMemory({ taskId, action: "read" });
        expect(afterMemory).toMatchObject({
          taskId,
          contentMd: "",
          byteLen: 0,
          maxBytes: PHASE2_JOB_MEMORY_MAX_BYTES,
          latestTriggerContext: {
            eventId: AutomationEventId.make("evt:ctx-1"),
            source: "github.pr",
            coalesceKey: "repo:pr:42",
            occurredAt: DateTime.formatIso(BASE_TIME),
            payloadSummary: "PR #42 opened: fix scheduler race",
            recordedAt: DateTime.formatIso(BASE_TIME),
          },
        });
      }).pipe(
        Effect.provide(
          AutomationService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        ),
      ),
  );

  it.effect("refuses ingest when the calling thread is bound to the target task", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));
      const boundTaskId = ScheduledTaskId.make("task:mcp-self-bound");
      yield* seedTask(boundTaskId, true, { threadId: CALLER_THREAD_ID });

      const { enqueued, callTrigger, callMemory } = yield* makeToolkitHarness();

      const denied = yield* callTrigger({
        action: "ingest",
        taskId: boundTaskId,
        eventId: AutomationEventId.make("evt:self-1"),
        source: "self",
      });
      expect(denied).toMatchObject({ code: "capability_denied" });
      expect(enqueued).toHaveLength(0);

      expect(yield* callMemory({ taskId: boundTaskId, action: "read" })).toMatchObject({
        taskId: boundTaskId,
      });
      expect(
        yield* callTrigger({ action: "disable", taskId: boundTaskId, reason: "done" }),
      ).toMatchObject({ taskId: boundTaskId, enabled: false });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
