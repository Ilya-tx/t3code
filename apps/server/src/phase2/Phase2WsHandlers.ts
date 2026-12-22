import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as RpcGroup from "effect/rpc/RpcGroup";

import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import * as AutomationService from "./automation/service.ts";
import * as ControlService from "./control/service.ts";
import * as LiveRelease from "./failover/liveRelease.ts";
import * as FailoverService from "./failover/service.ts";
import * as SessionSearch from "./search/service.ts";

export const PHASE2_WS_RPC_TAGS = [
  WS_METHODS.phase2ControlRespondApproval,
  WS_METHODS.phase2ControlReconcileEdge,
  WS_METHODS.phase2ControlListReviewEdges,
  WS_METHODS.phase2SearchSessions,
  WS_METHODS.phase2FailoverGetStatus,
  WS_METHODS.phase2FailoverSwitchHumanAccount,
  WS_METHODS.phase2AutomationIngestEvent,
  WS_METHODS.phase2AutomationReadJobMemory,
  WS_METHODS.phase2AutomationWriteJobMemory,
  WS_METHODS.phase2AutomationDisable,
] as const;

const ServerWsRpcGroup = WsRpcGroup.middleware(RpcInstrumentation.RpcInstrumentation);
type ServerWsRpc = RpcGroup.Rpcs<typeof ServerWsRpcGroup>;
type Phase2WsRpcTag = (typeof PHASE2_WS_RPC_TAGS)[number];
const phase2TagSet = new Set<string>(PHASE2_WS_RPC_TAGS);

const Phase2WsRpcGroup = RpcGroup.make(
  ...Array.from(ServerWsRpcGroup.requests.values()).filter(
    (rpc): rpc is Extract<ServerWsRpc, { readonly _tag: Phase2WsRpcTag }> =>
      phase2TagSet.has(rpc._tag),
  ),
);

export const layer = Phase2WsRpcGroup.toLayer(
  Effect.gen(function* () {
    const control = yield* ControlService.TaskControlService;
    const search = yield* SessionSearch.SessionSearch;
    const failover = yield* FailoverService.AccountFailoverService;
    const liveFailoverDeps = yield* LiveRelease.captureLiveFailoverDeps;
    const automation = yield* AutomationService.AutomationTriggerService;

    return Phase2WsRpcGroup.of({
      [WS_METHODS.phase2ControlRespondApproval]: (input) => control.respondApproval(input),
      [WS_METHODS.phase2ControlReconcileEdge]: (input) => control.reconcileEdge(input),
      [WS_METHODS.phase2ControlListReviewEdges]: (input) => control.listReviewEdges(input),
      [WS_METHODS.phase2SearchSessions]: (input) => search.search(input),
      [WS_METHODS.phase2FailoverGetStatus]: (input) =>
        LiveRelease.getLiveStatus(failover, input, liveFailoverDeps),
      [WS_METHODS.phase2FailoverSwitchHumanAccount]: (input) =>
        LiveRelease.releaseLiveHumanAccount(failover, input, liveFailoverDeps),
      [WS_METHODS.phase2AutomationIngestEvent]: (input) => automation.ingestEvent(input),
      [WS_METHODS.phase2AutomationReadJobMemory]: (input) => automation.readJobMemory(input),
      [WS_METHODS.phase2AutomationWriteJobMemory]: (input) => automation.writeJobMemory(input),
      [WS_METHODS.phase2AutomationDisable]: (input) => automation.disableAutomation(input),
    });
  }),
);
