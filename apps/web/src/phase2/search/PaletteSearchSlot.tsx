import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  GrantEpoch,
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ScopedSearchInput,
  type ScopedSearchResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useContext, useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
import {
  phase2SearchResultsAtom,
  type Phase2Command,
  type Phase2PastSessions,
} from "../phase2UiState";

const MAX_ROWS = 8;
const MAX_QUERY_LENGTH = 200;
const SEARCH_DEBOUNCE_MS = 200;
const searchDisabledAtom = Atom.make(false).pipe(Atom.withLabel("phase2:search-disabled"));

export interface PaletteSearchCommands {
  readonly queryScoped: Phase2Command<ScopedSearchInput, ScopedSearchResult>;
}

function pastSessionsFrom(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  query: string,
  result: AsyncResult.AsyncResult<ScopedSearchResult, unknown>,
): Phase2PastSessions {
  // A failed query reads as a suppressed scope: nothing leaks, not even why.
  if (!AsyncResult.isSuccess(result)) {
    return {
      query,
      environmentId,
      grantEpoch: GrantEpoch.make(0),
      verificationState: "SUPPRESS_ALL",
      totalCount: 0,
      hits: [],
    };
  }
  return {
    ...result.value,
    query,
    environmentId,
    hits: result.value.hits.map((hit) => ({
      ...hit,
      title:
        registry.get(
          environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, hit.threadId)),
        )?.title ?? "",
      projectName:
        registry.get(environmentProjects.projectAtom(scopeProjectRef(environmentId, hit.projectId)))
          ?.title ?? "",
    })),
  };
}

export function PaletteSearchSlot(props: {
  readonly query: string;
  readonly environmentId?: EnvironmentId | null;
  readonly commands?: PaletteSearchCommands;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const results = useAtomValue(phase2SearchResultsAtom);
  const environmentId = props.environmentId ?? null;
  const queryScoped = props.commands?.queryScoped;
  const allowed = useAtomValue(queryScoped?.permissionAtom(environmentId) ?? searchDisabledAtom);
  const trimmed = props.query.trim();
  // Always re-ask on open: a cached hit may predate a grant revocation.
  const liveQuery =
    allowed && trimmed.length > 0 && trimmed.length <= MAX_QUERY_LENGTH ? props.query : null;
  const live = environmentId !== null && queryScoped !== undefined;
  const liveKey = `${environmentId}\0${props.query}`;
  // The keep-alive cache outlives the palette, so live mode shows only what this mount re-verified.
  const [verifiedKey, setVerifiedKey] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize debounced search query with external WS RPC
  useEffect(() => {
    if (liveQuery === null || environmentId === null || queryScoped === undefined) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void runAtomCommand(
        registry,
        queryScoped,
        { environmentId, input: { query: liveQuery.trim(), limit: MAX_ROWS } },
        { signal: controller.signal, reportFailure: false },
      ).then((result) => {
        if (controller.signal.aborted) return;
        registry.set(
          phase2SearchResultsAtom,
          pastSessionsFrom(registry, environmentId, liveQuery, result),
        );
        setVerifiedKey(`${environmentId}\0${liveQuery}`);
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [environmentId, liveQuery, queryScoped, registry]);

  if (
    results === null ||
    results.query !== props.query ||
    (live && (!allowed || liveQuery === null || verifiedKey !== liveKey)) ||
    (environmentId === null
      ? results.environmentId !== undefined
      : results.environmentId !== environmentId)
  ) {
    return null;
  }

  // A revoked grant or any hit without clean provenance hides every hit, its count and its rank.
  const suppressed =
    results.verificationState !== "EMIT" ||
    results.hits.some((hit) => hit.provenance.provenanceState !== "clean");
  if (!suppressed && results.hits.length === 0) return null;

  return (
    <div role="group" aria-label={gt`Past sessions`} className="px-2 py-1.5">
      <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
        <T>Past sessions</T>
      </div>
      {suppressed ? (
        <div className="px-2 py-1.5 text-sm text-muted-foreground">
          <T>Search unavailable for this scope</T>
        </div>
      ) : (
        results.hits.slice(0, MAX_ROWS).map((hit) => (
          <div
            key={`${hit.threadId}:${hit.sourceKind}`}
            className="flex min-w-0 items-center gap-2 px-2 py-1.5 text-sm"
          >
            <span className="min-w-0 flex-1 truncate">
              {hit.title === "" ? hit.snippet : `${hit.title} · ${hit.snippet}`}
            </span>
            <Badge variant="outline">
              {PROVIDER_DISPLAY_NAMES[hit.providerDriver] ?? hit.providerDriver}
            </Badge>
            {hit.projectName === "" ? null : <Badge variant="outline">{hit.projectName}</Badge>}
          </div>
        ))
      )}
    </div>
  );
}
