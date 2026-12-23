import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as CommandWatchdog from "../../../watchdog/CommandWatchdog.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Project.ProjectService,
    ProviderRegistry.ProviderRegistry,
    CommandWatchdog.CommandWatchdog,
  ],
};

const TaskId = Schema.String.check(Schema.isMaxLength(128));
const Status = Schema.Literals(["running", "completed", "failed", "timed_out", "cancelled"]);

const TaskView = Schema.Struct({
  taskId: Schema.String,
  label: Schema.String,
  command: Schema.String,
  cwd: Schema.NullOr(Schema.String),
  status: Status,
  elapsedMs: Schema.Number,
  exitCode: Schema.NullOr(Schema.Number),
  stdoutTail: Schema.optionalKey(Schema.String),
  stderrTail: Schema.optionalKey(Schema.String),
});

const WatchdogRunTool = Tool.make("watchdog_run", {
  ...shared,
  description: `Run a shell command that may take over 5 seconds (build, install, test, clone, SSH job) without blocking. Returns its output if it ends within \`waitSeconds\` (default ${CommandWatchdog.DEFAULT_WAIT_SECONDS}). Otherwise it keeps running and returns a \`taskId\`; its exit code and output tail wake this thread when it ends or hits \`timeoutSeconds\` (default ${CommandWatchdog.DEFAULT_TIMEOUT_SECONDS}). Do not poll or sleep. Full-access threads only.`,
  parameters: Schema.Struct({
    command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000)),
    cwd: Schema.optionalKey(
      Schema.String.annotate({ description: "Defaults to the thread's checkout." }),
    ),
    label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
    waitSeconds: Schema.optionalKey(
      Schema.Number.annotate({
        description: `${CommandWatchdog.MIN_WAIT_SECONDS}-${CommandWatchdog.MAX_WAIT_SECONDS}`,
      }),
    ),
    timeoutSeconds: Schema.optionalKey(Schema.Number),
  }),
  success: Schema.Union([
    Schema.Struct({
      status: Schema.Literals(["completed", "failed", "timed_out", "cancelled"]),
      exitCode: Schema.NullOr(Schema.Number),
      durationMs: Schema.Number,
      stdoutTail: Schema.String,
      stderrTail: Schema.String,
    }),
    Schema.Struct({
      status: Schema.Literal("backgrounded"),
      taskId: Schema.String,
      label: Schema.String,
      elapsedMs: Schema.Number,
      next: Schema.String,
    }),
  ]),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WatchdogStatusTool = Tool.make("watchdog_status", {
  ...shared,
  description:
    "List this thread's watchdog commands, or with `taskId` read one's elapsed time and output tail. Not for waiting: a backgrounded command wakes the thread itself.",
  parameters: Schema.Struct({ taskId: Schema.optionalKey(TaskId) }),
  success: Schema.Struct({ tasks: Schema.Array(TaskView) }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WatchdogCancelTool = Tool.make("watchdog_cancel", {
  ...shared,
  description:
    "Stop a running watchdog command and everything it started. A cancelled command does not wake the thread.",
  parameters: Schema.Struct({ taskId: TaskId }),
  success: TaskView,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const WatchdogToolkit = Toolkit.make(
  WatchdogRunTool,
  WatchdogStatusTool,
  WatchdogCancelTool,
);
