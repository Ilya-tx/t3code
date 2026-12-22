import * as Layer from "effect/Layer";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as AutomationService from "./automation/service.ts";
import * as ControlService from "./control/service.ts";
import * as FenceGuard from "./failover/fenceGuard.ts";
import * as LimitFailover from "./failover/limitFailover.ts";
import * as FailoverService from "./failover/service.ts";
import * as SessionSearch from "./search/service.ts";

export const layerFenceGuard = FenceGuard.layerAdapterFenceGuard;

export const layerControl = ControlService.layer;

export const layerPreOrchestration = Layer.mergeAll(
  SessionSearch.layer,
  FailoverService.layer,
  AutomationService.layer,
);

/** What runs on top of the orchestrator. */
export const layerPostOrchestration = Layer.merge(
  layerControl,
  LimitFailover.layer.pipe(Layer.provide(Scheduler.layer)),
);
