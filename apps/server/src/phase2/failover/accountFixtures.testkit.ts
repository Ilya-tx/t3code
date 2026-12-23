import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";

export interface ProviderInstanceFixture {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly adapter?: ProviderAdapter.ProviderAdapter["Service"];
  readonly enabled?: boolean;
  readonly authStatus?: ServerProvider["auth"]["status"];
  readonly models?: ReadonlyArray<string>;
}

export const makeProviderInstanceFixture = (input: ProviderInstanceFixture): ProviderInstance => {
  const enabled = input.enabled ?? true;
  const snapshot: ServerProvider = {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled,
    installed: true,
    status: enabled ? "ready" : "disabled",
    auth: { status: input.authStatus ?? "authenticated" },
    version: null,
    checkedAt: "2026-12-16T12:00:00.000Z",
    models: (input.models ?? []).map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
  return {
    instanceId: input.instanceId,
    driverKind: input.driver,
    continuationIdentity: { driverKind: input.driver, continuationKey: input.instanceId },
    displayName: undefined,
    enabled,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed({ provider: input.driver, packageName: null, update: null }),
      getSnapshot: Effect.succeed(snapshot),
      refresh: Effect.succeed(snapshot),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: input.adapter ?? ({} as ProviderAdapter.ProviderAdapter["Service"]),
    textGeneration: TextGenerationOperations.fromRunner("Test", () => Effect.die("unused")),
  };
};

export const layerProviderInstances = (instances: ReadonlyArray<ProviderInstance>) =>
  Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        ...empty,
        listInstances: Effect.succeed(instances),
        getInstance: (id) =>
          Effect.succeed(instances.find((instance) => instance.instanceId === id)),
      }),
    ),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));
