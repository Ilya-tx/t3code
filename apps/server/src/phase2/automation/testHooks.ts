import type { IngestAutomationEventInput } from "@t3tools/contracts/phase2/automation";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class AutomationTestHooks extends Context.Service<
  AutomationTestHooks,
  {
    readonly onEnqueueSupervisedTask?: (input: IngestAutomationEventInput) => Effect.Effect<void>;
  }
>()("t3/phase2/automation/testHooks/AutomationTestHooks") {}
