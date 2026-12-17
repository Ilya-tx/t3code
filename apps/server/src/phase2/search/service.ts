import {
  GrantEpoch,
  IsoDateTime,
  type GrantSearchScopeInput,
  type GrantSearchScopeResult,
  type ProjectId,
  ProviderDriverKind,
  type ReclassifySearchScopeInput,
  type ReclassifySearchScopeResult,
  type ScopedSearchError,
  type ScopedSearchHit,
  type ScopedSearchInput,
  type ScopedSearchResult,
  SearchGrantRevokedError,
  type SensitivityScope,
  type SyncSearchIncrementalInput,
  type SyncSearchIncrementalResult,
  type ThreadId,
  UnknownProvenanceError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { scrubSecrets } from "./SecretScrubber.ts";
import {
  computePrefixHash,
  openSidecarStore,
  type SearchableSensitivityScope,
  type SearchSourceKind,
  type SidecarDocumentInput,
} from "./SidecarStore.ts";
import * as SearchTestHooks from "./testHooks.ts";

export class ScopedSearchService extends Context.Service<
  ScopedSearchService,
  {
    readonly syncIncremental: (
      input: SyncSearchIncrementalInput,
    ) => Effect.Effect<SyncSearchIncrementalResult, ScopedSearchError>;
    readonly queryScoped: (
      input: ScopedSearchInput,
    ) => Effect.Effect<ScopedSearchResult, ScopedSearchError>;
    readonly grantScope: (
      input: GrantSearchScopeInput,
    ) => Effect.Effect<GrantSearchScopeResult, ScopedSearchError>;
    readonly reclassifyScope: (
      input: ReclassifySearchScopeInput,
    ) => Effect.Effect<ReclassifySearchScopeResult, ScopedSearchError>;
  }
>()("t3/phase2/search/service/ScopedSearchService") {}

const MAX_SNIPPET_LENGTH = 240;
const MAX_CACHE_ENTRIES = 128;
const MAX_STRUCTURED_PAYLOAD_CHARS = 16_384;
const SNIPPET_LEAD = 48;
const QUERY_CATCHUP_MAX_ENTRIES = 200;

const decodeIsoDateTimeOption = Schema.decodeUnknownOption(IsoDateTime);
const decodeProviderDriverOption = Schema.decodeUnknownOption(ProviderDriverKind);
const decodeSensitivityScopeOption = Schema.decodeUnknownOption(
  Schema.Literals(["internal_engineering", "client_confidential", "restricted_secret"]),
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;

const serializeStructuredValue = (value: unknown): string | undefined => {
  const direct = asNonEmptyString(value);
  if (direct !== undefined) {
    return direct.length > MAX_STRUCTURED_PAYLOAD_CHARS
      ? direct.slice(0, MAX_STRUCTURED_PAYLOAD_CHARS)
      : direct;
  }
  if (typeof value === "object" && value !== null) {
    try {
      const serialized = JSON.stringify(value);
      if (serialized === undefined || serialized === "{}" || serialized === "[]") {
        return undefined;
      }
      return serialized.length > MAX_STRUCTURED_PAYLOAD_CHARS
        ? serialized.slice(0, MAX_STRUCTURED_PAYLOAD_CHARS)
        : serialized;
    } catch {
      return undefined;
    }
  }
  return undefined;
};

const parseJsonObject = (raw: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const isSearchableScope = (scope: SensitivityScope): scope is SearchableSensitivityScope =>
  scope === "internal_engineering" || scope === "client_confidential";

const resolveProviderDriver = (
  defaultProvider: string,
  threadPayloadJson: string,
): ProviderDriverKind => {
  const payload = parseJsonObject(threadPayloadJson);
  const candidate = asNonEmptyString(payload?.driver) ?? defaultProvider;
  return Option.getOrElse(decodeProviderDriverOption(candidate), () =>
    ProviderDriverKind.make(defaultProvider),
  );
};

const extractMessageText = (searchText: string | null, payloadJson: string): string | null => {
  const direct = asNonEmptyString(searchText);
  if (direct !== undefined) {
    return direct;
  }
  const payload = parseJsonObject(payloadJson);
  return asNonEmptyString(payload?.text) ?? null;
};

const extractTurnItemDocument = (
  itemType: string,
  fallbackUpdatedAt: string,
  payloadJson: string,
): {
  readonly sourceKind: "turn_item" | "subagent";
  readonly text: string;
  readonly createdAt: string | null;
} | null => {
  // Never index secret prompts or credential-bearing request items.
  if (itemType === "secret_request") {
    return null;
  }
  const payload = parseJsonObject(payloadJson);
  if (payload === null || payload.streaming === true) {
    return null;
  }

  const title = asNonEmptyString(payload.title);
  const rawCreatedAt =
    asNonEmptyString(payload.completedAt) ??
    asNonEmptyString(payload.startedAt) ??
    asNonEmptyString(payload.updatedAt) ??
    fallbackUpdatedAt;
  const createdAt = Option.getOrNull(decodeIsoDateTimeOption(rawCreatedAt));

  let sourceKind: "turn_item" | "subagent" = "turn_item";
  const parts: Array<string | undefined> = [title];

  switch (itemType) {
    case "subagent": {
      sourceKind = "subagent";
      parts.push(
        asNonEmptyString(payload.prompt),
        asNonEmptyString(payload.progress),
        asNonEmptyString(payload.result),
      );
      break;
    }
    case "command_execution": {
      parts.push(
        asNonEmptyString(payload.description),
        asNonEmptyString(payload.input),
        asNonEmptyString(payload.output),
      );
      break;
    }
    case "reasoning":
    case "assistant_message":
    case "user_message": {
      parts.push(asNonEmptyString(payload.text));
      break;
    }
    case "proposed_plan": {
      parts.push(asNonEmptyString(payload.markdown));
      break;
    }
    case "file_change": {
      parts.push(asNonEmptyString(payload.fileName), asNonEmptyString(payload.diffStr));
      break;
    }
    case "file_search": {
      parts.push(asNonEmptyString(payload.pattern));
      break;
    }
    case "web_search": {
      if (Array.isArray(payload.patterns)) {
        for (const entry of payload.patterns) {
          parts.push(asNonEmptyString(entry));
        }
      }
      break;
    }
    case "dynamic_tool": {
      parts.push(
        asNonEmptyString(payload.toolName),
        serializeStructuredValue(payload.input),
        serializeStructuredValue(payload.output),
      );
      break;
    }
    case "error": {
      if (isRecord(payload.failure)) {
        parts.push(asNonEmptyString(payload.failure.message));
      }
      break;
    }
    case "compaction":
    case "handoff": {
      parts.push(asNonEmptyString(payload.summary));
      break;
    }
    case "system_notice":
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "notification": {
      parts.push(asNonEmptyString(payload.message), asNonEmptyString(payload.detail));
      break;
    }
    default: {
      parts.push(
        asNonEmptyString(payload.text),
        asNonEmptyString(payload.description),
        asNonEmptyString(payload.summary),
        asNonEmptyString(payload.output),
      );
      break;
    }
  }

  const text = parts
    .filter((part): part is string => part !== undefined)
    .join("\n")
    .trim();
  if (text.length === 0) {
    return null;
  }
  return { sourceKind, text, createdAt };
};

const stripControlChars = (input: string, preserveWhitespace: boolean): string => {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    const isWhitespace =
      code === 0x09 || code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d;
    if ((code < 0x20 && !(preserveWhitespace && isWhitespace)) || code === 0x7f) {
      continue;
    }
    out += input[i]!;
  }
  return out;
};

const tokenizeQueryTerms = (rawQuery: string): ReadonlyArray<string> =>
  stripControlChars(rawQuery, true)
    .trim()
    .split(/\s+/)
    .map((term) => stripControlChars(term, false))
    .filter((term) => term.length > 0);

const toFts5MatchQuery = (rawQuery: string): string | null => {
  const terms = tokenizeQueryTerms(rawQuery);
  if (terms.length === 0) {
    return null;
  }
  // Prefix '*' lets exact compound tokens match even when followed by sentence punctuation like '.'.
  return terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(" ");
};

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

const buildSnippet = (scrubbedBody: string, rawQuery: string): string => {
  const flat = scrubbedBody.replace(/\s+/g, " ").trim();
  if (flat.length <= MAX_SNIPPET_LENGTH) {
    return flat.length > 0 ? flat : "[empty]";
  }

  const lowered = flat.toLowerCase();
  const terms = tokenizeQueryTerms(rawQuery);
  let matchIndex = -1;
  for (const term of terms) {
    const idx = lowered.indexOf(term.toLowerCase());
    if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) {
      matchIndex = idx;
    }
  }

  let start = matchIndex > SNIPPET_LEAD ? matchIndex - SNIPPET_LEAD : 0;
  if (start > 0) {
    const nextSpace = flat.indexOf(" ", start);
    if (nextSpace !== -1 && nextSpace < matchIndex) {
      start = nextSpace + 1;
    }
    while (start < flat.length && isLowSurrogate(flat.charCodeAt(start))) {
      start += 1;
    }
  }

  const hasPrefixEllipsis = start > 0;
  const maxContentBudget = MAX_SNIPPET_LENGTH - (hasPrefixEllipsis ? 1 : 0) - 1;
  let end = Math.min(flat.length, start + maxContentBudget);
  if (end < flat.length && end > start && isHighSurrogate(flat.charCodeAt(end - 1))) {
    end -= 1;
  }
  const hasSuffixEllipsis = end < flat.length;
  if (!hasSuffixEllipsis && hasPrefixEllipsis) {
    end = flat.length;
  }

  const slice = flat.slice(start, end).trim();
  const formatted = `${hasPrefixEllipsis ? "…" : ""}${slice}${hasSuffixEllipsis ? "…" : ""}`;
  return formatted.slice(0, MAX_SNIPPET_LENGTH);
};

interface AllowedPartition {
  readonly projectId: ProjectId;
  readonly sensitivityScope: SearchableSensitivityScope;
}

interface TableWatermark {
  readonly lastRowid: number;
  readonly lastUpdatedAt: string;
  readonly lastOrdinal: number;
  readonly lastTieId: string;
}

const EMPTY_WATERMARK: TableWatermark = {
  lastRowid: 0,
  lastUpdatedAt: "",
  lastOrdinal: 0,
  lastTieId: "",
};

const parseWatermark = (raw: string | undefined): TableWatermark => {
  if (raw === undefined) return EMPTY_WATERMARK;
  const parsed = parseJsonObject(raw);
  if (parsed === null) return EMPTY_WATERMARK;
  const lastRowid =
    typeof parsed.lastRowid === "number" &&
    Number.isInteger(parsed.lastRowid) &&
    parsed.lastRowid >= 0
      ? parsed.lastRowid
      : 0;
  const lastUpdatedAt = typeof parsed.lastUpdatedAt === "string" ? parsed.lastUpdatedAt : "";
  const lastOrdinal =
    typeof parsed.lastOrdinal === "number" && Number.isInteger(parsed.lastOrdinal)
      ? parsed.lastOrdinal
      : 0;
  const lastTieId = typeof parsed.lastTieId === "string" ? parsed.lastTieId : "";
  return { lastRowid, lastUpdatedAt, lastOrdinal, lastTieId };
};

const formatWatermark = (wm: TableWatermark): string => JSON.stringify(wm);

interface MutableWatermark {
  lastRowid: number;
  lastUpdatedAt: string;
  lastOrdinal: number;
  lastTieId: string;
}

const cloneMutableWatermark = (wm: TableWatermark): MutableWatermark => ({
  lastRowid: wm.lastRowid,
  lastUpdatedAt: wm.lastUpdatedAt,
  lastOrdinal: wm.lastOrdinal,
  lastTieId: wm.lastTieId,
});

const advanceWatermark = (
  wm: MutableWatermark,
  rowid: number,
  updatedAt: string,
  ordinal: number,
  tieId: string,
): void => {
  if (rowid > wm.lastRowid) {
    wm.lastRowid = rowid;
  }
  if (updatedAt > wm.lastUpdatedAt) {
    wm.lastUpdatedAt = updatedAt;
    wm.lastOrdinal = ordinal;
    wm.lastTieId = tieId;
  } else if (
    updatedAt === wm.lastUpdatedAt &&
    (ordinal > wm.lastOrdinal || (ordinal === wm.lastOrdinal && tieId > wm.lastTieId))
  ) {
    wm.lastOrdinal = ordinal;
    wm.lastTieId = tieId;
  }
};

const hashAllowedPartitions = (partitions: ReadonlyArray<AllowedPartition>): string =>
  computePrefixHash(
    [...partitions]
      .map((entry) => `${entry.projectId}\0${entry.sensitivityScope}`)
      .sort()
      .join("\n"),
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const testHooks = yield* Effect.serviceOption(SearchTestHooks.ScopedSearchTestHooks);

  const sidecar = yield* Effect.acquireRelease(
    Effect.sync(() =>
      openSidecarStore(Option.isSome(serverConfig) ? serverConfig.value.stateDir : undefined),
    ),
    (store) => Effect.sync(() => store.close()),
  );

  const mutationSemaphore = Semaphore.makeUnsafe(1);
  const queryCache = new Map<string, ScopedSearchResult>();

  const setCachedResult = (key: string, value: ScopedSearchResult) => {
    queryCache.delete(key);
    queryCache.set(key, value);
    if (queryCache.size > MAX_CACHE_ENTRIES) {
      const oldest = queryCache.keys().next().value;
      if (oldest !== undefined) {
        queryCache.delete(oldest);
      }
    }
  };

  const readCurrentEpoch = Effect.fnUntraced(function* () {
    const rows = yield* sql<{ readonly max_epoch: number | null }>`
      SELECT MAX(epoch) AS max_epoch FROM (
        SELECT MAX(grant_epoch) AS epoch FROM phase2_scope_provenance
        UNION ALL
        SELECT MAX(grant_epoch) AS epoch FROM phase2_search_grants
      )
    `.pipe(Effect.orDie);
    return Number(rows[0]?.max_epoch ?? 0);
  });

  const readProvenanceMap = Effect.fnUntraced(function* () {
    const rows = yield* sql<{
      readonly project_id: ProjectId;
      readonly sensitivity_scope: string;
      readonly grant_epoch: number;
    }>`
      SELECT project_id, sensitivity_scope, grant_epoch
      FROM phase2_scope_provenance
    `.pipe(Effect.orDie);

    const map = new Map<
      ProjectId,
      { readonly sensitivityScope: SensitivityScope; readonly grantEpoch: number }
    >();
    for (const row of rows) {
      const parsed = decodeSensitivityScopeOption(row.sensitivity_scope);
      if (Option.isSome(parsed)) {
        map.set(row.project_id, {
          sensitivityScope: parsed.value,
          grantEpoch: Number(row.grant_epoch),
        });
      }
    }
    return map;
  });

  const readActiveGrantsMap = Effect.fnUntraced(function* (principalId: string) {
    const rows = yield* sql<{
      readonly project_id: ProjectId;
      readonly sensitivity_scope: string;
      readonly grant_epoch: number;
    }>`
      SELECT g.project_id, g.sensitivity_scope, g.grant_epoch
      FROM phase2_search_grants AS g
      INNER JOIN phase2_scope_provenance AS p
        ON p.project_id = g.project_id
      WHERE g.principal_id = ${principalId}
        AND g.revoked_at IS NULL
        AND g.sensitivity_scope = p.sensitivity_scope
        AND p.sensitivity_scope IN ('internal_engineering', 'client_confidential')
    `.pipe(Effect.orDie);

    const map = new Map<ProjectId, SearchableSensitivityScope>();
    for (const row of rows) {
      const parsed = decodeSensitivityScopeOption(row.sensitivity_scope);
      if (Option.isSome(parsed) && isSearchableScope(parsed.value)) {
        map.set(row.project_id, parsed.value);
      }
    }
    return map;
  });

  const readLiveThreadProjects = Effect.fnUntraced(function* (threadIds: ReadonlyArray<ThreadId>) {
    const map = new Map<ThreadId, ProjectId>();
    if (threadIds.length === 0) {
      return map;
    }
    const uniqueThreadIds = [...new Set(threadIds)];
    const rows = yield* sql<{
      readonly thread_id: ThreadId;
      readonly project_id: ProjectId;
    }>`
      SELECT thread_id, project_id
      FROM orchestration_v2_projection_threads
      WHERE thread_id IN ${sql.in(uniqueThreadIds)}
        AND deleted_at IS NULL
    `.pipe(Effect.orDie);
    for (const row of rows) {
      map.set(row.thread_id, row.project_id);
    }
    return map;
  });

  const reclassifyScope = Effect.fn("Phase2Search.reclassifyScope")(function* (
    input: ReclassifySearchScopeInput,
  ) {
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    return yield* mutationSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const existing = yield* sql<{ readonly sensitivity_scope: string }>`
                SELECT sensitivity_scope FROM phase2_scope_provenance WHERE project_id = ${input.projectId}
              `;
              const previousScope = existing[0]?.sensitivity_scope;
              const currentEpoch = yield* readCurrentEpoch();
              const nextEpoch = GrantEpoch.make(currentEpoch + 1);
              yield* sql`
                INSERT INTO phase2_scope_provenance (project_id, sensitivity_scope, grant_epoch, updated_at)
                VALUES (${input.projectId}, ${input.sensitivityScope}, ${nextEpoch}, ${updatedAt})
                ON CONFLICT(project_id) DO UPDATE SET
                  sensitivity_scope = excluded.sensitivity_scope,
                  grant_epoch = excluded.grant_epoch,
                  updated_at = excluded.updated_at
              `;
              return {
                previousScope,
                grantEpoch: nextEpoch,
              };
            }),
          )
          .pipe(Effect.orDie);

        if (result.previousScope !== undefined && result.previousScope !== input.sensitivityScope) {
          sidecar.purgeProject(input.projectId);
        } else if (input.sensitivityScope === "restricted_secret") {
          sidecar.purgeProject(input.projectId);
        }
        if (result.previousScope !== input.sensitivityScope) {
          sidecar.clearWatermarks();
        }
        queryCache.clear();

        return {
          projectId: input.projectId,
          sensitivityScope: input.sensitivityScope,
          grantEpoch: result.grantEpoch,
          updatedAt,
        } satisfies ReclassifySearchScopeResult;
      }),
    );
  });

  const grantScope = Effect.fn("Phase2Search.grantScope")(function* (input: GrantSearchScopeInput) {
    const isRevoke = input.revoke === true;
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    return yield* mutationSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const provRows = yield* sql<{ readonly sensitivity_scope: string }>`
                SELECT sensitivity_scope FROM phase2_scope_provenance WHERE project_id = ${input.projectId}
              `;
              const provenance = provRows[0];

              if (!isRevoke) {
                if (provenance === undefined) {
                  return yield* new UnknownProvenanceError({
                    projectId: input.projectId,
                    provenanceState: "unknown",
                  });
                }
                if (
                  provenance.sensitivity_scope === "restricted_secret" ||
                  input.sensitivityScope === "restricted_secret"
                ) {
                  return yield* new UnknownProvenanceError({
                    projectId: input.projectId,
                    provenanceState: "unknown",
                  });
                }
                if (provenance.sensitivity_scope !== input.sensitivityScope) {
                  return yield* new UnknownProvenanceError({
                    projectId: input.projectId,
                    provenanceState: "mixed",
                  });
                }
              }

              const currentEpoch = yield* readCurrentEpoch();
              const nextEpoch = GrantEpoch.make(currentEpoch + 1);
              const revokedAt = isRevoke ? nowIso : null;

              yield* sql`
                INSERT INTO phase2_search_grants (
                  principal_id,
                  project_id,
                  sensitivity_scope,
                  grant_epoch,
                  revoked_at
                )
                VALUES (
                  ${input.principalId},
                  ${input.projectId},
                  ${input.sensitivityScope},
                  ${nextEpoch},
                  ${revokedAt}
                )
                ON CONFLICT(principal_id, project_id) DO UPDATE SET
                  sensitivity_scope = excluded.sensitivity_scope,
                  grant_epoch = excluded.grant_epoch,
                  revoked_at = excluded.revoked_at
              `;

              return {
                principalId: input.principalId,
                projectId: input.projectId,
                sensitivityScope: input.sensitivityScope,
                grantEpoch: nextEpoch,
                revokedAt,
              } satisfies GrantSearchScopeResult;
            }),
          )
          .pipe(Effect.catchTags({ SqlError: (error) => Effect.die(error) }));

        queryCache.clear();
        return result;
      }),
    );
  });

  const syncIncremental = Effect.fn("Phase2Search.syncIncremental")(function* (
    input: SyncSearchIncrementalInput,
  ) {
    const provenanceMap = yield* readProvenanceMap();
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const maxEntries = input.maxEntries;
    const scopedProjectId = input.projectId;
    const wmPrefix =
      scopedProjectId === undefined ? "watermark:" : `watermark:project:${scopedProjectId}:`;
    const msgWmKey = `${wmPrefix}messages`;
    const itemWmKey = `${wmPrefix}turn_items`;
    const threadWmKey = "watermark:threads";

    const readWatermark = (key: string): TableWatermark =>
      parseWatermark(sidecar.getCursor(key)?.seqOrOffset);

    const threadWm = readWatermark(threadWmKey);
    const threadDeltaRows = yield* sql<{
      readonly rowid: number;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly updatedAt: string;
      readonly deletedAt: string | null;
    }>`
      SELECT
        t.rowid AS rowid,
        t.thread_id AS threadId,
        t.project_id AS projectId,
        t.updated_at AS updatedAt,
        t.deleted_at AS deletedAt
      FROM orchestration_v2_projection_threads AS t
      WHERE t.rowid > ${threadWm.lastRowid}
         OR t.updated_at > ${threadWm.lastUpdatedAt}
         OR (t.updated_at = ${threadWm.lastUpdatedAt} AND t.thread_id > ${threadWm.lastTieId})
         OR (t.deleted_at IS NOT NULL AND t.deleted_at > ${threadWm.lastUpdatedAt})
      ORDER BY t.rowid ASC
    `.pipe(Effect.orDie);

    const threadsToPurge = new Set<ThreadId>();
    let resetDocWatermarks = false;
    const nextThreadWm = cloneMutableWatermark(threadWm);

    for (const row of threadDeltaRows) {
      const effectiveUpdatedAt =
        row.deletedAt !== null && row.deletedAt > row.updatedAt ? row.deletedAt : row.updatedAt;
      advanceWatermark(nextThreadWm, row.rowid, effectiveUpdatedAt, 0, row.threadId);

      if (row.deletedAt !== null) {
        threadsToPurge.add(row.threadId);
        continue;
      }
      const prov = provenanceMap.get(row.projectId);
      if (prov === undefined || !isSearchableScope(prov.sensitivityScope)) {
        threadsToPurge.add(row.threadId);
        continue;
      }
      const indexedProj = sidecar.getThreadProjectId(row.threadId);
      if (indexedProj !== undefined && indexedProj !== row.projectId) {
        threadsToPurge.add(row.threadId);
        resetDocWatermarks = true;
      }
    }

    const msgWm = resetDocWatermarks ? EMPTY_WATERMARK : readWatermark(msgWmKey);
    const itemWm = resetDocWatermarks ? EMPTY_WATERMARK : readWatermark(itemWmKey);
    const fetchLimit = maxEntries === undefined ? -1 : Math.max(maxEntries * 2, 200);
    const projectFilterSql =
      scopedProjectId === undefined ? sql`1 = 1` : sql`t.project_id = ${scopedProjectId}`;

    interface MessageSyncRow {
      readonly rowid: number;
      readonly messageId: string;
      readonly threadId: ThreadId;
      readonly createdAt: string;
      readonly updatedAt: string;
      readonly searchText: string | null;
      readonly messagePayloadJson: string;
      readonly projectId: ProjectId;
      readonly defaultProvider: string;
      readonly threadPayloadJson: string;
    }

    interface TurnItemSyncRow {
      readonly rowid: number;
      readonly turnItemId: string;
      readonly threadId: ThreadId;
      readonly ordinal: number;
      readonly itemType: string;
      readonly updatedAt: string;
      readonly itemPayloadJson: string;
      readonly projectId: ProjectId;
      readonly defaultProvider: string;
      readonly threadPayloadJson: string;
    }

    interface PendingDoc {
      readonly sourceKey: string;
      readonly projectId: ProjectId;
      readonly sensitivityScope: SearchableSensitivityScope;
      readonly threadId: ThreadId;
      readonly providerDriver: ProviderDriverKind;
      readonly sourceKind: SearchSourceKind;
      readonly createdAt: string | null;
      readonly rawText: string;
      readonly seqOrOffset: string;
    }

    const candidateDocs: Array<PendingDoc> = [];
    let skippedUnknownProvenance = 0;
    let hitMaxEntries = false;
    let plannedIndexedCount = 0;

    const tryQueueDoc = (doc: PendingDoc): boolean => {
      if (maxEntries !== undefined && plannedIndexedCount >= maxEntries) {
        hitMaxEntries = true;
        return false;
      }
      const prefixHash = computePrefixHash(
        `${doc.projectId}\0${doc.sensitivityScope}\0${doc.threadId}\0${doc.providerDriver}\0${doc.sourceKind}\0${doc.rawText}`,
      );
      const cursor = sidecar.getCursor(doc.sourceKey);
      if (
        !threadsToPurge.has(doc.threadId) &&
        cursor !== undefined &&
        cursor.seqOrOffset === doc.seqOrOffset &&
        cursor.prefixHash === prefixHash
      ) {
        return true;
      }
      candidateDocs.push(doc);
      plannedIndexedCount += 1;
      return true;
    };

    const nextMsgWm = cloneMutableWatermark(msgWm);
    if (msgWm.lastRowid > 0) {
      const msgUpdates = yield* sql<MessageSyncRow>`
        SELECT
          m.rowid AS rowid,
          m.message_id AS messageId,
          m.thread_id AS threadId,
          m.created_at AS createdAt,
          m.updated_at AS updatedAt,
          m.search_text AS searchText,
          m.payload_json AS messagePayloadJson,
          t.project_id AS projectId,
          t.default_provider AS defaultProvider,
          t.payload_json AS threadPayloadJson
        FROM orchestration_v2_projection_messages AS m
        INNER JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = m.thread_id
        WHERE m.streaming = 0
          AND t.deleted_at IS NULL
          AND ${projectFilterSql}
          AND m.rowid <= ${msgWm.lastRowid}
          AND (
            m.updated_at > ${msgWm.lastUpdatedAt}
            OR (m.updated_at = ${msgWm.lastUpdatedAt} AND m.message_id > ${msgWm.lastTieId})
          )
        ORDER BY m.updated_at ASC, m.message_id ASC
        LIMIT ${fetchLimit}
      `.pipe(Effect.orDie);

      for (const row of msgUpdates) {
        if (maxEntries !== undefined && plannedIndexedCount >= maxEntries) {
          hitMaxEntries = true;
          break;
        }
        const rawText = extractMessageText(row.searchText, row.messagePayloadJson);
        if (rawText !== null) {
          const prov = provenanceMap.get(row.projectId);
          if (prov === undefined) {
            skippedUnknownProvenance += 1;
          } else if (isSearchableScope(prov.sensitivityScope)) {
            const queued = tryQueueDoc({
              sourceKey: `msg:${row.messageId}`,
              projectId: row.projectId,
              sensitivityScope: prov.sensitivityScope,
              threadId: row.threadId,
              providerDriver: resolveProviderDriver(row.defaultProvider, row.threadPayloadJson),
              sourceKind: "message",
              createdAt: Option.getOrNull(decodeIsoDateTimeOption(row.createdAt)),
              rawText,
              seqOrOffset: `${row.updatedAt}|${Buffer.byteLength(rawText, "utf8")}`,
            });
            if (!queued) break;
          }
        }
        advanceWatermark(nextMsgWm, 0, row.updatedAt, 0, row.messageId);
      }
    }

    if (!hitMaxEntries) {
      const msgInserts = yield* sql<MessageSyncRow>`
        SELECT
          m.rowid AS rowid,
          m.message_id AS messageId,
          m.thread_id AS threadId,
          m.created_at AS createdAt,
          m.updated_at AS updatedAt,
          m.search_text AS searchText,
          m.payload_json AS messagePayloadJson,
          t.project_id AS projectId,
          t.default_provider AS defaultProvider,
          t.payload_json AS threadPayloadJson
        FROM orchestration_v2_projection_messages AS m
        INNER JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = m.thread_id
        WHERE m.streaming = 0
          AND t.deleted_at IS NULL
          AND ${projectFilterSql}
          AND m.rowid > ${msgWm.lastRowid}
        ORDER BY m.rowid ASC
        LIMIT ${fetchLimit}
      `.pipe(Effect.orDie);

      for (const row of msgInserts) {
        if (maxEntries !== undefined && plannedIndexedCount >= maxEntries) {
          hitMaxEntries = true;
          break;
        }
        const rawText = extractMessageText(row.searchText, row.messagePayloadJson);
        if (rawText !== null) {
          const prov = provenanceMap.get(row.projectId);
          if (prov === undefined) {
            skippedUnknownProvenance += 1;
          } else if (isSearchableScope(prov.sensitivityScope)) {
            const queued = tryQueueDoc({
              sourceKey: `msg:${row.messageId}`,
              projectId: row.projectId,
              sensitivityScope: prov.sensitivityScope,
              threadId: row.threadId,
              providerDriver: resolveProviderDriver(row.defaultProvider, row.threadPayloadJson),
              sourceKind: "message",
              createdAt: Option.getOrNull(decodeIsoDateTimeOption(row.createdAt)),
              rawText,
              seqOrOffset: `${row.updatedAt}|${Buffer.byteLength(rawText, "utf8")}`,
            });
            if (!queued) break;
          }
        }
        advanceWatermark(nextMsgWm, row.rowid, row.updatedAt, 0, row.messageId);
      }
    }

    const nextItemWm = cloneMutableWatermark(itemWm);
    if (!hitMaxEntries && itemWm.lastRowid > 0) {
      const itemUpdates = yield* sql<TurnItemSyncRow>`
        SELECT
          ti.rowid AS rowid,
          ti.turn_item_id AS turnItemId,
          ti.thread_id AS threadId,
          ti.ordinal AS ordinal,
          ti.type AS itemType,
          ti.updated_at AS updatedAt,
          ti.payload_json AS itemPayloadJson,
          t.project_id AS projectId,
          t.default_provider AS defaultProvider,
          t.payload_json AS threadPayloadJson
        FROM orchestration_v2_projection_turn_items AS ti
        INNER JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = ti.thread_id
        WHERE ti.status NOT IN ('in_progress', 'running', 'streaming', 'pending', 'waiting')
          AND t.deleted_at IS NULL
          AND ${projectFilterSql}
          AND ti.rowid <= ${itemWm.lastRowid}
          AND (
            ti.updated_at > ${itemWm.lastUpdatedAt}
            OR (
              ti.updated_at = ${itemWm.lastUpdatedAt}
              AND (
                ti.ordinal > ${itemWm.lastOrdinal}
                OR (ti.ordinal = ${itemWm.lastOrdinal} AND ti.turn_item_id > ${itemWm.lastTieId})
              )
            )
          )
        ORDER BY ti.updated_at ASC, ti.ordinal ASC, ti.turn_item_id ASC
        LIMIT ${fetchLimit}
      `.pipe(Effect.orDie);

      for (const row of itemUpdates) {
        if (maxEntries !== undefined && plannedIndexedCount >= maxEntries) {
          hitMaxEntries = true;
          break;
        }
        const extracted = extractTurnItemDocument(row.itemType, row.updatedAt, row.itemPayloadJson);
        if (extracted !== null) {
          const prov = provenanceMap.get(row.projectId);
          if (prov === undefined) {
            skippedUnknownProvenance += 1;
          } else if (isSearchableScope(prov.sensitivityScope)) {
            const queued = tryQueueDoc({
              sourceKey: `item:${row.turnItemId}`,
              projectId: row.projectId,
              sensitivityScope: prov.sensitivityScope,
              threadId: row.threadId,
              providerDriver: resolveProviderDriver(row.defaultProvider, row.threadPayloadJson),
              sourceKind: extracted.sourceKind,
              createdAt: extracted.createdAt,
              rawText: extracted.text,
              seqOrOffset: `${row.updatedAt}|${row.ordinal}|${Buffer.byteLength(extracted.text, "utf8")}`,
            });
            if (!queued) break;
          }
        }
        advanceWatermark(nextItemWm, 0, row.updatedAt, row.ordinal, row.turnItemId);
      }
    }

    if (!hitMaxEntries) {
      const itemInserts = yield* sql<TurnItemSyncRow>`
        SELECT
          ti.rowid AS rowid,
          ti.turn_item_id AS turnItemId,
          ti.thread_id AS threadId,
          ti.ordinal AS ordinal,
          ti.type AS itemType,
          ti.updated_at AS updatedAt,
          ti.payload_json AS itemPayloadJson,
          t.project_id AS projectId,
          t.default_provider AS defaultProvider,
          t.payload_json AS threadPayloadJson
        FROM orchestration_v2_projection_turn_items AS ti
        INNER JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = ti.thread_id
        WHERE ti.status NOT IN ('in_progress', 'running', 'streaming', 'pending', 'waiting')
          AND t.deleted_at IS NULL
          AND ${projectFilterSql}
          AND ti.rowid > ${itemWm.lastRowid}
        ORDER BY ti.rowid ASC
        LIMIT ${fetchLimit}
      `.pipe(Effect.orDie);

      for (const row of itemInserts) {
        if (maxEntries !== undefined && plannedIndexedCount >= maxEntries) {
          hitMaxEntries = true;
          break;
        }
        const extracted = extractTurnItemDocument(row.itemType, row.updatedAt, row.itemPayloadJson);
        if (extracted !== null) {
          const prov = provenanceMap.get(row.projectId);
          if (prov === undefined) {
            skippedUnknownProvenance += 1;
          } else if (isSearchableScope(prov.sensitivityScope)) {
            const queued = tryQueueDoc({
              sourceKey: `item:${row.turnItemId}`,
              projectId: row.projectId,
              sensitivityScope: prov.sensitivityScope,
              threadId: row.threadId,
              providerDriver: resolveProviderDriver(row.defaultProvider, row.threadPayloadJson),
              sourceKind: extracted.sourceKind,
              createdAt: extracted.createdAt,
              rawText: extracted.text,
              seqOrOffset: `${row.updatedAt}|${row.ordinal}|${Buffer.byteLength(extracted.text, "utf8")}`,
            });
            if (!queued) break;
          }
        }
        advanceWatermark(nextItemWm, row.rowid, row.updatedAt, row.ordinal, row.turnItemId);
      }
    }

    const preparedDocs: Array<{
      readonly doc: SidecarDocumentInput;
      readonly scrubbedCount: number;
    }> = [];
    for (const doc of candidateDocs) {
      const prefixHash = computePrefixHash(
        `${doc.projectId}\0${doc.sensitivityScope}\0${doc.threadId}\0${doc.providerDriver}\0${doc.sourceKind}\0${doc.rawText}`,
      );
      const scrubbed = scrubSecrets(doc.rawText);
      preparedDocs.push({
        scrubbedCount: scrubbed.scrubbedCount,
        doc: {
          sourceKey: doc.sourceKey,
          projectId: doc.projectId,
          sensitivityScope: doc.sensitivityScope,
          threadId: doc.threadId,
          providerDriver: doc.providerDriver,
          sourceKind: doc.sourceKind,
          createdAt: doc.createdAt,
          scrubbedBody: scrubbed.scrubbedText,
          seqOrOffset: doc.seqOrOffset,
          prefixHash,
          updatedAt: nowIso,
        },
      });
    }

    return yield* mutationSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const latestProvenance = yield* readProvenanceMap();
        let provenanceChangedDuringScan = latestProvenance.size !== provenanceMap.size;
        if (!provenanceChangedDuringScan) {
          for (const [projId, prev] of provenanceMap.entries()) {
            const latest = latestProvenance.get(projId);
            if (
              latest === undefined ||
              latest.sensitivityScope !== prev.sensitivityScope ||
              latest.grantEpoch !== prev.grantEpoch
            ) {
              provenanceChangedDuringScan = true;
              break;
            }
          }
        }

        const verifiedDocs: Array<SidecarDocumentInput> = [];
        let scrubbedSecrets = 0;
        for (const item of preparedDocs) {
          const latestProv = latestProvenance.get(item.doc.projectId);
          if (
            latestProv === undefined ||
            !isSearchableScope(latestProv.sensitivityScope) ||
            latestProv.sensitivityScope !== item.doc.sensitivityScope
          ) {
            continue;
          }
          verifiedDocs.push(item.doc);
          scrubbedSecrets += item.scrubbedCount;
        }

        const projectsToPurge = new Set<ProjectId>();
        for (const indexedProjectId of sidecar.getIndexedProjectIds()) {
          if (scopedProjectId !== undefined && indexedProjectId !== scopedProjectId) {
            continue;
          }
          const latestProv = latestProvenance.get(indexedProjectId);
          if (latestProv === undefined || !isSearchableScope(latestProv.sensitivityScope)) {
            projectsToPurge.add(indexedProjectId);
          }
        }

        let purgedDocs = 0;
        const shouldPersistProjectWatermarks =
          !provenanceChangedDuringScan &&
          !(scopedProjectId !== undefined && skippedUnknownProvenance > 0);

        sidecar.withWriteTransaction(() => {
          for (const projId of projectsToPurge) {
            purgedDocs += sidecar.purgeProject(projId);
          }
          for (const threadId of threadsToPurge) {
            purgedDocs += sidecar.purgeThread(threadId);
          }
          for (const doc of verifiedDocs) {
            sidecar.upsertDocument(doc);
          }
          if (shouldPersistProjectWatermarks) {
            sidecar.setCursor(threadWmKey, formatWatermark(nextThreadWm), "watermark", nowIso);
            sidecar.setCursor(msgWmKey, formatWatermark(nextMsgWm), "watermark", nowIso);
            sidecar.setCursor(itemWmKey, formatWatermark(nextItemWm), "watermark", nowIso);
          } else if (provenanceChangedDuringScan) {
            sidecar.clearWatermarks();
          }
        });

        if (verifiedDocs.length > 0 || purgedDocs > 0) {
          queryCache.clear();
        }

        return {
          indexedDocuments: verifiedDocs.length,
          scrubbedSecrets,
          skippedUnknownProvenance,
        } satisfies SyncSearchIncrementalResult;
      }),
    );
  });

  const queryScoped = Effect.fn("Phase2Search.queryScoped")(function* (input: ScopedSearchInput) {
    const limit = input.limit ?? 20;
    const matchQuery = toFts5MatchQuery(input.query);

    // Phase 1: AUTH_SNAPSHOT — snapshot grantEpoch, provenance, and active grants inside one SQLite transaction.
    const snapshot = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const epoch0 = GrantEpoch.make(yield* readCurrentEpoch());
          const provenanceMap = yield* readProvenanceMap();
          const activeGrants =
            input.principalId === undefined
              ? new Map<ProjectId, SearchableSensitivityScope>()
              : yield* readActiveGrantsMap(input.principalId);
          return { epoch0, provenanceMap, activeGrants };
        }),
      )
      .pipe(Effect.orDie);

    const { epoch0, provenanceMap, activeGrants } = snapshot;

    const allowedPartitions: Array<AllowedPartition> = [];
    if (input.projectIds !== undefined) {
      const seen = new Set<ProjectId>();
      for (const projectId of input.projectIds) {
        if (seen.has(projectId)) continue;
        seen.add(projectId);
        const prov = provenanceMap.get(projectId);
        const grantedScope = activeGrants.get(projectId);
        if (
          prov === undefined ||
          !isSearchableScope(prov.sensitivityScope) ||
          grantedScope === undefined ||
          grantedScope !== prov.sensitivityScope
        ) {
          return yield* new UnknownProvenanceError({
            projectId,
            provenanceState: "unknown",
          });
        }
        allowedPartitions.push({ projectId, sensitivityScope: grantedScope });
      }
    } else {
      for (const [projectId, sensitivityScope] of activeGrants.entries()) {
        const prov = provenanceMap.get(projectId);
        if (prov !== undefined && prov.sensitivityScope === sensitivityScope) {
          allowedPartitions.push({ projectId, sensitivityScope });
        }
      }
    }

    if (allowedPartitions.length === 0 || matchQuery === null) {
      return {
        grantEpoch: epoch0,
        verificationState: "SUPPRESS_ALL" as const,
        totalCount: 0,
        hits: [],
      } satisfies ScopedSearchResult;
    }

    // Bounded catch-up keeps search-v2.sqlite warm when callers query without an explicit prior sync.
    yield* syncIncremental({ maxEntries: QUERY_CATCHUP_MAX_ENTRIES });

    const partitionsHash = hashAllowedPartitions(allowedPartitions);
    const cacheKey = `${input.principalId ?? ""}\0${epoch0}\0${partitionsHash}\0${limit}\0${input.query.trim()}`;

    // Phase 2: FTS_MATCH & PRE_RANK_FILTER — strictly inside allowedPartitions.
    const cached = queryCache.get(cacheKey);
    let rawResult: ScopedSearchResult;
    if (cached !== undefined) {
      rawResult = cached;
    } else {
      const queried = sidecar.queryPartitions({
        partitions: allowedPartitions,
        matchQuery,
        limit,
      });
      const liveThreadProjects = yield* readLiveThreadProjects(
        queried.matches.map((match) => match.threadId),
      );
      const authorizedHits: Array<ScopedSearchHit> = [];
      for (const match of queried.matches) {
        const prov = provenanceMap.get(match.projectId);
        if (
          prov === undefined ||
          !isSearchableScope(prov.sensitivityScope) ||
          prov.sensitivityScope !== match.sensitivityScope ||
          activeGrants.get(match.projectId) !== match.sensitivityScope ||
          liveThreadProjects.get(match.threadId) !== match.projectId
        ) {
          continue;
        }
        authorizedHits.push({
          threadId: match.threadId,
          projectId: match.projectId,
          providerDriver: match.providerDriver,
          sourceKind: match.sourceKind,
          snippet: buildSnippet(match.body, input.query),
          rank: match.rank,
          createdAt: Option.getOrNull(decodeIsoDateTimeOption(match.createdAt)),
          provenance: {
            projectId: match.projectId,
            sensitivityScope: match.sensitivityScope,
            provenanceState: "clean",
            grantEpoch: epoch0,
          },
        });
      }
      const droppedCount = queried.matches.length - authorizedHits.length;
      const totalCount = droppedCount > 0 ? authorizedHits.length : queried.totalCount;
      rawResult = {
        grantEpoch: epoch0,
        verificationState: "EMIT" as const,
        totalCount,
        hits: authorizedHits.slice(0, limit),
      } satisfies ScopedSearchResult;
    }

    // Phase 3: Test hook barrier outside any SQLite write lock.
    if (Option.isSome(testHooks) && testHooks.value.afterFtsMatch !== undefined) {
      yield* testHooks.value.afterFtsMatch;
    }

    // Phase 4: REVERIFY — re-read grantEpoch and every matched project's provenance/grant in one transaction.
    const reverified = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const epoch1 = GrantEpoch.make(yield* readCurrentEpoch());
          if (epoch1 !== epoch0) {
            return { revoked: true as const, epoch1 };
          }
          const latestProvenance = yield* readProvenanceMap();
          const latestGrants =
            input.principalId === undefined
              ? new Map<ProjectId, SearchableSensitivityScope>()
              : yield* readActiveGrantsMap(input.principalId);
          const liveThreads = yield* readLiveThreadProjects(
            rawResult.hits.map((hit) => hit.threadId),
          );
          return {
            revoked: false as const,
            epoch1,
            latestProvenance,
            latestGrants,
            liveThreads,
          };
        }),
      )
      .pipe(Effect.orDie);

    if (reverified.revoked) {
      queryCache.clear();
      return yield* new SearchGrantRevokedError({
        expectedEpoch: epoch0,
        observedEpoch: reverified.epoch1,
      });
    }

    for (const hit of rawResult.hits) {
      const prov = reverified.latestProvenance.get(hit.projectId);
      const grantedScope = reverified.latestGrants.get(hit.projectId);
      if (
        prov === undefined ||
        !isSearchableScope(prov.sensitivityScope) ||
        prov.sensitivityScope !== hit.provenance.sensitivityScope ||
        grantedScope !== hit.provenance.sensitivityScope ||
        reverified.liveThreads.get(hit.threadId) !== hit.projectId
      ) {
        queryCache.clear();
        return {
          grantEpoch: reverified.epoch1,
          verificationState: "SUPPRESS_ALL" as const,
          totalCount: 0,
          hits: [],
        } satisfies ScopedSearchResult;
      }
    }

    if (cached === undefined) {
      setCachedResult(cacheKey, rawResult);
    }

    return rawResult;
  });

  return ScopedSearchService.of({
    syncIncremental,
    queryScoped,
    grantScope,
    reclassifyScope,
  });
});

export const layer = Layer.effect(ScopedSearchService, make);
