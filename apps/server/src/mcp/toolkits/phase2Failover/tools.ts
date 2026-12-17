import {
  FailoverStatus,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as FailoverService from "../../../phase2/failover/service.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const AccountFailoverStatusTool = Tool.make("t3_account_failover_status", {
  description:
    "Read a thread's multi-account failover state, active handle, account and human-override epochs, and active cooldowns for a provider driver. Omit `threadId` for this thread.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    providerDriver: ProviderDriverKind,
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
