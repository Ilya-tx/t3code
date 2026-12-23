import { FailoverStatus } from "@t3tools/contracts/phase2/failover";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as FailoverService from "../../../phase2/failover/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const describedString = <A, RD, RE>(schema: Schema.Codec<A, string, RD, RE>, description: string) =>
  Schema.String.annotate({ description }).pipe(Schema.decodeTo(schema));

const AccountFailoverStatusTool = Tool.make("t3_account_failover_status", {
  description:
    "Read which account a thread is on and which accounts of its provider are limited: activeHandleId, pinned, state (BOUND, ROTATED, PAUSED_EXHAUSTED), nextResetAt, and resetsAt cooldowns. Check on rate limits before retrying. T3 moves an unpinned thread to a ready account by itself. On PAUSED_EXHAUSTED or a pinned account, report resetsAt and pause; never switch models silently.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optionalKey(describedString(ThreadId, "Omit for this thread.")),
    providerDriver: describedString(
      ProviderDriverKind,
      "Driver slug: claudeAgent, codex, or antigravity.",
    ),
  }),
  success: FailoverStatus,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext, FailoverService.AccountFailoverService],
})
  .annotate(Tool.Title, "Read account failover status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const Phase2FailoverToolkit = Toolkit.make(AccountFailoverStatusTool);
