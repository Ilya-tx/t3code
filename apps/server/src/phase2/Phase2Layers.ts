import * as Layer from "effect/Layer";

import * as AutomationService from "./automation/service.ts";
import * as ControlService from "./control/service.ts";
import * as FailoverService from "./failover/service.ts";
import * as SessionSearch from "./search/service.ts";

export const layerFenceGuard = FailoverService.layerAdapterFenceGuard;

export const layerControl = ControlService.layer;

export const layerPreOrchestration = Layer.mergeAll(
  SessionSearch.layer,
  FailoverService.layer,
  AutomationService.layer,
);

export const layer = Layer.mergeAll(layerControl, layerPreOrchestration);
