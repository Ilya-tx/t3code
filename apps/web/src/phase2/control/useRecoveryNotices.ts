import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createPhase2ControlCommands } from "@t3tools/client-runtime/phase2/control";
import { createPhase2FailoverCommands } from "@t3tools/client-runtime/phase2/failover";
import type {
  AccountEpoch,
  EnvironmentId,
  FailoverStatus,
  FailoverStatusInput,
  LeaseGeneration,
  ParentEdgeId,
  ProviderDriverKind,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom, AsyncResult } from "effect/reactivity";
import { createContext, useContext, useEffect, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { Phase2BannerNotice, Phase2Command } from "../phase2UiState";

// Mirrors ReviewEdgeSummary from phase2.control.listReviewEdges until contracts carry it.
export interface ReviewEdge {
  readonly edgeId: ParentEdgeId;
  readonly childThreadId: ThreadId;
  readonly expectedLeaseGeneration: LeaseGeneration;
  readonly state: "UNKNOWN" | "RECONCILE" | "NEEDS_HUMAN_RECONCILE";
}

export interface RecoveryNoticeCommands {
  readonly listReviewEdges?: Phase2Command<
    { readonly threadId: ThreadId },
    { readonly edges: readonly ReviewEdge[] }
  >;
  readonly getStatus?: Phase2Command<FailoverStatusInput, FailoverStatus>;
}

// Optional until the control commands carry listReviewEdges; without it nothing shows.
const {
  listReviewEdges,
}: Pick<RecoveryNoticeCommands, "listReviewEdges"> & {
  readonly reconcileEdge: unknown;
} = createPhase2ControlCommands(connectionAtomRuntime);
const liveCommands: RecoveryNoticeCommands = {
  ...(listReviewEdges ? { listReviewEdges } : {}),
  getStatus: createPhase2FailoverCommands(connectionAtomRuntime).getStatus,
};

export type RecoveryNotice = Phase2BannerNotice & {
  readonly childThreadId?: ThreadId;
  /** The server refuses to settle these; Review opens the child instead. */
  readonly humanOnly?: boolean;
};

export interface RecoveryNotices {
  readonly notices: readonly RecoveryNotice[];
  readonly settle: (edgeId: ParentEdgeId, humanOnly: boolean) => void;
  readonly openChild: (childThreadId: ThreadId) => void;
}

/** Scoped notices for the banner slot, which mounts through the shared slot registry. */
export const RecoveryNoticesContext = createContext<RecoveryNotices | null>(null);

export interface RecoveryScope {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerDriver: ProviderDriverKind | null;
  /** The shown chat's provider entries; an account handle is its instance id. */
  readonly providerInstances: ReadonlyArray<
    Pick<ProviderInstanceEntry, "instanceId" | "driverKind" | "displayName">
  >;
  /** Epoch named by the server's failover-resume message, when the run continued. */
  readonly resumeEpoch: AccountEpoch | null;
}

/** A user-visible account name, never an id or an email address. */
function accountLabel(
  entries: RecoveryScope["providerInstances"],
  status: FailoverStatus,
): string | undefined {
  const entry = entries.find(
    (candidate) =>
      candidate.instanceId === status.activeHandleId &&
      candidate.driverKind === status.providerDriver,
  );
  const label = entry?.displayName.trim();
  return label && !label.includes("@") && label !== entry?.instanceId ? label : undefined;
}

const denied = Atom.make(false);
const quiet = { reportFailure: false, reportDefect: false } as const;

interface Loaded {
  readonly key: string;
  readonly edges: readonly ReviewEdge[];
  readonly status: FailoverStatus | null;
}

interface Settled {
  readonly key: string;
  readonly edges: ReadonlyMap<ParentEdgeId, "settled" | "human">;
}

export function useRecoveryNotices(
  scope: RecoveryScope | null,
  commands: RecoveryNoticeCommands = liveCommands,
): RecoveryNotices {
  const registry = useContext(RegistryContext);
  const navigate = useNavigate();
  const environmentId = scope?.environmentId ?? null;
  const threadId = scope?.threadId ?? null;
  const runId = scope?.runId ?? null;
  const providerDriver = scope?.providerDriver ?? null;
  const list = commands.listReviewEdges;
  const getStatus = commands.getStatus;
  const mayList = useAtomValue(list?.permissionAtom(environmentId) ?? denied);
  const mayStatus = useAtomValue(getStatus?.permissionAtom(environmentId) ?? denied);
  const resumeEpoch = scope?.resumeEpoch ?? null;
  // Permissions are part of the key, so a revoked read hides its result at once.
  const key = [environmentId, threadId, runId, providerDriver, resumeEpoch, mayList, mayStatus]
    .map(String)
    .join("\u0000");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [settled, setSettled] = useState<Settled | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one server read per run scope.
  useEffect(() => {
    if (environmentId === null || threadId === null || runId === null) return;
    const controller = new AbortController();
    const call = { ...quiet, signal: controller.signal };
    void Promise.all([
      list && mayList
        ? runAtomCommand(registry, list, { environmentId, input: { threadId } }, call)
        : null,
      getStatus && mayStatus && providerDriver !== null
        ? runAtomCommand(
            registry,
            getStatus,
            { environmentId, input: { threadId, providerDriver } },
            call,
          )
        : null,
    ]).then(([edges, status]) => {
      if (controller.signal.aborted) return;
      setLoaded({
        key,
        edges: edges && AsyncResult.isSuccess(edges) ? edges.value.edges : [],
        status: status && AsyncResult.isSuccess(status) ? status.value : null,
      });
    });
    return () => controller.abort();
  }, [
    registry,
    key,
    environmentId,
    threadId,
    runId,
    providerDriver,
    list,
    getStatus,
    mayList,
    mayStatus,
  ]);

  const settle = (edgeId: ParentEdgeId, humanOnly: boolean) =>
    setSettled((current) => {
      const edges = new Map(current?.key === key ? current.edges : []);
      edges.set(edgeId, humanOnly ? "human" : "settled");
      return { key, edges };
    });
  const openChild = (childThreadId: ThreadId) => {
    if (environmentId === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, childThreadId)),
    });
  };
  if (environmentId === null || threadId === null || runId === null || loaded?.key !== key) {
    return { notices: [], settle, openChild };
  }

  const marks = settled?.key === key ? settled.edges : null;
  const notices: RecoveryNotice[] = loaded.edges.flatMap((edge) => {
    const mark = marks?.get(edge.edgeId);
    if (mark === "settled") return [];
    return [
      {
        kind: "reconcile" as const,
        runId,
        edgeId: edge.edgeId,
        environmentId,
        expectedLeaseGeneration: edge.expectedLeaseGeneration,
        childThreadId: edge.childThreadId,
        humanOnly: edge.state === "NEEDS_HUMAN_RECONCILE" || mark === "human",
      },
    ];
  });
  // Only a confirmed rotation of this very run names an account.
  const status = loaded.status;
  const label =
    status !== null &&
    status.state === "ROTATED" &&
    status.threadId === threadId &&
    status.providerDriver === providerDriver &&
    status.activeRunId === runId &&
    (resumeEpoch === null || status.accountEpoch === resumeEpoch)
      ? accountLabel(scope?.providerInstances ?? [], status)
      : undefined;
  if (label !== undefined) notices.push({ kind: "failover", runId, accountLabel: label });
  return { notices, settle, openChild };
}
