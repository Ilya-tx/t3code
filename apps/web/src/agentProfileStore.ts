import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import { create } from "zustand";

import { subscribeLocalStorageKey } from "./hooks/useLocalStorage";
import { createMemoryStorage, type StateStorage } from "./lib/storage";

const AGENT_PROFILE_STORAGE_KEY = "t3code:agent-profiles:v1";
const AGENT_PROFILE_STORAGE_VERSION = 1;

export const MAX_PROFILE_NAME_LENGTH = 80;
export const MAX_PROFILE_INSTRUCTIONS_LENGTH = 8000;
export const MAX_PROFILE_NOTES_LENGTH = 4000;

export interface AgentProfileScope {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export interface AgentProfile {
  readonly id: string;
  readonly name: string;
  readonly instructions: string;
  readonly notes: string;
}

type ProfilesByScope = Readonly<Record<string, ReadonlyArray<AgentProfile>>>;

const EMPTY_PROFILES: ReadonlyArray<AgentProfile> = Object.freeze([]);
const EMPTY_PROFILES_BY_SCOPE: ProfilesByScope = Object.freeze({});

const PersistedAgentProfileSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  instructions: Schema.String,
  notes: Schema.String,
});

const PersistedAgentProfilesEnvelopeSchema = Schema.Struct({
  version: Schema.Literal(AGENT_PROFILE_STORAGE_VERSION),
  state: Schema.Struct({
    profilesByScope: Schema.Record(Schema.String, Schema.Unknown),
  }),
});

const isPersistedProfile = Schema.is(PersistedAgentProfileSchema);
const isPersistedEnvelope = Schema.is(PersistedAgentProfilesEnvelopeSchema);

function isStateStorage(value: unknown): value is StateStorage {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<StateStorage>).getItem === "function" &&
    typeof (value as Partial<StateStorage>).setItem === "function" &&
    typeof (value as Partial<StateStorage>).removeItem === "function"
  );
}

// Accessing localStorage itself can throw SecurityError before get/set.
function resolveBaseStorage(): { storage: StateStorage; durable: boolean } {
  try {
    if (typeof window !== "undefined" && isStateStorage(window.localStorage)) {
      return { storage: window.localStorage, durable: true };
    }
  } catch {}
  try {
    if (typeof localStorage !== "undefined" && isStateStorage(localStorage)) {
      return { storage: localStorage, durable: true };
    }
  } catch {}
  return { storage: createMemoryStorage(), durable: false };
}

const { storage: baseStorage, durable: storageIsDurable } = resolveBaseStorage();

// Works on plain-HTTP LAN origins where crypto.randomUUID is unavailable.
function generateProfileId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function formatScopeKey(scope: AgentProfileScope): string | null {
  if (typeof scope !== "object" || scope === null) return null;
  if (typeof scope.environmentId !== "string" || typeof scope.projectId !== "string") return null;
  const environmentId = scope.environmentId.trim();
  const projectId = scope.projectId.trim();
  if (environmentId.length === 0 || projectId.length === 0) return null;
  return JSON.stringify([environmentId, projectId]);
}

function canonicalizeStoredScopeKey(rawKey: string): string | null {
  try {
    const parsed: unknown = JSON.parse(rawKey);
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [environmentId, projectId] = parsed;
    if (typeof environmentId !== "string" || typeof projectId !== "string") return null;
    const trimmedEnvironmentId = environmentId.trim();
    const trimmedProjectId = projectId.trim();
    if (trimmedEnvironmentId.length === 0 || trimmedProjectId.length === 0) return null;
    return JSON.stringify([trimmedEnvironmentId, trimmedProjectId]);
  } catch {
    return null;
  }
}

function normalizeFields(input: {
  readonly name: unknown;
  readonly instructions: unknown;
  readonly notes: unknown;
}): { readonly name: string; readonly instructions: string; readonly notes: string } | null {
  if (
    typeof input.name !== "string" ||
    typeof input.instructions !== "string" ||
    typeof input.notes !== "string"
  ) {
    return null;
  }
  const name = input.name.trim();
  const instructions = input.instructions.trim();
  const notes = input.notes.trim();
  if (name.length === 0 || name.length > MAX_PROFILE_NAME_LENGTH) return null;
  if (instructions.length === 0 || instructions.length > MAX_PROFILE_INSTRUCTIONS_LENGTH) {
    return null;
  }
  if (notes.length > MAX_PROFILE_NOTES_LENGTH) return null;
  return { name, instructions, notes };
}

function normalizeStoredProfile(candidate: unknown): AgentProfile | null {
  if (!isPersistedProfile(candidate)) return null;
  const id = candidate.id.trim();
  if (id.length === 0) return null;
  const fields = normalizeFields(candidate);
  if (fields === null) return null;
  return Object.freeze({ id, ...fields });
}

type StoredProfilesReadResult =
  | { readonly status: "ok"; readonly profilesByScope: ProfilesByScope }
  | { readonly status: "corrupt" }
  | { readonly status: "unreadable" };

function readStoredProfiles(): StoredProfilesReadResult {
  let raw: string | null | Promise<string | null>;
  try {
    raw = baseStorage.getItem(AGENT_PROFILE_STORAGE_KEY);
  } catch {
    return { status: "unreadable" };
  }
  if (raw === null) return { status: "ok", profilesByScope: EMPTY_PROFILES_BY_SCOPE };
  if (typeof raw !== "string" || raw.length === 0) return { status: "corrupt" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "corrupt" };
  }
  if (!isPersistedEnvelope(parsed)) return { status: "corrupt" };

  const sanitized: Record<string, ReadonlyArray<AgentProfile>> = {};
  for (const [rawScopeKey, rawProfiles] of Object.entries(parsed.state.profilesByScope)) {
    const scopeKey = canonicalizeStoredScopeKey(rawScopeKey);
    if (scopeKey === null || !Array.isArray(rawProfiles)) continue;
    const existing = sanitized[scopeKey] ?? [];
    const seenIds = new Set(existing.map((profile) => profile.id));
    const profiles = [...existing];
    for (const candidate of rawProfiles) {
      const normalized = normalizeStoredProfile(candidate);
      if (normalized === null || seenIds.has(normalized.id)) continue;
      seenIds.add(normalized.id);
      profiles.push(normalized);
    }
    if (profiles.length > 0) {
      sanitized[scopeKey] = Object.freeze(profiles);
    }
  }
  return { status: "ok", profilesByScope: sanitized };
}

function persistProfiles(profilesByScope: ProfilesByScope): boolean {
  try {
    baseStorage.setItem(
      AGENT_PROFILE_STORAGE_KEY,
      JSON.stringify({
        version: AGENT_PROFILE_STORAGE_VERSION,
        state: { profilesByScope },
      }),
    );
    return true;
  } catch {
    return false;
  }
}

function profilesEqual(
  left: ReadonlyArray<AgentProfile>,
  right: ReadonlyArray<AgentProfile>,
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.instructions !== b.instructions ||
      a.notes !== b.notes
    ) {
      return false;
    }
  }
  return true;
}

function reconcileProfilesByScope(
  previous: ProfilesByScope,
  next: ProfilesByScope,
): ProfilesByScope {
  const previousKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  let allSame = previousKeys.length === nextKeys.length;
  const reconciled: Record<string, ReadonlyArray<AgentProfile>> = {};
  for (const key of nextKeys) {
    const previousList = previous[key];
    const nextList = next[key]!;
    if (previousList && profilesEqual(previousList, nextList)) {
      reconciled[key] = previousList;
    } else {
      reconciled[key] = nextList;
      allSame = false;
    }
  }
  return allSame ? previous : reconciled;
}

interface AgentProfileStoreState {
  readonly profilesByScope: ProfilesByScope;
  readonly getProfiles: (scope: AgentProfileScope) => ReadonlyArray<AgentProfile>;
  readonly saveProfile: (
    scope: AgentProfileScope,
    input: {
      readonly id?: string;
      readonly name: string;
      readonly instructions: string;
      readonly notes: string;
    },
  ) => AgentProfile | null;
  readonly removeProfile: (scope: AgentProfileScope, id: string) => boolean;
}

function initialProfilesByScope(): ProfilesByScope {
  const stored = readStoredProfiles();
  return stored.status === "ok" ? stored.profilesByScope : EMPTY_PROFILES_BY_SCOPE;
}

export const useAgentProfileStore = create<AgentProfileStoreState>()((set, get) => ({
  profilesByScope: initialProfilesByScope(),
  getProfiles(this: AgentProfileStoreState | undefined, scope: AgentProfileScope) {
    const key = formatScopeKey(scope);
    if (key === null) return EMPTY_PROFILES;
    const profilesByScope = this?.profilesByScope ?? get().profilesByScope;
    return profilesByScope[key] ?? EMPTY_PROFILES;
  },
  saveProfile: (scope, input) => {
    const key = formatScopeKey(scope);
    if (key === null || typeof input !== "object" || input === null) return null;

    const fields = normalizeFields(input);
    if (fields === null) return null;

    let requestedId: string | undefined;
    if (input.id !== undefined) {
      if (typeof input.id !== "string") return null;
      const trimmedId = input.id.trim();
      if (trimmedId.length === 0) return null;
      requestedId = trimmedId;
    }

    // Read latest storage first so writes do not overwrite newer or unrelated tabs' data.
    const stored = readStoredProfiles();
    if (stored.status === "unreadable") return null;
    const base = stored.status === "ok" ? stored.profilesByScope : EMPTY_PROFILES_BY_SCOPE;
    const current = base[key] ?? EMPTY_PROFILES;

    let savedProfile: AgentProfile;
    let nextScopeProfiles: ReadonlyArray<AgentProfile>;
    if (requestedId !== undefined) {
      const existingIndex = current.findIndex((profile) => profile.id === requestedId);
      if (existingIndex === -1) return null;
      savedProfile = Object.freeze({ id: requestedId, ...fields });
      const updated = [...current];
      updated[existingIndex] = savedProfile;
      nextScopeProfiles = Object.freeze(updated);
    } else {
      savedProfile = Object.freeze({ id: generateProfileId(), ...fields });
      nextScopeProfiles = Object.freeze([...current, savedProfile]);
    }

    const nextProfilesByScope: ProfilesByScope = {
      ...base,
      [key]: nextScopeProfiles,
    };
    if (!persistProfiles(nextProfilesByScope)) return null;

    set((state) => ({
      profilesByScope: reconcileProfilesByScope(state.profilesByScope, nextProfilesByScope),
    }));
    return savedProfile;
  },
  removeProfile: (scope, id) => {
    const key = formatScopeKey(scope);
    if (key === null || typeof id !== "string") return false;
    const trimmedId = id.trim();
    if (trimmedId.length === 0) return false;

    const stored = readStoredProfiles();
    if (stored.status === "unreadable") return false;
    const base = stored.status === "ok" ? stored.profilesByScope : EMPTY_PROFILES_BY_SCOPE;
    const current = base[key] ?? EMPTY_PROFILES;
    const remaining = current.filter((profile) => profile.id !== trimmedId);
    if (remaining.length === current.length) return false;

    let nextProfilesByScope: ProfilesByScope;
    if (remaining.length > 0) {
      nextProfilesByScope = { ...base, [key]: Object.freeze(remaining) };
    } else {
      const { [key]: _removed, ...rest } = base;
      nextProfilesByScope = rest;
    }
    if (!persistProfiles(nextProfilesByScope)) return false;

    set((state) => ({
      profilesByScope: reconcileProfilesByScope(state.profilesByScope, nextProfilesByScope),
    }));
    return true;
  },
}));

if (
  storageIsDurable &&
  typeof window !== "undefined" &&
  typeof window.addEventListener === "function"
) {
  const unsubscribe = subscribeLocalStorageKey(AGENT_PROFILE_STORAGE_KEY, () => {
    const stored = readStoredProfiles();
    if (stored.status === "unreadable") return;
    const next = stored.status === "ok" ? stored.profilesByScope : EMPTY_PROFILES_BY_SCOPE;
    useAgentProfileStore.setState((state) => {
      const reconciled = reconcileProfilesByScope(state.profilesByScope, next);
      return reconciled === state.profilesByScope ? state : { profilesByScope: reconciled };
    });
  });
  import.meta.hot?.dispose(unsubscribe);
}
