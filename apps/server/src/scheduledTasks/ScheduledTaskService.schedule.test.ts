import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type * as ProcessRunner from "../processRunner.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import {
  makeMessage,
  makeProviderThread,
  makeRun,
  makeThread,
} from "../../testkit/PersistenceFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect("keeps one queued occurrence of a recurring task while its bound thread is busy", () =>
  Effect.gen(function* () {
    const startIso = "2026-07-01T09:00:00.000Z";
    const startAt = DateTime.makeUnsafe(startIso);
    yield* TestClock.setTime(Date.parse(startIso));

    const threadId = ThreadId.make("thread:busy");
    const projectId = ProjectId.make("project-busy-thread");

    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const outcomeDuringLookup = yield* Ref.make(false);
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const sentNow: Array<RunId> = [];
    const sql = yield* SqlClient.SqlClient;
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    } as const;

    const serviceLayer = makeScheduledTaskServiceLayer({
      sql,
      adapters: [
        makeCapturingCodexAdapter(capturedTurns, {
          response: "ok",
          modelSelection,
          holdTurn: Effect.never,
        }),
      ],
      // Capture the poll pass so the test drives each due interval directly.
      scheduler: {
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      },
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () => Effect.succeed(false),
      }),
      decorateThreadManagement: (real) => ({
        ...real,
        steerQueuedRun: (input) =>
          real
            .steerQueuedRun(input)
            .pipe(
              Effect.tap((steered) =>
                steered ? Effect.sync(() => void sentNow.push(input.queuedRunId)) : Effect.void,
              ),
            ),
        getThreadRecords: (id, fields, filter) =>
          Effect.gen(function* () {
            if (
              fields.some((field) => field === "messages") &&
              (yield* Ref.get(outcomeDuringLookup))
            ) {
              yield* Ref.set(outcomeDuringLookup, false);
              yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
                last_run_error = 'Provider failed' WHERE task_id = 'scheduled-task:busy-thread'`;
            }
            return yield* real.getThreadRecords(id, fields, filter);
          }).pipe(Effect.orDie),
      }),
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;

      // Seed the bound thread and start a real running turn held open by the fake adapter.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:busy:thread"),
            type: "thread.created",
            threadId,
            occurredAt: startAt,
            payload: makeThread(threadId, startAt, { projectId }),
          },
        ],
      });
      yield* threadManagement.sendToThread({
        commandId: CommandId.make("command:seed-busy-turn"),
        projectId,
        threadId,
        messageId: MessageId.make("message:active"),
        text: "Working on task",
        attachments: [],
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        mode: "auto",
      });
      yield* effectWorker.drain();
      yield* threadManagement
        .streamStoredEventsFrom({
          threadId,
          afterSequence: 0,
          eventType: "provider-turn.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.runHead,
        );

      const input = yield* decodeUpsertInput({
        id: "scheduled-task:busy-thread",
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const createdFrom = { threadId: ThreadId.make("thread:scheduler") };
      const { task } = yield* service.upsert({ ...input, createdFrom });

      const runPoll = (taskId: ScheduledTaskId = task.id) =>
        Effect.gen(function* () {
          const before = (yield* service.list()).tasks.find((candidate) => candidate.id === taskId);
          yield* Effect.flatten(Ref.get(runDueWork));
          yield* service.subscribeList().pipe(
            Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === taskId)),
            Stream.filter(
              (current) =>
                current !== undefined &&
                current.lastRunStatus !== "running" &&
                (current.nextRunAt !== before?.nextRunAt ||
                  current.updatedAt !== before?.updatedAt),
            ),
            Stream.runHead,
          );
        });

      for (let interval = 0; interval < 3; interval++) {
        yield* TestClock.adjust("61 seconds");
        yield* runPoll();
        // Each late poll keeps the next occurrence on the task's minute cadence.
        expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(
          `2026-07-01T09:0${interval + 2}:00.000Z`,
        );
      }

      const queuedOccurrencesOf = (taskId: typeof task.id) =>
        threadManagement.getThreadRecords(threadId, ["runs", "messages"]).pipe(
          Effect.map(
            ({ runs, messages }) =>
              runs
                .filter((run) => run.status === "queued")
                .map((run) => messages.find((message) => message.id === run.userMessageId))
                .filter((message) => message?.scheduledTaskId === taskId).length,
          ),
        );
      const queuedOccurrences = queuedOccurrencesOf(task.id);
      expect(yield* queuedOccurrences).toBe(1);
      // Skipped intervals still move the schedule forward.
      const [listed] = (yield* service.list()).tasks;
      expect(Date.parse(listed?.nextRunAt ?? "")).toBeGreaterThan(
        Date.parse("2026-07-01T09:03:03.000Z"),
      );
      // Accepted is not delivered: the agent has not read the waiting copy.
      expect(listed?.lastRunQueued).toBe(true);

      // A steering task sends the waiting copy now instead of skipping or adding a second one.
      const { task: edited } = yield* service.upsert({ ...input, sendMode: "auto" });
      expect(edited.createdFrom).toEqual(createdFrom);
      yield* TestClock.adjust("61 seconds");
      yield* runPoll();
      expect(sentNow).toHaveLength(1);

      // Promotion removed the queued run while the unread steer is still in flight; the next
      // interval sees the unread steer and does not enqueue a second copy.
      yield* TestClock.adjust("61 seconds");
      yield* runPoll();
      const recordsAfterSteer = yield* threadManagement.getThreadRecords(threadId, ["messages"]);
      expect(
        recordsAfterSteer.messages.filter((message) => message.scheduledTaskId === task.id),
      ).toHaveLength(1);

      // The provider declines the steer and its message returns to a held queue.
      yield* effectWorker.drain();
      const declinedMessage = recordsAfterSteer.messages.find(
        (message) => message.scheduledTaskId === task.id,
      )!;
      const heldRunId = RunId.make("run:held-requeued");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:busy:steer-requeued"),
            type: "run.created",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: makeRun(threadId, heldRunId, yield* DateTime.now, {
              ordinal: 3,
              status: "queued",
              queuePosition: 1,
              queueHeld: true,
              userMessageId: declinedMessage.id,
            }),
          },
        ],
      });
      yield* service.upsert({ ...input, sendMode: "queue" });
      yield* TestClock.adjust("61 seconds");
      yield* runPoll();
      const [blocked] = (yield* service.list()).tasks;
      expect(blocked?.lastRunStatus).toBe("failed");
      expect(blocked?.lastRunError).toBe(
        "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.",
      );
      expect(yield* queuedOccurrences).toBe(1);

      // The prior run can finish while the poll is looking up its held occurrence.
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded', last_run_error = NULL
        WHERE task_id = ${task.id}`;
      yield* Ref.set(outcomeDuringLookup, true);
      yield* TestClock.adjust("61 seconds");
      yield* runPoll();
      const [raced] = (yield* service.list()).tasks;
      expect(raced?.lastRunStatus).toBe("failed");
      expect(raced?.lastRunError).toBe("Provider failed");
      expect(Date.parse(raced?.nextRunAt ?? "")).toBeGreaterThan(
        Date.parse(blocked?.nextRunAt ?? ""),
      );

      // Run now is an explicit request, so it still queues behind the held one.
      yield* service.runNow({ id: task.id });
      expect(yield* queuedOccurrences).toBe(2);

      // Once the queued copies start, the next interval sends again.
      const beforeStart = yield* threadManagement.getThreadRecords(threadId, ["runs"]);
      const queuedRuns = beforeStart.runs.filter((run) => run.status === "queued");
      const nowRunning = yield* DateTime.now;
      yield* eventSink.write({
        events: queuedRuns.map((run, index) => ({
          id: EventId.make(`seed:busy:start-queued:${index}`),
          type: "run.updated" as const,
          threadId,
          occurredAt: nowRunning,
          payload: { ...run, status: "running" as const, startedAt: nowRunning },
        })),
      });
      yield* TestClock.adjust("61 seconds");
      yield* runPoll();
      expect(yield* queuedOccurrences).toBe(1);
      const [resumed] = (yield* service.list()).tasks;
      expect(resumed?.lastRunStatus).toBe("succeeded");
      expect(resumed?.lastRunError).toBeNull();

      // A one-time task's only scheduled occurrence still sends behind a queued Run now.
      const { task: once } = yield* service.upsert(
        yield* decodeUpsertInput({
          id: "scheduled-task:busy-thread-once",
          title: "Check once",
          prompt: "Check once",
          enabled: true,
          schedule: {
            type: "once",
            runAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 60 })),
          },
          projectId,
          threadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      yield* service.runNow({ id: once.id });
      yield* TestClock.adjust("61 seconds");
      yield* runPoll(once.id);
      expect(yield* queuedOccurrencesOf(once.id)).toBe(2);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "idle polls still wake for tasks saved later, recorded due times, and beside far-future tasks",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const launched = yield* Deferred.make<string>();
      const serviceLayer = makeScheduledTaskServiceLayer({
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
          launch: (input) =>
            Deferred.succeed(launched, input.title).pipe(
              Effect.as(makeStubLaunchResult(ThreadId.make("thread-idle-poll"), input)),
            ),
        }),
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        // The first poll finds no tasks and remembers that nothing is due.
        yield* TestClock.adjust("6 seconds");
        // Its year-10000+ next run sorts first as text; it must not hide the task below.
        yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Far future",
            prompt: "Review the open pull requests.",
            enabled: true,
            schedule: { type: "interval", everyMs: 3e14 },
            projectId: "project-idle-poll",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        const created = yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Idle poll",
            prompt: "Review the open pull requests.",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId: "project-idle-poll",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        // This poll records the new task's due time; the later ones must still fire it.
        yield* TestClock.adjust("6 seconds");
        yield* TestClock.adjust("60 seconds");
        expect(yield* Deferred.await(launched)).toBe(created.task.title);
      }).pipe(Effect.provide(serviceLayer));
    }),
);

it.effect("a fixed-time slot missed while the server was off shows on the task", () =>
  Effect.gen(function* () {
    const at = (hour: number, minute = 0, day = 1) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day, hour, minute, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    yield* TestClock.setTime(DateTime.toEpochMillis(at(8)));
    const launches = yield* Ref.make(0);
    const sql = yield* SqlClient.SqlClient;
    const withServer = <A, E>(
      effect: Effect.Effect<A, E, ScheduledTaskService.ScheduledTaskService>,
    ) =>
      effect.pipe(
        Effect.provide(
          Layer.fresh(
            makeScheduledTaskServiceLayer({
              sql,
              decorateLaunch: (real) => ({
                ...real,
                isNonGitProject: () => Effect.succeed(false),
                launch: (input) =>
                  Ref.update(launches, (count) => count + 1).pipe(
                    Effect.as(makeStubLaunchResult(ThreadId.make("thread-missed-slot"), input)),
                  ),
              }),
            }),
          ),
        ),
      );

    const taskId = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Morning bookkeeping",
            prompt: "Update yesterday's notes.",
            enabled: true,
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            projectId: "project-missed-slot",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        yield* service.runNow({ id: task.id });
        return task.id;
      }),
    );

    // The server is off across the 09:00 slot and comes back at 09:30.
    yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 30)));
    const [listed] = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("6 seconds");
        return (yield* service.list()).tasks;
      }),
    );

    expect(listed?.id).toBe(taskId);
    expect(yield* Ref.get(launches)).toBe(1);
    expect(listed?.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 2))));
    // The skipped slot must not read as the earlier manual run's clean success.
    expect({ status: listed?.lastRunStatus, error: listed?.lastRunError }).not.toEqual({
      status: "succeeded",
      error: null,
    });

    // Off again across the next slot, it comes back five minutes into the one after: that one runs.
    yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 5, 3)));
    const [later] = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("6 seconds");
        return (yield* service.list()).tasks;
      }),
    );

    expect(yield* Ref.get(launches)).toBe(2);
    expect(later?.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 4))));

    // It stops during that run and stays off across the next slot. Five minutes into the one
    // after, that one runs too.
    yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running'`;
    yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 5, 5)));
    const [recovered] = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("6 seconds");
        return (yield* service.list()).tasks;
      }),
    );

    expect(yield* Ref.get(launches)).toBe(3);
    expect(recovered?.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 6))));

    // The slot was saved an hour's zone to the east, so its 09:00 is 08:00 here. The day still
    // gets one run, at 09:00 here.
    yield* sql`UPDATE scheduled_tasks SET next_run_at = ${DateTime.formatIso(DateTime.toUtc(at(8, 0, 6)))}`;
    const pollAt = (time: DateTime.Zoned) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(time));
        return yield* withServer(
          Effect.gen(function* () {
            const service = yield* ScheduledTaskService.ScheduledTaskService;
            yield* TestClock.adjust("6 seconds");
            return (yield* service.list()).tasks[0]?.nextRunAt;
          }),
        );
      });
    expect(yield* pollAt(at(8, 0, 6))).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 6))));
    expect(yield* Ref.get(launches)).toBe(3);
    expect(yield* pollAt(at(9, 0, 6))).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 7))));
    expect(yield* Ref.get(launches)).toBe(4);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "holds a fresh-session occurrence while the previous one awaits its background work",
  () =>
    Effect.gen(function* () {
      const startIso = "2026-07-01T09:00:00.000Z";
      const startAt = DateTime.makeUnsafe(startIso);
      yield* TestClock.setTime(Date.parse(startIso));

      const taskId = ScheduledTaskId.make("scheduled-task:awaiting");
      const projectId = ProjectId.make("project-awaiting");
      const threadId = ThreadId.make("thread:awaiting");
      const previousRunId = RunId.make("run:previous");
      const previousMessageId = MessageId.make("message:previous");
      const providerThreadId = ProviderThreadId.make("provider-thread:previous");

      const sends = yield* Ref.make(0);
      const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const serviceLayer = makeScheduledTaskServiceLayer({
        scheduler: {
          register: (name, work) =>
            name !== "scheduled-tasks"
              ? Effect.void
              : Effect.context<Effect.Services<typeof work>>().pipe(
                  Effect.flatMap((context) =>
                    Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                  ),
                ),
        },
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
        }),
        decorateThreadManagement: (real) => ({
          ...real,
          sendToThread: (input) =>
            Ref.update(sends, (count) => count + 1).pipe(Effect.andThen(real.sendToThread(input))),
        }),
      });

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Seed the previous occurrence that ended its turn while awaiting a running background command.
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const claudeModel = { instanceId: claudeInstanceId, model: "claude-haiku-4-5" };
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:awaiting:thread"),
              type: "thread.created",
              threadId,
              occurredAt: startAt,
              payload: makeThread(threadId, startAt, {
                projectId,
                providerInstanceId: claudeInstanceId,
                modelSelection: claudeModel,
                activeProviderThreadId: providerThreadId,
              }),
            },
            {
              id: EventId.make("seed:awaiting:provider-thread"),
              type: "provider-thread.updated",
              threadId,
              occurredAt: startAt,
              payload: makeProviderThread(threadId, providerThreadId, startAt, {
                driver: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: claudeInstanceId,
                status: "idle",
                pendingBackgroundTasks: [
                  {
                    kind: "command",
                    taskId: "bg-1",
                    runId: previousRunId,
                    awaited: true,
                  },
                ],
              }),
            },
            {
              id: EventId.make("seed:awaiting:run"),
              type: "run.created",
              threadId,
              occurredAt: startAt,
              payload: makeRun(threadId, previousRunId, startAt, {
                status: "completed",
                providerInstanceId: claudeInstanceId,
                modelSelection: claudeModel,
                providerThreadId,
                userMessageId: previousMessageId,
              }),
            },
            {
              id: EventId.make("seed:awaiting:message"),
              type: "message.updated",
              threadId,
              occurredAt: startAt,
              payload: makeMessage(threadId, previousMessageId, startAt, {
                runId: previousRunId,
                role: "user",
                text: "Run the check",
                scheduledTaskId: taskId,
              }),
            },
          ],
        });

        yield* service.upsert(
          yield* decodeUpsertInput({
            id: taskId,
            title: "Run the check",
            prompt: "Run the check",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId,
            threadId,
            threadMode: "fresh_session",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );

        yield* TestClock.adjust("61 seconds");
        yield* Effect.flatten(Ref.get(runDueWork));

        expect(yield* Ref.get(sends)).toBe(0);
      }).pipe(Effect.provide(serviceLayer));
    }),
);

it.effect("a dispatch that never returns does not stop other due tasks", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const launched = yield* Ref.make<ReadonlyArray<string>>([]);
    const serviceLayer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: (input) =>
          Ref.update(launched, (titles) => [...titles, input.title]).pipe(
            Effect.andThen(
              input.title === "Hangs"
                ? Effect.never
                : Effect.succeed(
                    makeStubLaunchResult(ThreadId.make(`thread-${input.title}`), input),
                  ),
            ),
          ),
        isNonGitProject: () => Effect.succeed(false),
      }),
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const upsert = (title: string) =>
        decodeUpsertInput({
          title,
          prompt: "Review the open pull requests.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: "project-hung-dispatch",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(Effect.flatMap(service.upsert));
      yield* upsert("Hangs");
      yield* TestClock.adjust("1 second");
      yield* upsert("Healthy");
      // Both are due within one tick; the first one's launch never returns.
      for (let minute = 0; minute < 5; minute++) yield* TestClock.adjust("61 seconds");
      expect(yield* Ref.get(launched)).toContain("Healthy");
    }).pipe(Effect.provide(serviceLayer));
  }),
);

it.effect(
  "persists opt-in missedRunPolicy across upsert/list, preserves omission on unrelated edits, allows explicit clear, and runs normal due slots on time",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const launched = yield* Deferred.make<string>();
      const serviceLayer = makeScheduledTaskServiceLayer({
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
          launch: (input) =>
            Deferred.succeed(launched, input.title).pipe(
              Effect.as(makeStubLaunchResult(ThreadId.make("thread-policy-normal"), input)),
            ),
        }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const policy = {
          graceMs: 600_000,
          spreadMs: 25_000,
          coalescePolicy: "skip" as const,
        };
        const projectId = ProjectId.make("project-missed-policy-crud");
        const baseFields = {
          prompt: "Check deployment health.",
          enabled: true,
          projectId,
          workspaceStrategy: { type: "root" as const },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
        };

        const { task: optedIn } = yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseFields,
            id: "scheduled-task:policy-interval",
            title: "Opted-in interval",
            schedule: { type: "interval", everyMs: 60_000, missedRunPolicy: policy },
          }),
        );
        const { task: fixedTask } = yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseFields,
            id: "scheduled-task:policy-fixed",
            title: "Opted-in fixed",
            schedule: { type: "fixed_time", timeOfDay: "09:30", missedRunPolicy: policy },
          }),
        );
        const { task: onceTask } = yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseFields,
            id: "scheduled-task:policy-once",
            title: "Opted-in once",
            schedule: {
              type: "once",
              runAt: "2026-07-01T10:00:00.000Z",
              missedRunPolicy: policy,
            },
          }),
        );
        const { task: ordinary } = yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseFields,
            id: "scheduled-task:policy-ordinary",
            title: "Ordinary interval",
            schedule: { type: "interval", everyMs: 120_000 },
          }),
        );

        const listed = (yield* service.list()).tasks;
        expect(listed.find((t) => t.id === optedIn.id)?.schedule).toEqual({
          type: "interval",
          everyMs: 60_000,
          missedRunPolicy: policy,
        });
        expect(listed.find((t) => t.id === fixedTask.id)?.schedule).toEqual({
          type: "fixed_time",
          timeOfDay: "09:30",
          missedRunPolicy: policy,
        });
        expect(listed.find((t) => t.id === onceTask.id)?.schedule).toEqual({
          type: "once",
          runAt: "2026-07-01T10:00:00.000Z",
          missedRunPolicy: policy,
        });
        const listedOrdinary = listed.find((t) => t.id === ordinary.id);
        expect(listedOrdinary?.schedule).toEqual({ type: "interval", everyMs: 120_000 });
        expect("missedRunPolicy" in (listedOrdinary?.schedule ?? {})).toBe(false);

        // Older clients omit missedRunPolicy on unrelated edits; the stored policy and cadence stay.
        const { task: edited } = yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseFields,
            id: optedIn.id,
            title: "Opted-in interval renamed",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );
        expect(edited.schedule).toEqual({
          type: "interval",
          everyMs: 60_000,
          missedRunPolicy: policy,
        });
        expect(edited.nextRunAt).toBe(optedIn.nextRunAt);

        // A normal on-time tick still executes despite coalescePolicy: "skip" and spreadMs > 0.
        yield* TestClock.adjust("61 seconds");
        expect(yield* Deferred.await(launched)).toBe("Opted-in interval renamed");
        const settled = yield* service.findSettled(optedIn.id);
        expect(settled?.runCount).toBe(1);
        expect(settled?.nextRunAt).toBe("2026-07-01T09:02:00.000Z");

        // Passing null explicitly clears missedRunPolicy.
        const { task: cleared } = yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseFields,
            id: optedIn.id,
            title: "Opted-in interval cleared",
            schedule: { type: "interval", everyMs: 60_000, missedRunPolicy: null },
          }),
        );
        expect(cleared.schedule).toEqual({ type: "interval", everyMs: 60_000 });
        expect("missedRunPolicy" in cleared.schedule).toBe(false);
        const afterClear = (yield* service.list()).tasks.find((t) => t.id === optedIn.id);
        expect(afterClear?.schedule).toEqual({ type: "interval", everyMs: 60_000 });
        expect("missedRunPolicy" in (afterClear?.schedule ?? {})).toBe(false);
      }).pipe(Effect.provide(serviceLayer));
    }),
);

it.effect(
  "coalesces five missed intervals per missedRunPolicy through the registered scheduler, preserves cadence and receipts, and moves skip/expired to future",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const launches = yield* Ref.make<
        ReadonlyArray<{ readonly title: string; readonly commandId: string }>
      >([]);
      const latestLaunched = yield* Deferred.make<void>();
      const runOnceLaunched = yield* Deferred.make<void>();
      const ordinaryLaunched = yield* Deferred.make<void>();
      const spreadLaunched = yield* Deferred.make<void>();

      const withServer = <A, E>(
        effect: Effect.Effect<A, E, ScheduledTaskService.ScheduledTaskService>,
      ) =>
        effect.pipe(
          Effect.provide(
            Layer.fresh(
              makeScheduledTaskServiceLayer({
                sql,
                decorateLaunch: (real) => ({
                  ...real,
                  isNonGitProject: () => Effect.succeed(false),
                  launch: (input) =>
                    Ref.update(launches, (items) => [
                      ...items,
                      { title: input.title, commandId: input.commandId },
                    ]).pipe(
                      Effect.tap(() =>
                        input.title === "Missed latest"
                          ? Deferred.succeed(latestLaunched, undefined)
                          : input.title === "Missed run_once"
                            ? Deferred.succeed(runOnceLaunched, undefined)
                            : input.title === "Ordinary interval"
                              ? Deferred.succeed(ordinaryLaunched, undefined)
                              : input.title === "Missed spread"
                                ? Deferred.succeed(spreadLaunched, undefined)
                                : Effect.void,
                      ),
                      Effect.as(
                        makeStubLaunchResult(ThreadId.make(`thread-${input.title}`), input),
                      ),
                    ),
                }),
              }),
            ),
          ),
        );

      const latestId = ScheduledTaskId.make("scheduled-task:missed-latest");
      const runOnceId = ScheduledTaskId.make("scheduled-task:missed-run-once");
      // Deterministic FNV-1a spreadDelayMs for this id with spreadMs=25_000 is 21_624ms.
      const spreadId = ScheduledTaskId.make("scheduled-task:missed-spread-2");
      const skipId = ScheduledTaskId.make("scheduled-task:missed-skip");
      const expiredIntervalId = ScheduledTaskId.make("scheduled-task:missed-expired-interval");
      const expiredOnceId = ScheduledTaskId.make("scheduled-task:missed-expired-once");
      const ordinaryId = ScheduledTaskId.make("scheduled-task:missed-ordinary");

      yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const projectId = ProjectId.make("project-five-missed");
          const base = {
            prompt: "Run scheduled check.",
            enabled: true,
            projectId,
            workspaceStrategy: { type: "root" as const },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };

          for (const entry of [
            {
              id: latestId,
              title: "Missed latest",
              schedule: {
                type: "interval",
                everyMs: 60_000,
                missedRunPolicy: { graceMs: 600_000, spreadMs: 0, coalescePolicy: "latest" },
              },
            },
            {
              id: runOnceId,
              title: "Missed run_once",
              schedule: {
                type: "interval",
                everyMs: 60_000,
                missedRunPolicy: { graceMs: 600_000, spreadMs: 0, coalescePolicy: "run_once" },
              },
            },
            {
              id: spreadId,
              title: "Missed spread",
              schedule: {
                type: "interval",
                everyMs: 60_000,
                // The 21.624s wait fits at +30s. Later ticks must not charge it again.
                missedRunPolicy: { graceMs: 55_000, spreadMs: 25_000, coalescePolicy: "latest" },
              },
            },
            {
              id: skipId,
              title: "Missed skip",
              schedule: {
                type: "interval",
                everyMs: 60_000,
                missedRunPolicy: { graceMs: 600_000, spreadMs: 0, coalescePolicy: "skip" },
              },
            },
            {
              id: expiredIntervalId,
              title: "Missed expired interval",
              schedule: {
                type: "interval",
                everyMs: 60_000,
                missedRunPolicy: { graceMs: 10_000, spreadMs: 0, coalescePolicy: "latest" },
              },
            },
            {
              id: expiredOnceId,
              title: "Missed expired once",
              schedule: {
                type: "once",
                runAt: "2026-07-01T09:01:00.000Z",
                missedRunPolicy: { graceMs: 60_000, spreadMs: 0, coalescePolicy: "latest" },
              },
            },
            {
              id: ordinaryId,
              title: "Ordinary interval",
              schedule: { type: "interval", everyMs: 60_000 },
            },
          ]) {
            yield* service.upsert(yield* decodeUpsertInput({ ...base, ...entry }));
          }
        }),
      );

      // Server is off across five missed 1-minute slots: 09:01, 09:02, 09:03, 09:04, 09:05.
      yield* TestClock.setTime(Date.parse("2026-07-01T09:05:30.000Z"));
      const afterRestart = yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          yield* Effect.all([
            Deferred.await(latestLaunched),
            Deferred.await(runOnceLaunched),
            Deferred.await(ordinaryLaunched),
            service.subscribeList().pipe(
              Stream.filter(({ tasks }) => {
                const byId = new Map(tasks.map((t) => [t.id, t]));
                return (
                  byId.get(skipId)?.nextRunAt !== "2026-07-01T09:01:00.000Z" &&
                  byId.get(expiredIntervalId)?.nextRunAt !== "2026-07-01T09:01:00.000Z" &&
                  byId.get(expiredOnceId)?.nextRunAt === null
                );
              }),
              Stream.runHead,
            ),
          ]);

          // Advance one 5s scheduler tick before spreadDelayMs (21.624s) elapses.
          yield* TestClock.adjust("5 seconds");
          const beforeSpreadLaunches = yield* Ref.get(launches);
          expect(
            beforeSpreadLaunches.filter((item) => item.title === "Missed spread"),
          ).toHaveLength(0);
          expect(
            beforeSpreadLaunches.filter((item) => item.title === "Missed latest"),
          ).toHaveLength(1);
          expect(
            beforeSpreadLaunches.filter((item) => item.title === "Missed run_once"),
          ).toHaveLength(1);
          expect(
            beforeSpreadLaunches.filter((item) => item.title === "Ordinary interval"),
          ).toHaveLength(1);
          expect(beforeSpreadLaunches.filter((item) => item.title === "Missed skip")).toHaveLength(
            0,
          );
          expect(
            beforeSpreadLaunches.filter((item) => item.title === "Missed expired interval"),
          ).toHaveLength(0);
          expect(
            beforeSpreadLaunches.filter((item) => item.title === "Missed expired once"),
          ).toHaveLength(0);

          yield* TestClock.adjust("10 seconds");
          expect((yield* service.findSettled(spreadId))?.nextRunAt).toBe(
            "2026-07-01T09:01:00.000Z",
          );
          // Advance past spreadDelayMs while staying before the 09:06:00Z slot.
          yield* TestClock.adjust("14 seconds");
          yield* Deferred.await(spreadLaunched);

          const [latest, runOnce, spread, skipped, expiredInterval, expiredOnce, ordinary] =
            yield* Effect.all([
              service.findSettled(latestId),
              service.findSettled(runOnceId),
              service.findSettled(spreadId),
              service.findSettled(skipId),
              service.findSettled(expiredIntervalId),
              service.findSettled(expiredOnceId),
              service.findSettled(ordinaryId),
            ]);
          return {
            latest,
            runOnce,
            spread,
            skipped,
            expiredInterval,
            expiredOnce,
            ordinary,
            finalLaunches: yield* Ref.get(launches),
          };
        }),
      );

      expect(
        afterRestart.finalLaunches.filter((item) => item.title === "Missed latest"),
      ).toHaveLength(1);
      expect(
        afterRestart.finalLaunches.filter((item) => item.title === "Missed run_once"),
      ).toHaveLength(1);
      expect(
        afterRestart.finalLaunches.filter((item) => item.title === "Missed spread"),
      ).toHaveLength(1);
      expect(
        afterRestart.finalLaunches.filter((item) => item.title === "Ordinary interval"),
      ).toHaveLength(1);
      expect(
        afterRestart.finalLaunches.filter((item) => item.title === "Missed skip"),
      ).toHaveLength(0);
      expect(
        afterRestart.finalLaunches.filter((item) => item.title === "Missed expired interval"),
      ).toHaveLength(0);
      expect(
        afterRestart.finalLaunches.filter((item) => item.title === "Missed expired once"),
      ).toHaveLength(0);

      for (const launch of afterRestart.finalLaunches) {
        expect(launch.commandId.endsWith(":scheduled")).toBe(true);
      }

      // Cadence stays aligned to :00 and skip/expired rows advance instead of staying stuck.
      expect(afterRestart.latest?.nextRunAt).toBe("2026-07-01T09:06:00.000Z");
      expect(afterRestart.runOnce?.nextRunAt).toBe("2026-07-01T09:06:00.000Z");
      expect(afterRestart.spread?.nextRunAt).toBe("2026-07-01T09:06:00.000Z");
      expect(afterRestart.skipped?.nextRunAt).toBe("2026-07-01T09:06:00.000Z");
      expect(afterRestart.skipped?.runCount).toBe(0);
      expect(afterRestart.expiredInterval?.nextRunAt).toBe("2026-07-01T09:06:00.000Z");
      expect(afterRestart.expiredInterval?.runCount).toBe(0);
      expect(afterRestart.expiredOnce?.nextRunAt).toBeNull();
      expect(afterRestart.expiredOnce?.runCount).toBe(0);
      expect(afterRestart.ordinary?.nextRunAt).toBe("2026-07-01T09:06:00.000Z");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "cancels pending spread dispatch on disable or edit during spread without double fire",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const launches = yield* Ref.make<ReadonlyArray<string>>([]);
      const controlLaunched = yield* Deferred.make<void>();

      const withServer = <A, E>(
        effect: Effect.Effect<A, E, ScheduledTaskService.ScheduledTaskService>,
      ) =>
        effect.pipe(
          Effect.provide(
            Layer.fresh(
              makeScheduledTaskServiceLayer({
                sql,
                decorateLaunch: (real) => ({
                  ...real,
                  isNonGitProject: () => Effect.succeed(false),
                  launch: (input) =>
                    Ref.update(launches, (items) => [...items, input.title]).pipe(
                      Effect.tap(() =>
                        input.title === "Spread control"
                          ? Deferred.succeed(controlLaunched, undefined)
                          : Effect.void,
                      ),
                      Effect.as(
                        makeStubLaunchResult(ThreadId.make(`thread-${input.title}`), input),
                      ),
                    ),
                }),
              }),
            ),
          ),
        );

      // All four ids have deterministic spreadDelayMs in [13.8s, 21.7s] for spreadMs=25_000.
      const disableId = ScheduledTaskId.make("scheduled-task:spread-disable-4");
      const editScheduleId = ScheduledTaskId.make("scheduled-task:spread-edit-6");
      const editSkipId = ScheduledTaskId.make("scheduled-task:spread-skip-3");
      const controlId = ScheduledTaskId.make("scheduled-task:spread-control-6");
      const projectId = ProjectId.make("project-spread-cancel");
      const spreadPolicy = {
        graceMs: 600_000,
        spreadMs: 25_000,
        coalescePolicy: "latest" as const,
      };
      const base = {
        prompt: "Run spread check.",
        enabled: true,
        projectId,
        workspaceStrategy: { type: "root" as const },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };

      yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          for (const entry of [
            { id: disableId, title: "Spread disable" },
            { id: editScheduleId, title: "Spread edit schedule" },
            { id: editSkipId, title: "Spread edit skip" },
            { id: controlId, title: "Spread control" },
          ]) {
            yield* service.upsert(
              yield* decodeUpsertInput({
                ...base,
                ...entry,
                schedule: { type: "interval", everyMs: 60_000, missedRunPolicy: spreadPolicy },
              }),
            );
          }
        }),
      );

      yield* TestClock.setTime(Date.parse("2026-07-01T09:05:30.000Z"));
      const outcome = yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          yield* TestClock.adjust("5 seconds");
          expect(yield* Ref.get(launches)).toEqual([]);

          yield* service.setEnabled({ id: disableId, enabled: false });
          yield* service.upsert(
            yield* decodeUpsertInput({
              ...base,
              id: editScheduleId,
              title: "Spread edit schedule",
              schedule: { type: "interval", everyMs: 120_000, missedRunPolicy: spreadPolicy },
            }),
          );
          yield* service.upsert(
            yield* decodeUpsertInput({
              ...base,
              id: editSkipId,
              title: "Spread edit skip",
              schedule: {
                type: "interval",
                everyMs: 60_000,
                missedRunPolicy: { ...spreadPolicy, coalescePolicy: "skip" },
              },
            }),
          );

          yield* TestClock.adjust("24 seconds");
          yield* Deferred.await(controlLaunched);
          yield* service.subscribeList().pipe(
            Stream.filter(
              ({ tasks }) =>
                tasks.find((t) => t.id === editSkipId)?.nextRunAt === "2026-07-01T09:06:00.000Z",
            ),
            Stream.runHead,
          );

          const [disabled, editedSchedule, editedSkip, control] = yield* Effect.all([
            service.findSettled(disableId),
            service.findSettled(editScheduleId),
            service.findSettled(editSkipId),
            service.findSettled(controlId),
          ]);
          return { disabled, editedSchedule, editedSkip, control };
        }),
      );

      expect(yield* Ref.get(launches)).toEqual(["Spread control"]);
      expect(outcome.disabled?.enabled).toBe(false);
      expect(outcome.disabled?.nextRunAt).toBeNull();
      expect(Date.parse(outcome.editedSchedule?.nextRunAt ?? "")).toBeGreaterThan(
        Date.parse("2026-07-01T09:06:00.000Z"),
      );
      expect(outcome.editedSkip?.nextRunAt).toBe("2026-07-01T09:06:00.000Z");
      expect(outcome.control?.runCount).toBe(1);
      expect(outcome.control?.nextRunAt).toBe("2026-07-01T09:06:00.000Z");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const processRunOutput = (code: number): ProcessRunner.ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

it.effect(
  "transfers live delayed missed-run launches out of missedRunTimers so edit or runNow cannot interrupt them or double-launch",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const launches = yield* Ref.make<
        ReadonlyArray<{ readonly title: string; readonly commandId: string }>
      >([]);
      const interrupted = yield* Ref.make<ReadonlyArray<string>>([]);
      const editStarted = yield* Deferred.make<void>();
      const editRelease = yield* Deferred.make<void>();
      const runNowStarted = yield* Deferred.make<void>();
      const runNowRelease = yield* Deferred.make<void>();
      const gateStarted = yield* Deferred.make<void>();
      const gateRelease = yield* Deferred.make<void>();

      const withServer = <A, E>(
        effect: Effect.Effect<A, E, ScheduledTaskService.ScheduledTaskService>,
      ) =>
        effect.pipe(
          Effect.provide(
            Layer.fresh(
              makeScheduledTaskServiceLayer({
                sql,
                processRunner: {
                  run: () =>
                    Deferred.succeed(gateStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(gateRelease)),
                      Effect.as(processRunOutput(0)),
                    ),
                },
                decorateLaunch: (real) => ({
                  ...real,
                  isNonGitProject: () => Effect.succeed(false),
                  launch: (input) =>
                    Ref.update(launches, (items) => [
                      ...items,
                      { title: input.title, commandId: input.commandId },
                    ]).pipe(
                      Effect.andThen(
                        input.title === "Spread live edit"
                          ? Deferred.succeed(editStarted, undefined).pipe(
                              Effect.andThen(Deferred.await(editRelease)),
                              Effect.onInterrupt(() =>
                                Ref.update(interrupted, (items) => [...items, input.title]),
                              ),
                            )
                          : input.title === "Spread live runNow"
                            ? Deferred.succeed(runNowStarted, undefined).pipe(
                                Effect.andThen(Deferred.await(runNowRelease)),
                                Effect.onInterrupt(() =>
                                  Ref.update(interrupted, (items) => [...items, input.title]),
                                ),
                              )
                            : Effect.void,
                      ),
                      Effect.as(
                        makeStubLaunchResult(ThreadId.make(`thread-${input.title}`), input),
                      ),
                    ),
                }),
              }),
            ),
          ),
        );

      // Deterministic FNV-1a spreadDelayMs for spreadMs=25_000:
      // gateEditId=5_070ms, runNowLiveId=14_752ms, editLiveId=16_700ms, sleepingRunNowId=21_624ms.
      const editLiveId = ScheduledTaskId.make("scheduled-task:spread-live-1");
      const runNowLiveId = ScheduledTaskId.make("scheduled-task:spread-live-2");
      const sleepingRunNowId = ScheduledTaskId.make("scheduled-task:missed-spread-2");
      const gateEditId = ScheduledTaskId.make("scheduled-task:spread-grace-2");
      const projectId = ProjectId.make("project-spread-live-handoff");
      const spreadPolicy = {
        graceMs: 600_000,
        spreadMs: 25_000,
        coalescePolicy: "latest" as const,
      };
      const base = {
        prompt: "Run spread handoff check.",
        enabled: true,
        projectId,
        workspaceStrategy: { type: "root" as const },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };

      yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          for (const entry of [
            { id: editLiveId, title: "Spread live edit" },
            { id: runNowLiveId, title: "Spread live runNow" },
            { id: sleepingRunNowId, title: "Spread sleeping runNow" },
            {
              id: gateEditId,
              title: "Spread gate edit",
              gateScript: "test -f ready",
              workspaceStrategy: { type: "existing_worktree" as const, worktreePath: "/repo" },
            },
          ]) {
            yield* service.upsert(
              yield* decodeUpsertInput({
                ...base,
                ...entry,
                schedule: { type: "interval", everyMs: 60_000, missedRunPolicy: spreadPolicy },
              }),
            );
          }
        }),
      );

      yield* TestClock.setTime(Date.parse("2026-07-01T09:05:30.000Z"));
      const outcome = yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;

          // Cancel a still-sleeping timer via runNow; only the manual run should fire.
          yield* TestClock.adjust("4 seconds");
          yield* service.runNow({ id: sleepingRunNowId });

          // Let gateEditId wake and enter its gate, then change its policy to skip before launch.
          yield* TestClock.adjust("2 seconds");
          yield* Deferred.await(gateStarted);
          yield* service.upsert(
            yield* decodeUpsertInput({
              ...base,
              id: gateEditId,
              title: "Spread gate edit",
              gateScript: "test -f ready",
              workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
              schedule: {
                type: "interval",
                everyMs: 60_000,
                missedRunPolicy: { ...spreadPolicy, coalescePolicy: "skip" },
              },
            }),
          );
          yield* Deferred.succeed(gateRelease, undefined);

          // Let editLiveId and runNowLiveId wake and enter launch, staying in flight.
          yield* TestClock.adjust("14 seconds");
          yield* Deferred.await(runNowStarted);
          yield* Deferred.await(editStarted);

          // Editing an in-flight delayed launch must not interrupt it.
          yield* service.upsert(
            yield* decodeUpsertInput({
              ...base,
              id: editLiveId,
              title: "Spread live edit renamed",
              schedule: { type: "interval", everyMs: 60_000, missedRunPolicy: spreadPolicy },
            }),
          );

          // runNow against an in-flight delayed launch must reject instead of interrupting and duplicating.
          const conflict = yield* service.runNow({ id: runNowLiveId }).pipe(Effect.flip);
          expect(conflict.message).toBe("Schedule task is already running.");
          expect(yield* Ref.get(interrupted)).toEqual([]);

          yield* Deferred.succeed(editRelease, undefined);
          yield* Deferred.succeed(runNowRelease, undefined);

          // Advance past sleepingRunNowId's canceled timer while staying before 09:06:00Z.
          yield* TestClock.adjust("5 seconds");
          yield* service.subscribeList().pipe(
            Stream.filter(
              ({ tasks }) =>
                tasks.find((task) => task.id === gateEditId)?.nextRunAt ===
                "2026-07-01T09:06:00.000Z",
            ),
            Stream.runHead,
          );

          const [editLive, runNowLive, sleepingRunNow, gateEdit] = yield* Effect.all([
            service.findSettled(editLiveId),
            service.findSettled(runNowLiveId),
            service.findSettled(sleepingRunNowId),
            service.findSettled(gateEditId),
          ]);
          return { editLive, runNowLive, sleepingRunNow, gateEdit };
        }),
      );

      const finalLaunches = yield* Ref.get(launches);
      expect(yield* Ref.get(interrupted)).toEqual([]);
      expect(finalLaunches.filter((item) => item.title === "Spread live edit")).toHaveLength(1);
      expect(
        finalLaunches
          .find((item) => item.title === "Spread live edit")
          ?.commandId.endsWith(":scheduled"),
      ).toBe(true);
      expect(finalLaunches.filter((item) => item.title === "Spread live runNow")).toHaveLength(1);
      expect(
        finalLaunches
          .find((item) => item.title === "Spread live runNow")
          ?.commandId.endsWith(":scheduled"),
      ).toBe(true);
      expect(finalLaunches.filter((item) => item.title === "Spread sleeping runNow")).toHaveLength(
        1,
      );
      expect(
        finalLaunches
          .find((item) => item.title === "Spread sleeping runNow")
          ?.commandId.endsWith(":manual"),
      ).toBe(true);
      expect(finalLaunches.filter((item) => item.title === "Spread gate edit")).toHaveLength(0);

      expect(outcome.editLive?.title).toBe("Spread live edit renamed");
      expect(outcome.editLive?.runCount).toBe(1);
      expect(outcome.editLive?.lastRunStatus).toBe("succeeded");
      expect(outcome.editLive?.nextRunAt).toBe("2026-07-01T09:06:00.000Z");
      expect(outcome.runNowLive?.runCount).toBe(1);
      expect(outcome.runNowLive?.lastRunStatus).toBe("succeeded");
      expect(outcome.runNowLive?.nextRunAt).toBe("2026-07-01T09:06:00.000Z");
      expect(outcome.sleepingRunNow?.runCount).toBe(1);
      expect(outcome.sleepingRunNow?.lastRunStatus).toBe("succeeded");
      expect(outcome.gateEdit?.runCount).toBe(0);
      expect(outcome.gateEdit?.nextRunAt).toBe("2026-07-01T09:06:00.000Z");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "respects activeRuns for opted-in tasks during a slow gate or unfinishedOccurrence lookup before markRunning",
  () =>
    Effect.gen(function* () {
      const startIso = "2026-07-01T09:00:00.000Z";
      const startAt = DateTime.makeUnsafe(startIso);
      yield* TestClock.setTime(Date.parse(startIso));

      const projectId = ProjectId.make("project-opted-in-active-runs");
      const boundThreadId = ThreadId.make("thread:opted-in-slow-lookup");
      const gateTaskId = ScheduledTaskId.make("scheduled-task:opted-in-slow-gate");
      const boundTaskId = ScheduledTaskId.make("scheduled-task:opted-in-slow-lookup");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      } as const;

      const gateStarted = yield* Deferred.make<void>();
      const gateRelease = yield* Deferred.make<void>();
      const gateLaunched = yield* Deferred.make<void>();
      const lookupStarted = yield* Deferred.make<void>();
      const lookupRelease = yield* Deferred.make<void>();
      const boundSent = yield* Deferred.make<void>();
      const holdLookup = yield* Ref.make(true);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);

      const serviceLayer = makeScheduledTaskServiceLayer({
        adapters: [
          makeCapturingCodexAdapter(capturedTurns, {
            response: "ok",
            modelSelection,
            holdTurn: Effect.never,
          }),
        ],
        processRunner: {
          run: () =>
            Deferred.succeed(gateStarted, undefined).pipe(
              Effect.andThen(Deferred.await(gateRelease)),
              Effect.as(processRunOutput(0)),
            ),
        },
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
          launch: (input) =>
            Deferred.succeed(gateLaunched, undefined).pipe(
              Effect.as(makeStubLaunchResult(ThreadId.make("thread-slow-gate"), input)),
            ),
        }),
        decorateThreadManagement: (real) => ({
          ...real,
          getThreadRecords: (id, fields, filter) =>
            Effect.gen(function* () {
              if (id === boundThreadId && (yield* Ref.get(holdLookup))) {
                yield* Ref.set(holdLookup, false);
                yield* Deferred.succeed(lookupStarted, undefined);
                yield* Deferred.await(lookupRelease);
              }
              return yield* real.getThreadRecords(id, fields, filter);
            }),
          sendToThread: (input) =>
            real
              .sendToThread(input)
              .pipe(
                Effect.tap(() =>
                  input.scheduledTaskId === boundTaskId
                    ? Deferred.succeed(boundSent, undefined)
                    : Effect.void,
                ),
              ),
        }),
      });

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:opted-in-active:thread"),
              type: "thread.created",
              threadId: boundThreadId,
              occurredAt: startAt,
              payload: makeThread(boundThreadId, startAt, { projectId }),
            },
          ],
        });

        const skipPolicy = { graceMs: 0, spreadMs: 0, coalescePolicy: "skip" as const };
        const base = {
          prompt: "Run active check.",
          enabled: true,
          projectId,
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
        };

        yield* service.upsert(
          yield* decodeUpsertInput({
            ...base,
            id: gateTaskId,
            title: "Slow gate opted-in",
            gateScript: "test -f ready",
            workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
            schedule: { type: "interval", everyMs: 60_000, missedRunPolicy: skipPolicy },
          }),
        );
        yield* service.upsert(
          yield* decodeUpsertInput({
            ...base,
            id: boundTaskId,
            title: "Slow lookup opted-in",
            threadId: boundThreadId,
            workspaceStrategy: { type: "root" },
            schedule: { type: "interval", everyMs: 60_000, missedRunPolicy: skipPolicy },
          }),
        );

        // Both start on time at 09:01:00Z and pause before markRunning.
        yield* TestClock.adjust("61 seconds");
        yield* Deferred.await(gateStarted);
        yield* Deferred.await(lookupStarted);

        // Subsequent 5s ticks past the 6s tolerance must not skip or reschedule either live run.
        yield* TestClock.adjust("15 seconds");
        expect((yield* service.find(gateTaskId))?.nextRunAt).toBe("2026-07-01T09:01:00.000Z");
        expect((yield* service.find(boundTaskId))?.nextRunAt).toBe("2026-07-01T09:01:00.000Z");

        yield* Deferred.succeed(gateRelease, undefined);
        yield* Deferred.succeed(lookupRelease, undefined);
        yield* Deferred.await(gateLaunched);
        yield* Deferred.await(boundSent);

        const [gateSettled, boundSettled] = yield* Effect.all([
          service.findSettled(gateTaskId),
          service.findSettled(boundTaskId),
        ]);
        expect(gateSettled?.runCount).toBe(1);
        expect(gateSettled?.lastRunStatus).toBe("succeeded");
        expect(gateSettled?.nextRunAt).toBe("2026-07-01T09:02:00.000Z");
        expect(boundSettled?.runCount).toBe(1);
        expect(boundSettled?.lastRunStatus).toBe("succeeded");
        expect(boundSettled?.nextRunAt).toBe("2026-07-01T09:02:00.000Z");
      }).pipe(Effect.provide(serviceLayer));
    }),
);

it.effect(
  "runs an opted-in fixed_time task with graceMs 0 on time when polled 3s after its slot, like interval and once",
  () =>
    Effect.gen(function* () {
      const at = (hour: number, minute: number, second: number, day = 1) =>
        DateTime.makeZonedUnsafe(
          { year: 2026, month: 7, day, hour, minute, second, millisecond: 0 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        );
      const isoUtc = (value: DateTime.DateTime) => DateTime.formatIso(DateTime.toUtc(value));
      yield* TestClock.setTime(DateTime.toEpochMillis(at(8, 59, 0)));

      const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const launches = yield* Ref.make<ReadonlyArray<string>>([]);
      const fixedLaunched = yield* Deferred.make<void>();
      const intervalLaunched = yield* Deferred.make<void>();
      const onceLaunched = yield* Deferred.make<void>();

      const serviceLayer = makeScheduledTaskServiceLayer({
        scheduler: {
          register: (name, work) =>
            name !== "scheduled-tasks"
              ? Effect.void
              : Effect.context<Effect.Services<typeof work>>().pipe(
                  Effect.flatMap((context) =>
                    Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                  ),
                ),
        },
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
          launch: (input) =>
            Ref.update(launches, (items) => [...items, input.title]).pipe(
              Effect.tap(() =>
                input.title === "Fixed grace zero"
                  ? Deferred.succeed(fixedLaunched, undefined)
                  : input.title === "Interval grace zero"
                    ? Deferred.succeed(intervalLaunched, undefined)
                    : input.title === "Once grace zero"
                      ? Deferred.succeed(onceLaunched, undefined)
                      : Effect.void,
              ),
              Effect.as(makeStubLaunchResult(ThreadId.make(`thread-${input.title}`), input)),
            ),
        }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const policy = { graceMs: 0, spreadMs: 25_000, coalescePolicy: "skip" as const };
        const base = {
          prompt: "Check on-time grace zero.",
          enabled: true,
          projectId: ProjectId.make("project-fixed-grace-zero"),
          workspaceStrategy: { type: "root" as const },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
        };

        const fixedId = ScheduledTaskId.make("scheduled-task:fixed-grace-zero-on-time");
        const intervalId = ScheduledTaskId.make("scheduled-task:interval-grace-zero-on-time");
        const onceId = ScheduledTaskId.make("scheduled-task:once-grace-zero-on-time");
        const fixedLateId = ScheduledTaskId.make("scheduled-task:fixed-grace-zero-late");

        yield* service.upsert(
          yield* decodeUpsertInput({
            ...base,
            id: fixedId,
            title: "Fixed grace zero",
            schedule: { type: "fixed_time", timeOfDay: "09:00", missedRunPolicy: policy },
          }),
        );
        yield* service.upsert(
          yield* decodeUpsertInput({
            ...base,
            id: intervalId,
            title: "Interval grace zero",
            schedule: { type: "interval", everyMs: 60_000, missedRunPolicy: policy },
          }),
        );
        yield* service.upsert(
          yield* decodeUpsertInput({
            ...base,
            id: onceId,
            title: "Once grace zero",
            schedule: { type: "once", runAt: isoUtc(at(9, 0, 0)), missedRunPolicy: policy },
          }),
        );
        yield* service.upsert(
          yield* decodeUpsertInput({
            ...base,
            id: fixedLateId,
            title: "Fixed grace zero late",
            schedule: { type: "fixed_time", timeOfDay: "09:01", missedRunPolicy: policy },
          }),
        );

        // Poll 3s after 09:00:00: all three must run on time within the 6s tolerance.
        yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 0, 3)));
        yield* Effect.flatten(Ref.get(runDueWork));
        yield* Effect.all([
          Deferred.await(fixedLaunched),
          Deferred.await(intervalLaunched),
          Deferred.await(onceLaunched),
        ]);

        const [fixed, interval, once] = yield* Effect.all([
          service.findSettled(fixedId),
          service.findSettled(intervalId),
          service.findSettled(onceId),
        ]);
        expect(fixed?.runCount).toBe(1);
        expect(fixed?.nextRunAt).toBe(isoUtc(at(9, 0, 0, 2)));
        expect(interval?.runCount).toBe(1);
        expect(interval?.nextRunAt).toBe(isoUtc(at(9, 1, 0)));
        expect(once?.runCount).toBe(1);
        expect(once?.nextRunAt).toBeNull();

        // Poll 7s after 09:01:00 (past 6s tolerance): graceMs 0 skips the missed fixed_time slot.
        yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 1, 7)));
        yield* Effect.flatten(Ref.get(runDueWork));
        yield* service.subscribeList().pipe(
          Stream.filter(
            ({ tasks }) =>
              tasks.find((task) => task.id === fixedLateId)?.nextRunAt === isoUtc(at(9, 1, 0, 2)),
          ),
          Stream.runHead,
        );
        expect(yield* Ref.get(launches)).not.toContain("Fixed grace zero late");
        expect((yield* service.find(fixedLateId))?.runCount).toBe(0);
      }).pipe(Effect.provide(serviceLayer));
    }),
);

it.effect(
  "settles once without re-arming when spread consumes remaining grace and preserves future on-time interval slots",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const launches = yield* Ref.make<ReadonlyArray<string>>([]);
      const exceedsOnTimeLaunched = yield* Deferred.make<void>();
      const consumesOnTimeLaunched = yield* Deferred.make<void>();

      const withServer = <A, E>(
        effect: Effect.Effect<A, E, ScheduledTaskService.ScheduledTaskService>,
      ) =>
        effect.pipe(
          Effect.provide(
            Layer.fresh(
              makeScheduledTaskServiceLayer({
                sql,
                decorateLaunch: (real) => ({
                  ...real,
                  isNonGitProject: () => Effect.succeed(false),
                  launch: (input) =>
                    Ref.update(launches, (items) => [...items, input.title]).pipe(
                      Effect.tap(() =>
                        input.title === "Spread exceeds grace"
                          ? Deferred.succeed(exceedsOnTimeLaunched, undefined)
                          : input.title === "Spread consumes remaining grace"
                            ? Deferred.succeed(consumesOnTimeLaunched, undefined)
                            : Effect.void,
                      ),
                      Effect.as(
                        makeStubLaunchResult(ThreadId.make(`thread-${input.title}`), input),
                      ),
                    ),
                }),
              }),
            ),
          ),
        );

      // spreadDelayMs for spread-long-1 with spreadMs=90_000 is 88_890ms (> 30s grace and > 60s interval).
      // spreadDelayMs for missed-spread-2 with spreadMs=25_000 is 21_624ms (< 25s grace, but > 20s remaining at 09:05:05Z).
      // spreadDelayMs for spread-grace-1 with spreadMs=25_000 is 24_227ms (> 15s remaining on a once slot).
      const exceedsGraceId = ScheduledTaskId.make("scheduled-task:spread-long-1");
      const consumesRemainingId = ScheduledTaskId.make("scheduled-task:missed-spread-2");
      const onceConsumesId = ScheduledTaskId.make("scheduled-task:spread-grace-1");
      const base = {
        prompt: "Check spread expiry.",
        enabled: true,
        projectId: ProjectId.make("project-spread-expiry"),
        workspaceStrategy: { type: "root" as const },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };

      yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          yield* service.upsert(
            yield* decodeUpsertInput({
              ...base,
              id: exceedsGraceId,
              title: "Spread exceeds grace",
              schedule: {
                type: "interval",
                everyMs: 60_000,
                missedRunPolicy: { graceMs: 30_000, spreadMs: 90_000, coalescePolicy: "latest" },
              },
            }),
          );
          yield* service.upsert(
            yield* decodeUpsertInput({
              ...base,
              id: consumesRemainingId,
              title: "Spread consumes remaining grace",
              schedule: {
                type: "interval",
                everyMs: 60_000,
                missedRunPolicy: { graceMs: 25_000, spreadMs: 25_000, coalescePolicy: "latest" },
              },
            }),
          );
          yield* service.upsert(
            yield* decodeUpsertInput({
              ...base,
              id: onceConsumesId,
              title: "Once spread consumes grace",
              schedule: {
                type: "once",
                runAt: "2026-07-01T09:04:55.000Z",
                missedRunPolicy: { graceMs: 25_000, spreadMs: 25_000, coalescePolicy: "latest" },
              },
            }),
          );
        }),
      );

      yield* TestClock.setTime(Date.parse("2026-07-01T09:05:05.000Z"));
      yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;

          // All three settle immediately instead of arming doomed spread timers past grace.
          yield* service.subscribeList().pipe(
            Stream.filter(({ tasks }) => {
              const byId = new Map(tasks.map((task) => [task.id, task]));
              return (
                byId.get(exceedsGraceId)?.nextRunAt === "2026-07-01T09:06:00.000Z" &&
                byId.get(consumesRemainingId)?.nextRunAt === "2026-07-01T09:06:00.000Z" &&
                byId.get(onceConsumesId)?.nextRunAt === null
              );
            }),
            Stream.runHead,
          );
          expect(yield* Ref.get(launches)).toEqual([]);

          // Advance past the expired missed slots' grace windows: none may launch past grace.
          yield* TestClock.adjust("35 seconds");
          expect(yield* Ref.get(launches)).toEqual([]);

          // Advance across the 09:06:00Z on-time slot: both recurring tasks run on time.
          yield* TestClock.adjust("25 seconds");
          yield* Effect.all([
            Deferred.await(exceedsOnTimeLaunched),
            Deferred.await(consumesOnTimeLaunched),
          ]);

          const [exceeds, consumes, onceExpired] = yield* Effect.all([
            service.findSettled(exceedsGraceId),
            service.findSettled(consumesRemainingId),
            service.findSettled(onceConsumesId),
          ]);
          expect(exceeds?.runCount).toBe(1);
          expect(exceeds?.lastRunStatus).toBe("succeeded");
          expect(exceeds?.nextRunAt).toBe("2026-07-01T09:07:00.000Z");
          expect(consumes?.runCount).toBe(1);
          expect(consumes?.lastRunStatus).toBe("succeeded");
          expect(consumes?.nextRunAt).toBe("2026-07-01T09:07:00.000Z");
          expect(onceExpired?.runCount).toBe(0);
          expect(onceExpired?.nextRunAt).toBeNull();
        }),
      );

      expect(yield* Ref.get(launches)).toHaveLength(2);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "run_once with spread catches up on the newest missed slot after downtime longer than grace",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const launches = yield* Ref.make<ReadonlyArray<string>>([]);
      const caughtUp = yield* Deferred.make<void>();
      const taskId = ScheduledTaskId.make("scheduled-task:spread-long-1");

      const withServer = <A, E>(
        effect: Effect.Effect<A, E, ScheduledTaskService.ScheduledTaskService>,
      ) =>
        effect.pipe(
          Effect.provide(
            Layer.fresh(
              makeScheduledTaskServiceLayer({
                sql,
                decorateLaunch: (real) => ({
                  ...real,
                  isNonGitProject: () => Effect.succeed(false),
                  launch: (input) =>
                    Ref.update(launches, (items) => [...items, input.title]).pipe(
                      Effect.tap(() => Deferred.succeed(caughtUp, undefined)),
                      Effect.as(
                        makeStubLaunchResult(ThreadId.make("thread:run-once-catchup"), input),
                      ),
                    ),
                }),
              }),
            ),
          ),
        );

      yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          yield* service.upsert(
            yield* decodeUpsertInput({
              id: taskId,
              title: "Run-once catch-up",
              prompt: "Catch up once.",
              enabled: true,
              schedule: {
                type: "interval",
                everyMs: 60_000,
                missedRunPolicy: { graceMs: 600_000, spreadMs: 90_000, coalescePolicy: "run_once" },
              },
              projectId: ProjectId.make("project-run-once-catchup"),
              workspaceStrategy: { type: "root" },
              modelSelection: { instanceId: "codex", model: "gpt-5.4" },
              runtimeMode: "full-access",
              interactionMode: "default",
            }),
          );
        }),
      );

      yield* TestClock.setTime(Date.parse("2026-07-01T09:20:05.000Z"));
      yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          // At 09:20:10Z (before the 09:21:00Z next interval), the spread timer is armed, not expired.
          yield* TestClock.adjust("5 seconds");
          const armed = yield* service.findSettled(taskId);
          expect(armed?.lastRunStatus).not.toBe("failed");
          expect(armed?.nextRunAt).toBe("2026-07-01T09:01:00.000Z");

          // Advance past the 88_890ms spread delay so the single catch-up run fires.
          yield* TestClock.adjust("95 seconds");
          yield* Deferred.await(caughtUp);
          const done = yield* service.findSettled(taskId);
          expect(done?.runCount).toBe(1);
          expect(done?.lastRunStatus).toBe("succeeded");
          expect(yield* Ref.get(launches)).toEqual(["Run-once catch-up"]);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("chunks very long spread delays to stay within Node's 32-bit timer limit", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    const launched = yield* Deferred.make<void>();

    const serviceLayer = makeScheduledTaskServiceLayer({
      scheduler: {
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      },
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () => Effect.succeed(false),
        launch: (input) =>
          Ref.update(launches, (items) => [...items, input.title]).pipe(
            Effect.tap(() => Deferred.succeed(launched, undefined)),
            Effect.as(makeStubLaunchResult(ThreadId.make("thread-very-long-spread"), input)),
          ),
      }),
    });

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      // Deterministic FNV-1a spreadDelayMs for missed-spread-2 with spreadMs=3_000_000_000 is 2_908_837_972ms.
      const taskId = ScheduledTaskId.make("scheduled-task:missed-spread-2");
      const maxNodeTimerMs = 2_147_483_647;
      const expectedSpreadMs = 2_908_837_972;

      yield* service.upsert(
        yield* decodeUpsertInput({
          id: taskId,
          title: "Very long spread once",
          prompt: "Run once after long spread.",
          enabled: true,
          projectId: ProjectId.make("project-very-long-spread"),
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          schedule: {
            type: "once",
            runAt: "2026-07-01T09:01:00.000Z",
            missedRunPolicy: {
              graceMs: 4_000_000_000,
              spreadMs: 3_000_000_000,
              coalescePolicy: "latest",
            },
          },
        }),
      );

      yield* TestClock.setTime(Date.parse("2026-07-01T09:02:00.000Z"));
      yield* Effect.flatten(Ref.get(runDueWork));

      const firstSleepState = yield* TestClock.testClockWith((clock) =>
        Effect.sync(() => clock.stateUnsafe()),
      );
      expect(firstSleepState.sleeps.length).toBeGreaterThan(0);
      for (const [wakeAt] of firstSleepState.sleeps) {
        expect(wakeAt - firstSleepState.timestamp).toBeLessThanOrEqual(maxNodeTimerMs);
      }

      yield* TestClock.adjust(Duration.millis(maxNodeTimerMs));
      expect(yield* Ref.get(launches)).toEqual([]);

      yield* TestClock.adjust(Duration.millis(expectedSpreadMs - maxNodeTimerMs));
      yield* Deferred.await(launched);
      const settled = yield* service.findSettled(taskId);
      expect(settled?.runCount).toBe(1);
      expect(settled?.nextRunAt).toBeNull();
    }).pipe(Effect.provide(serviceLayer));
  }),
);

it.effect(
  "recovers opted-in fixed_time tasks using missedRunPolicy.graceMs without replaying accepted receipts",
  () =>
    Effect.gen(function* () {
      const at = (hour: number, minute: number, second: number, day = 1) =>
        DateTime.makeZonedUnsafe(
          { year: 2026, month: 7, day, hour, minute, second, millisecond: 0 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        );
      const isoUtc = (value: DateTime.DateTime) => DateTime.formatIso(DateTime.toUtc(value));
      yield* TestClock.setTime(DateTime.toEpochMillis(at(8, 0, 0, 1)));

      const sql = yield* SqlClient.SqlClient;
      const launches = yield* Ref.make<ReadonlyArray<string>>([]);
      const day1Launched = yield* Deferred.make<void>();
      const day4Launched = yield* Deferred.make<void>();
      const withServer = <A, E>(
        effect: Effect.Effect<A, E, ScheduledTaskService.ScheduledTaskService>,
      ) =>
        effect.pipe(
          Effect.provide(
            Layer.fresh(
              makeScheduledTaskServiceLayer({
                sql,
                decorateLaunch: (real) => ({
                  ...real,
                  isNonGitProject: () => Effect.succeed(false),
                  launch: (input) =>
                    Ref.updateAndGet(launches, (items) => [...items, input.title]).pipe(
                      Effect.tap((items) => {
                        const count = items.filter(
                          (title) => title === "Fixed crash no receipt",
                        ).length;
                        if (count === 1) return Deferred.succeed(day1Launched, undefined);
                        if (count === 2 && items.includes("Fixed crash with receipt")) {
                          return Deferred.succeed(day4Launched, undefined);
                        }
                        return Effect.void;
                      }),
                      Effect.as(
                        makeStubLaunchResult(ThreadId.make(`thread-${input.title}`), input),
                      ),
                    ),
                }),
              }),
            ),
          ),
        );

      const noReceiptId = ScheduledTaskId.make("scheduled-task:fixed-crash-no-receipt");
      const withReceiptId = ScheduledTaskId.make("scheduled-task:fixed-crash-with-receipt");
      const shortGraceId = ScheduledTaskId.make("scheduled-task:fixed-crash-short-grace");
      const base = {
        prompt: "Recover fixed time task.",
        enabled: true,
        projectId: ProjectId.make("project-fixed-crash-recovery"),
        workspaceStrategy: { type: "root" as const },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };

      yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          for (const entry of [
            {
              id: noReceiptId,
              title: "Fixed crash no receipt",
              graceMs: 3_600_000,
            },
            {
              id: withReceiptId,
              title: "Fixed crash with receipt",
              graceMs: 3_600_000,
            },
            {
              id: shortGraceId,
              title: "Fixed crash short grace",
              graceMs: 60_000,
            },
          ]) {
            yield* service.upsert(
              yield* decodeUpsertInput({
                ...base,
                id: entry.id,
                title: entry.title,
                schedule: {
                  type: "fixed_time",
                  timeOfDay: "09:00",
                  missedRunPolicy: {
                    graceMs: entry.graceMs,
                    spreadMs: 0,
                    coalescePolicy: "latest",
                  },
                },
              }),
            );
          }
        }),
      );

      // Simulate server crash mid-run at 09:00:01; only withReceiptId had its dispatch accepted.
      const day1StartedAt = at(9, 0, 1, 1);
      const day1StartedAtIso = isoUtc(day1StartedAt);
      yield* sql`
        UPDATE scheduled_tasks
        SET last_run_status = 'running', last_run_at = ${day1StartedAtIso}
        WHERE task_id IN (${noReceiptId}, ${withReceiptId}, ${shortGraceId})
      `;
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (
          ${`scheduled-task:${withReceiptId}:${DateTime.toEpochMillis(day1StartedAt)}:scheduled`},
          'thread',
          'thread:fixed-receipt',
          'thread.launch',
          ${day1StartedAtIso},
          1,
          'accepted',
          NULL
        )
      `;

      // Restart 30 minutes later: inside 1h grace, outside legacy 10m grace and 1m short grace.
      yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 30, 0, 1)));
      const day1 = yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(day1Launched);
          const [noReceipt, withReceipt, shortGrace] = yield* Effect.all([
            service.findSettled(noReceiptId),
            service.findSettled(withReceiptId),
            service.findSettled(shortGraceId),
          ]);
          return { noReceipt, withReceipt, shortGrace };
        }),
      );

      expect(yield* Ref.get(launches)).toEqual(["Fixed crash no receipt"]);
      expect(day1.noReceipt?.runCount).toBe(1);
      expect(day1.noReceipt?.nextRunAt).toBe(isoUtc(at(9, 0, 0, 2)));
      expect(day1.withReceipt?.runCount).toBe(1);
      expect(day1.withReceipt?.nextRunAt).toBe(isoUtc(at(9, 0, 0, 2)));
      expect(day1.shortGrace?.nextRunAt).toBe(isoUtc(at(9, 0, 0, 2)));

      // Crash during Day 2, stay off across Day 3, restart 30m into Day 4's slot (within 1h grace).
      const day2StartedAtIso = isoUtc(at(9, 0, 1, 2));
      yield* sql`
        UPDATE scheduled_tasks
        SET last_run_status = 'running', last_run_at = ${day2StartedAtIso}
        WHERE task_id = ${noReceiptId}
      `;
      yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 30, 0, 4)));
      const day4 = yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(day4Launched);
          return yield* Effect.all({
            interrupted: service.findSettled(noReceiptId),
            previouslyAccepted: service.findSettled(withReceiptId),
          });
        }),
      );

      // Day 1's receipt suppresses only that slot. Both long-grace tasks are due again on Day 4.
      expect((yield* Ref.get(launches)).toSorted()).toEqual([
        "Fixed crash no receipt",
        "Fixed crash no receipt",
        "Fixed crash with receipt",
      ]);
      expect(day4.interrupted?.nextRunAt).toBe(isoUtc(at(9, 0, 0, 5)));
      expect(day4.previouslyAccepted?.nextRunAt).toBe(isoUtc(at(9, 0, 0, 5)));
      expect(day4.previouslyAccepted?.runCount).toBe(2);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
