import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as AutomationService from "./automation/service.ts";
import * as HostStdioSecretMcpExecutor from "./control/HostStdioSecretMcpExecutor.ts";
import * as ControlService from "./control/service.ts";
import * as FailoverService from "./failover/service.ts";
import * as SearchService from "./search/service.ts";

const provideIfMissing = <I, S, E, RIn>(
  service: Context.Service<I, S>,
  fallback: Layer.Layer<I, E, RIn>,
): Layer.Layer<I, E, RIn> =>
  Layer.unwrap(
    Effect.map(Effect.serviceOption(service), (existing) =>
      Option.isSome(existing) ? Layer.succeed(service, existing.value) : fallback,
    ),
  );

export const layerFenceGuard = FailoverService.layerAdapterFenceGuard;

export const layerControl = ControlService.layer.pipe(
  Layer.provide(
    provideIfMissing(ControlService.SecretMcpExecutor, HostStdioSecretMcpExecutor.layer),
  ),
);

export const layerPreOrchestration = Layer.mergeAll(
  SearchService.layer,
  FailoverService.layer,
  AutomationService.layer,
);

export const layer = Layer.mergeAll(layerControl, layerPreOrchestration);
