import { assert, expect, it } from "@effect/vitest";
import { AccountEpoch, AccountHandleId } from "@t3tools/contracts/phase2/failover";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import {
  layerProviderInstances,
  makeProviderInstanceFixture,
} from "../../../phase2/failover/accountFixtures.testkit.ts";
import * as FailoverService from "../../../phase2/failover/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as Phase2FailoverHandlers from "./handlers.ts";
import { Phase2FailoverToolkit } from "./tools.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment:phase2-failover");
const THREAD_ID = ThreadId.make("thread:phase2-failover-mcp");
const OTHER_THREAD_ID = ThreadId.make("thread:phase2-failover-other");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const ACCT_A = ProviderInstanceId.make("acct-claude-a");
const ACCT_B = ProviderInstanceId.make("acct-claude-b");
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
        layerProviderInstances([
          makeProviderInstanceFixture({ instanceId: ACCT_A, driver: CLAUDE_DRIVER }),
          makeProviderInstanceFixture({ instanceId: ACCT_B, driver: CLAUDE_DRIVER }),
        ]),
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
    assert.deepStrictEqual(yield* callStatus({ providerDriver: CLAUDE_DRIVER }), {
      threadId: THREAD_ID,
      providerDriver: CLAUDE_DRIVER,
      activeHandleId: null,
      accountEpoch: AccountEpoch.make(0),
      pinned: false,
      rotatedFromRunId: null,
      state: "BOUND",
      nextResetAt: null,
      cooldowns: [],
      updatedAt: DateTime.formatIso(BASE_TIME),
    });

    const now = yield* DateTime.now;
    const resetOf = (minutes: number) => DateTime.formatIso(DateTime.add(now, { minutes }));
    yield* failover.recordCooldown({
      handleId: AccountHandleId.make("acct-codex-a"),
      providerDriver: ProviderDriverKind.make("codex"),
      resetsAt: resetOf(20),
    });
    yield* failover.recordCooldown({
      handleId: AccountHandleId.make(ACCT_A),
      providerDriver: CLAUDE_DRIVER,
      resetsAt: resetOf(20),
    });
    void (yield* failover.beginSwitch({
      threadId: OTHER_THREAD_ID,
      target: ACCT_B,
      limitedRunId: RunId.make("run:mcp-1"),
    }));
    const other = callStatus({ threadId: OTHER_THREAD_ID, providerDriver: CLAUDE_DRIVER });
    const rotated = {
      threadId: OTHER_THREAD_ID,
      providerDriver: CLAUDE_DRIVER,
      activeHandleId: AccountHandleId.make(ACCT_B),
      accountEpoch: AccountEpoch.make(1),
      pinned: false,
      rotatedFromRunId: RunId.make("run:mcp-1"),
      state: "ROTATED" as const,
      nextResetAt: null,
      cooldowns: [
        {
          handleId: AccountHandleId.make(ACCT_A),
          providerDriver: CLAUDE_DRIVER,
          resetsAt: resetOf(20),
          attemptCount: 1,
        },
      ],
      updatedAt: DateTime.formatIso(BASE_TIME),
    };
    assert.deepStrictEqual(yield* other, rotated);

    yield* failover.recordCooldown({
      handleId: AccountHandleId.make(ACCT_B),
      providerDriver: CLAUDE_DRIVER,
      resetsAt: resetOf(10),
    });
    assert.deepInclude(yield* other, { state: "PAUSED_EXHAUSTED", nextResetAt: resetOf(10) });

    yield* TestClock.adjust("21 minutes");
    assert.deepStrictEqual(yield* other, { ...rotated, cooldowns: [] });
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
