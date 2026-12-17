import { useAtomValue } from "@effect/atom-react";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { Badge } from "../../components/ui/badge";
import { phase2SearchResultsAtom } from "../phase2UiState";

const MAX_ROWS = 8;

export function PaletteSearchSlot(props: { readonly query: string }) {
  const gt = useGT();
  const results = useAtomValue(phase2SearchResultsAtom);
  if (results === null || results.query !== props.query) return null;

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
            <span className="min-w-0 flex-1 truncate">{`${hit.title} · ${hit.snippet}`}</span>
            <Badge variant="outline">
              {PROVIDER_DISPLAY_NAMES[hit.providerDriver] ?? hit.providerDriver}
            </Badge>
            <Badge variant="outline">{hit.projectName}</Badge>
          </div>
        ))
      )}
    </div>
  );
}
