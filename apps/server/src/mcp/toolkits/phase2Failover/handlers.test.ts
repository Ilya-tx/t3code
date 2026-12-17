import { assert, expect, it } from "@effect/vitest";
import {
  AccountEpoch,
  AccountHandleId,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as FailoverService from "../../../phase2/failover/service.ts";
import * as FailoverTestHooks from "../../../phase2/failover/testHooks.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as Phase2FailoverHandlers from "./handlers.ts";
import { Phase2FailoverToolkit } from "./tools.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment:phase2-failover");
const THREAD_ID = ThreadId.make("thread:phase2-failover-mcp");
const OTHER_THREAD_ID = ThreadId.make("thread:phase2-failover-other");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ACCT_A = AccountHandleId.make("acct-claude-a");
const ACCT_B = AccountHandleId.make("acct-claude-b");
const ACCT_CODEX = AccountHandleId.make("acct-codex-a");
const BASE_TIME = DateTime.makeUnsafe("2026-12-16T12:00:00.000Z");

const makeTestLayer = (
  inThread: boolean,
  capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set([
    "orchestration" as const,
  ]),
) => {
  const baseLayer = FailoverService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        Layer.succeed(
          FailoverTestHooks.AccountFailoverTestHooks,
          FailoverTestHooks.AccountFailoverTestHooks.of({
            accountPool: new Map([
              [CLAUDE_DRIVER, [ACCT_A, ACCT_B]],
              [CODEX_DRIVER, [ACCT_CODEX]],
            ]),
          }),
        ),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: ENVIRONMENT_ID,
          requestNamespace: "provider:phase2-failover",
          thread: inThread
            ? {
                threadId: THREAD_ID,
                providerSessionId: "provider:phase2-failover",
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              }
            : undefined,
          client: inThread
            ? undefined
            : {
                sessionId: "client-session-1",
                label: "Desktop Client",
                access: "full-access",
              },
          capabilities,
          issuedAt: 0,
        }),
      ),
    ),
  );

  return McpToolAccess.HandlersLayer.layer(Phase2FailoverHandlers.layer).pipe(
    Layer.provideMerge(baseLayer),
  );
};

const callStatus = (params: {
  readonly threadId?: ThreadId;
  readonly providerDriver: ProviderDriverKind;
}) =>
  Phase2FailoverToolkit.pipe(
    Effect.flatMap((toolkit) => toolkit.handle("t3_account_failover_status", params)),
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((parts) => parts.at(-1)?.result),
  );

it.effect("t3_account_failover_status delegates to AccountFailoverService.getStatus", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(BASE_TIME));

    const failover = yield* FailoverService.AccountFailoverService;
    const initial = yield* callStatus({ providerDriver: CLAUDE_DRIVER });
    assert.deepStrictEqual(initial, {
      threadId: THREAD_ID,
      providerDriver: CLAUDE_DRIVER,
      activeHandleId: null,
      accountEpoch: AccountEpoch.make(0),
      humanFloorEpoch: AccountEpoch.make(0),
      activeRunId: null,
      state: "BOUND",
      cooldowns: [],
      updatedAt: DateTime.formatIso(BASE_TIME),
    });

    const resetsAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 20 }));
    yield* failover.recordCooldown({
      handleId: ACCT_CODEX,
      providerDriver: CODEX_DRIVER,
      resetsAt,
    });
    yield* failover.switchHumanAccount({
      threadId: OTHER_THREAD_ID,
      providerDriver: CLAUDE_DRIVER,
      targetHandleId: ACCT_A,
      activeRunId: RunId.make("run:mcp-1"),
    });
    yield* failover.failoverBetweenTurns({
      threadId: OTHER_THREAD_ID,
      runId: RunId.make("run:mcp-2"),
      providerDriver: CLAUDE_DRIVER,
      failedHandleId: ACCT_A,
      expectedEpoch: AccountEpoch.make(1),
      resetsAt,
    });

    const rotated = yield* callStatus({
      threadId: OTHER_THREAD_ID,
      providerDriver: CLAUDE_DRIVER,
    });
    assert.deepStrictEqual(rotated, {
      threadId: OTHER_THREAD_ID,
      providerDriver: CLAUDE_DRIVER,
      activeHandleId: ACCT_B,
      accountEpoch: AccountEpoch.make(2),
      humanFloorEpoch: AccountEpoch.make(1),
      activeRunId: RunId.make("run:mcp-2"),
      state: "ROTATED",
      cooldowns: [
        {
          handleId: ACCT_A,
          providerDriver: CLAUDE_DRIVER,
          resetsAt,
          attemptCount: 1,
          exhaustedUntil: resetsAt,
        },
      ],
      updatedAt: DateTime.formatIso(BASE_TIME),
    });

    yield* TestClock.adjust("21 minutes");
    const afterCooldown = yield* callStatus({
      threadId: OTHER_THREAD_ID,
      providerDriver: CLAUDE_DRIVER,
    });
    assert.deepStrictEqual(afterCooldown, {
      threadId: OTHER_THREAD_ID,
      providerDriver: CLAUDE_DRIVER,
      activeHandleId: ACCT_B,
      accountEpoch: AccountEpoch.make(2),
      humanFloorEpoch: AccountEpoch.make(1),
      activeRunId: RunId.make("run:mcp-2"),
      state: "ROTATED",
      cooldowns: [],
      updatedAt: DateTime.formatIso(BASE_TIME),
    });
  }).pipe(Effect.provide(makeTestLayer(true))),
);

it.effect("t3_account_failover_status requires threadId when called outside a thread", () =>
  Effect.gen(function* () {
    const result = yield* callStatus({ providerDriver: CLAUDE_DRIVER });
    expect(result).toEqual(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Pass `threadId` when calling `t3_account_failover_status` outside a thread.",
      }),
    );
  }).pipe(Effect.provide(makeTestLayer(false))),
);

it.effect("t3_account_failover_status rejects callers without orchestration capability", () =>
  Effect.gen(function* () {
    const result = yield* callStatus({
      threadId: THREAD_ID,
      providerDriver: CLAUDE_DRIVER,
    });
    expect(result).toEqual(
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "This MCP credential does not grant orchestration capabilities.",
      }),
    );
  }).pipe(Effect.provide(makeTestLayer(true, new Set(["preview" as const])))),
);
