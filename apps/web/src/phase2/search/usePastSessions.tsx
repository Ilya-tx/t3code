import { useAtomValue } from "@effect/atom-react";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { createSessionSearchQuery } from "@t3tools/client-runtime/phase2/search";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import { ArchiveIcon, MessageSquareIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteGroup } from "../../components/CommandPalette.logic";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentProjects } from "../../state/projects";
import { useDebouncedValue } from "../../state/queries";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";

const MAX_ROWS = 8;
/** Threads the palette already lists are dropped from the answer, so ask for spares. */
const REQUESTED_HITS = 30;
const MIN_QUERY_LENGTH = 2;
const MAX_QUERY_LENGTH = 200;
const SEARCH_DEBOUNCE_MS = 200;

const sessionSearch = createSessionSearchQuery(connectionAtomRuntime);

/** The query's hits with their project names. A failed search has none, so the group stays hidden. */
const pastSessionsAtom = Atom.family((key: string) => {
  const [environmentId, query] = JSON.parse(key) as [EnvironmentId | null, string];
  return Atom.make((get) => {
    if (environmentId === null || query.length < MIN_QUERY_LENGTH) return [];
    const result = get(sessionSearch({ environmentId, input: { query, limit: REQUESTED_HITS } }));
    if (!AsyncResult.isSuccess(result)) return [];
    return visibleLinkedThreads(
      result.value.hits.map((hit) => ({ ...hit, id: hit.threadId })),
      environmentId,
      get(environmentThreadShells.environmentThreadRefsAtom(environmentId)),
      get(environmentThreadShells.hiddenThreadKeysAtom),
      get(environmentThreadShells.anyEnvironmentHidingAtom),
    ).map((hit) => ({
      ...hit,
      ref: scopeThreadRef(environmentId, hit.threadId),
      project: get(environmentProjects.projectAtom(scopeProjectRef(environmentId, hit.projectId)))
        ?.title,
    }));
  }).pipe(Atom.withLabel("phase2:past-sessions"));
});

/** Archived threads, subagents, commands and tool calls that match, for threads not in `shown`. */
export function usePastSessionGroups(
  environmentId: EnvironmentId | null,
  query: string,
  shown: ReadonlyArray<CommandPaletteGroup>,
): ReadonlyArray<CommandPaletteGroup> {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const settledQuery = useDebouncedValue(
    query.trim().slice(0, MAX_QUERY_LENGTH),
    SEARCH_DEBOUNCE_MS,
  );
  const hits = useAtomValue(pastSessionsAtom(JSON.stringify([environmentId, settledQuery])));
  if (query === "") return [];
  const shownThreads = new Set(
    shown.flatMap((group) =>
      group.items.flatMap((item) => (item.threadRef ? [scopedThreadKey(item.threadRef)] : [])),
    ),
  );
  const items = hits
    .filter((hit) => !shownThreads.has(scopedThreadKey(hit.ref)))
    .slice(0, MAX_ROWS)
    .map((hit) => {
      const Icon = hit.archived ? ArchiveIcon : MessageSquareIcon;
      return {
        kind: "action" as const,
        value: `past-session:${scopedThreadKey(hit.ref)}`,
        searchTerms: [],
        title: hit.title,
        description: hit.project === undefined ? hit.snippet : `${hit.project} · ${hit.snippet}`,
        descriptionBelow: true,
        timestamp: formatRelativeTimeLabel(hit.createdAt, messages),
        icon: <Icon className={ITEM_ICON_CLASS} />,
        run: () =>
          navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(hit.ref),
            state: { openArchived: true },
          }),
      };
    });
  return items.length === 0 ? [] : [{ value: "past-sessions", label: gt`Past sessions`, items }];
}
