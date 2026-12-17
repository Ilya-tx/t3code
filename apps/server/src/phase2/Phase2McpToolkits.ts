import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as AutomationHandlers from "../mcp/toolkits/phase2Automation/handlers.ts";
import { Phase2AutomationToolkit } from "../mcp/toolkits/phase2Automation/tools.ts";
import * as ControlHandlers from "../mcp/toolkits/phase2Control/handlers.ts";
import { Phase2ControlToolkit } from "../mcp/toolkits/phase2Control/tools.ts";
import * as FailoverHandlers from "../mcp/toolkits/phase2Failover/handlers.ts";
import { Phase2FailoverToolkit } from "../mcp/toolkits/phase2Failover/tools.ts";
import * as SearchHandlers from "../mcp/toolkits/phase2Search/handlers.ts";
import { Phase2SearchToolkit } from "../mcp/toolkits/phase2Search/tools.ts";
import * as AutomationService from "./automation/service.ts";
import * as ControlService from "./control/service.ts";
import * as FailoverService from "./failover/service.ts";
import * as SearchService from "./search/service.ts";

// Reuse the server's running Phase 2 service when present so MCP calls share caches and queues,
// while standalone McpHttpServer.layerTools harnesses can build them lazily from SqlClient.
const provideIfMissing = <I, S, E, RIn>(
  service: Context.Service<I, S>,
  fallback: Layer.Layer<I, E, RIn>,
): Layer.Layer<I, E, RIn> =>
  Layer.unwrap(
    Effect.map(Effect.serviceOption(service), (existing) =>
      Option.isSome(existing) ? Layer.succeed(service, existing.value) : fallback,
    ),
  );

export const layerServices = Layer.mergeAll(
  provideIfMissing(ControlService.TaskControlService, ControlService.layer),
  provideIfMissing(SearchService.ScopedSearchService, SearchService.layer),
  provideIfMissing(FailoverService.AccountFailoverService, FailoverService.layer),
  provideIfMissing(AutomationService.AutomationTriggerService, AutomationService.layer),
);

export const toolkits = {
  control: {
    toolkit: Phase2ControlToolkit,
    handlers: ControlHandlers.layer,
  },
  search: {
    toolkit: Phase2SearchToolkit,
    handlers: SearchHandlers.layer,
  },
  failover: {
    toolkit: Phase2FailoverToolkit,
    handlers: FailoverHandlers.layer,
  },
  automation: {
    toolkit: Phase2AutomationToolkit,
    handlers: AutomationHandlers.layer,
  },
} as const;
