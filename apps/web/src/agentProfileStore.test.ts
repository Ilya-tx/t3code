import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage, type StateStorage } from "./lib/storage";

import type { AgentProfile, AgentProfileScope } from "./agentProfileStore";

function makeScope(environmentId: string, projectId: string): AgentProfileScope {
  return {
    environmentId: EnvironmentId.make(environmentId),
    projectId: ProjectId.make(projectId),
  };
}

interface TrackedStorage extends StateStorage {
  readonly keys: Set<string>;
  readonly getRaw: (key: string) => string | null;
  readonly setRaw: (key: string, value: string) => void;
  readonly deleteRaw: (key: string) => void;
  readonly snapshotRaw: () => Record<string, string>;
}

function createTrackedStorage(): TrackedStorage {
  const memory = createMemoryStorage();
  const keys = new Set<string>();
  const rawByKey = new Map<string, string>();
  return {
    keys,
    getItem: (name) => {
      keys.add(name);
      return memory.getItem(name);
    },
    setItem: (name, value) => {
      keys.add(name);
      rawByKey.set(name, value);
      memory.setItem(name, value);
    },
    removeItem: (name) => {
      keys.add(name);
      rawByKey.delete(name);
      memory.removeItem(name);
    },
    getRaw: (name) => rawByKey.get(name) ?? null,
    setRaw: (name, value) => {
      keys.add(name);
      rawByKey.set(name, value);
      memory.setItem(name, value);
    },
    deleteRaw: (name) => {
      rawByKey.delete(name);
      memory.removeItem(name);
    },
    snapshotRaw: () => Object.fromEntries(rawByKey.entries()),
  };
}

async function loadTab(storage: StateStorage, tabWindow: EventTarget = new EventTarget()) {
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", tabWindow);
  vi.resetModules();
  const mod = await import("./agentProfileStore");
  return { useAgentProfileStore: mod.useAgentProfileStore, window: tabWindow };
}

function dispatchStorageEvent(target: EventTarget, key: string | null) {
  target.dispatchEvent(Object.assign(new Event("storage"), { key }));
}

describe("agentProfileStore", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("scopes profiles by environment + project and keeps selector references stable", async () => {
    const storage = createTrackedStorage();
    const { useAgentProfileStore } = await loadTab(storage);

    const scopeA = makeScope("env-a", "proj-1");
    const scopeB = makeScope("env-b", "proj-1");
    const scopeC = makeScope("env-a", "proj-2");

    const emptyA1 = useAgentProfileStore.getState().getProfiles(scopeA);
    const emptyA2 = useAgentProfileStore
      .getState()
      .getProfiles(makeScope(scopeA.environmentId, scopeA.projectId));
    expect(emptyA1).toEqual([]);
    expect(emptyA1).toBe(emptyA2);

    const savedA = useAgentProfileStore.getState().saveProfile(scopeA, {
      name: "  Reviewer  ",
      instructions: "  Check invariants carefully.  ",
      notes: "   ",
    });
    expect(savedA).not.toBeNull();
    expect(savedA).toEqual({
      id: savedA?.id,
      name: "Reviewer",
      instructions: "Check invariants carefully.",
      notes: "",
    });
    expect(savedA?.id.length).toBeGreaterThan(0);
    expect(Object.keys(savedA ?? {}).toSorted()).toEqual(["id", "instructions", "name", "notes"]);

    const listA1 = useAgentProfileStore.getState().getProfiles(scopeA);
    expect(listA1).toEqual([savedA]);
    expect(listA1).not.toBe(emptyA1);
    expect(useAgentProfileStore.getState().getProfiles(scopeB)).toBe(emptyA1);
    expect(useAgentProfileStore.getState().getProfiles(scopeC)).toBe(emptyA1);

    const savedB = useAgentProfileStore.getState().saveProfile(scopeB, {
      name: "Builder",
      instructions: "Keep modules small.",
      notes: "  Prefer unit tests.  ",
    });
    expect(savedB).not.toBeNull();
    expect(savedB?.id).not.toBe(savedA?.id);
    expect(savedB?.notes).toBe("Prefer unit tests.");

    // Unrelated scope writes must keep scopeA's array reference stable for Zustand selectors.
    expect(useAgentProfileStore.getState().getProfiles(scopeA)).toBe(listA1);
    expect(useAgentProfileStore.getState().getProfiles(scopeB)).toEqual([savedB]);
    expect(useAgentProfileStore.getState().getProfiles(scopeC)).toBe(emptyA1);

    // Scopes containing delimiters do not collide and detached/snapshot getters both work.
    const colonScope1 = makeScope("env:a", "proj");
    const colonScope2 = makeScope("env", "a:proj");
    const { getProfiles } = useAgentProfileStore.getState();
    const seenTransitions: Array<{ before: number; after: number }> = [];
    const unsubscribe = useAgentProfileStore.subscribe((next, prev) => {
      seenTransitions.push({
        before: prev.getProfiles(colonScope1).length,
        after: next.getProfiles(colonScope1).length,
      });
    });
    const colonSaved = useAgentProfileStore.getState().saveProfile(colonScope1, {
      name: "Colon Scope",
      instructions: "No key collision.",
      notes: "",
    });
    unsubscribe();
    expect(colonSaved).not.toBeNull();
    expect(getProfiles(colonScope1)).toEqual([colonSaved]);
    expect(getProfiles(colonScope2)).toBe(emptyA1);
    expect(seenTransitions).toEqual([{ before: 0, after: 1 }]);
  });

  it("enforces JS string length caps without silent truncation and rejects invalid writes", async () => {
    const storage = createTrackedStorage();
    const { useAgentProfileStore } = await loadTab(storage);
    const scope = makeScope("env-1", "proj-1");

    const maxName = "a".repeat(80);
    const maxInstructions = "b".repeat(8000);
    const maxNotes = "c".repeat(4000);
    const exactFit = useAgentProfileStore.getState().saveProfile(scope, {
      name: `  ${maxName}  `,
      instructions: ` ${maxInstructions} `,
      notes: ` ${maxNotes} `,
    });
    expect(exactFit).toEqual({
      id: exactFit?.id,
      name: maxName,
      instructions: maxInstructions,
      notes: maxNotes,
    });

    const emojiFit = useAgentProfileStore.getState().saveProfile(scope, {
      name: "😀".repeat(40),
      instructions: "Use UTF-16 code unit length.",
      notes: "",
    });
    expect(emojiFit?.name.length).toBe(80);

    const snapshotBeforeInvalid = useAgentProfileStore.getState().getProfiles(scope);

    // Over-cap by 1 code unit (and surrogate pair exceeding 80 JS length) must be rejected, not truncated.
    expect(
      useAgentProfileStore.getState().saveProfile(scope, {
        name: "a".repeat(81),
        instructions: "Valid",
        notes: "",
      }),
    ).toBeNull();
    expect(
      useAgentProfileStore.getState().saveProfile(scope, {
        name: "😀".repeat(41),
        instructions: "Valid",
        notes: "",
      }),
    ).toBeNull();
    expect(
      useAgentProfileStore.getState().saveProfile(scope, {
        name: "Valid",
        instructions: "b".repeat(8001),
        notes: "",
      }),
    ).toBeNull();
    expect(
      useAgentProfileStore.getState().saveProfile(scope, {
        name: "Valid",
        instructions: "Valid",
        notes: "c".repeat(4001),
      }),
    ).toBeNull();

    // Blank required fields, invalid scope, and unknown/blank update ids must be rejected.
    expect(
      useAgentProfileStore.getState().saveProfile(scope, {
        name: "   ",
        instructions: "Valid",
        notes: "",
      }),
    ).toBeNull();
    expect(
      useAgentProfileStore.getState().saveProfile(scope, {
        name: "Valid",
        instructions: "\n\t  ",
        notes: "",
      }),
    ).toBeNull();
    expect(
      useAgentProfileStore.getState().saveProfile(
        {
          environmentId: "   " as EnvironmentId,
          projectId: ProjectId.make("proj-1"),
        },
        { name: "Valid", instructions: "Valid", notes: "" },
      ),
    ).toBeNull();
    expect(
      useAgentProfileStore.getState().saveProfile(scope, {
        id: "   ",
        name: "Valid",
        instructions: "Valid",
        notes: "",
      }),
    ).toBeNull();
    expect(
      useAgentProfileStore.getState().saveProfile(scope, {
        id: "does-not-exist",
        name: "Valid",
        instructions: "Valid",
        notes: "",
      }),
    ).toBeNull();

    expect(useAgentProfileStore.getState().getProfiles(scope)).toBe(snapshotBeforeInvalid);
  });

  it("updates profiles stably by id without retaining history copies and removes by scope + id", async () => {
    const storage = createTrackedStorage();
    const { useAgentProfileStore } = await loadTab(storage);
    const scope = makeScope("env-1", "proj-1");
    const otherScope = makeScope("env-1", "proj-2");

    const first = useAgentProfileStore.getState().saveProfile(scope, {
      name: "First draft",
      instructions: "OLD_SECRET_INSTRUCTION_TEXT",
      notes: "OLD_NOTE_TEXT",
    });
    const second = useAgentProfileStore.getState().saveProfile(scope, {
      name: "Second",
      instructions: "Keep order.",
      notes: "",
    });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    // Cross-scope update with an id from another scope must be rejected.
    expect(
      useAgentProfileStore.getState().saveProfile(otherScope, {
        id: first!.id,
        name: "Hijack",
        instructions: "Should fail",
        notes: "",
      }),
    ).toBeNull();

    const updated = useAgentProfileStore.getState().saveProfile(scope, {
      id: first!.id,
      name: "  First revised  ",
      instructions: "  NEW_INSTRUCTION_TEXT  ",
      notes: "",
    });
    expect(updated).toEqual({
      id: first!.id,
      name: "First revised",
      instructions: "NEW_INSTRUCTION_TEXT",
      notes: "",
    });
    expect(useAgentProfileStore.getState().getProfiles(scope)).toEqual([updated, second]);

    const rawAfterUpdate = JSON.stringify(storage.snapshotRaw());
    expect(rawAfterUpdate).not.toContain("OLD_SECRET_INSTRUCTION_TEXT");
    expect(rawAfterUpdate).not.toContain("OLD_NOTE_TEXT");
    expect(rawAfterUpdate).not.toContain("First draft");

    // Cross-scope and unknown removals fail cleanly without mutating state.
    const beforeNoopRemove = useAgentProfileStore.getState().getProfiles(scope);
    expect(useAgentProfileStore.getState().removeProfile(otherScope, first!.id)).toBe(false);
    expect(useAgentProfileStore.getState().removeProfile(scope, "missing-id")).toBe(false);
    expect(useAgentProfileStore.getState().getProfiles(scope)).toBe(beforeNoopRemove);

    expect(useAgentProfileStore.getState().removeProfile(scope, first!.id)).toBe(true);
    expect(useAgentProfileStore.getState().getProfiles(scope)).toEqual([second]);
    expect(useAgentProfileStore.getState().removeProfile(scope, first!.id)).toBe(false);

    const rawAfterRemove = JSON.stringify(storage.snapshotRaw());
    expect(rawAfterRemove).not.toContain("NEW_INSTRUCTION_TEXT");
  });

  it("persists across reloads and fails instead of overwriting newer or unrelated data on failed disk saves", async () => {
    const storage = createTrackedStorage();
    const tabA = await loadTab(storage);
    const scopeA = makeScope("env-1", "proj-a");
    const scopeB = makeScope("env-1", "proj-b");

    const a1 = tabA.useAgentProfileStore.getState().saveProfile(scopeA, {
      name: "Profile A1",
      instructions: "Instructions A1",
      notes: "",
    });
    expect(a1).not.toBeNull();

    // Reload sees persisted profile.
    const reloaded = await loadTab(storage);
    expect(reloaded.useAgentProfileStore.getState().getProfiles(scopeA)).toEqual([a1]);

    // Another tab writes newer data in scopeA and unrelated data in scopeB.
    const tabB = await loadTab(storage);
    const aNewer = tabB.useAgentProfileStore.getState().saveProfile(scopeA, {
      name: "Profile A2 from B",
      instructions: "Newer instructions",
      notes: "",
    });
    const bUnrelated = tabB.useAgentProfileStore.getState().saveProfile(scopeB, {
      name: "Profile B1",
      instructions: "Unrelated scope",
      notes: "",
    });
    expect(aNewer).not.toBeNull();
    expect(bUnrelated).not.toBeNull();

    // Disk write fails (QuotaExceededError) in reloaded tab: must fail cleanly and never poison later writes.
    const quotaSpy = vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("quota exceeded", "QuotaExceededError");
    });
    const beforeFailedSave = reloaded.useAgentProfileStore.getState().getProfiles(scopeA);
    expect(
      reloaded.useAgentProfileStore.getState().saveProfile(scopeA, {
        name: "Failed Save",
        instructions: "Should not persist or stick in memory",
        notes: "",
      }),
    ).toBeNull();
    expect(reloaded.useAgentProfileStore.getState().removeProfile(scopeA, a1!.id)).toBe(false);
    expect(reloaded.useAgentProfileStore.getState().getProfiles(scopeA)).toBe(beforeFailedSave);
    quotaSpy.mockRestore();

    // Disk read fails (SecurityError): must fail instead of overwriting newer/unrelated disk data with stale memory.
    const readSpy = vi.spyOn(storage, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    const writeSpy = vi.spyOn(storage, "setItem");
    expect(
      reloaded.useAgentProfileStore.getState().saveProfile(scopeA, {
        name: "Unreadable Save",
        instructions: "Must not overwrite disk",
        notes: "",
      }),
    ).toBeNull();
    expect(reloaded.useAgentProfileStore.getState().removeProfile(scopeA, a1!.id)).toBe(false);
    expect(writeSpy).not.toHaveBeenCalled();
    readSpy.mockRestore();
    writeSpy.mockRestore();

    // After transient failures clear, a subsequent write preserves tabB's newer and unrelated data and excludes failed saves.
    const aAfterRecovery = reloaded.useAgentProfileStore.getState().saveProfile(scopeA, {
      name: "Profile A3",
      instructions: "Recovered save",
      notes: "",
    });
    expect(aAfterRecovery).not.toBeNull();

    const verified = await loadTab(storage);
    expect(verified.useAgentProfileStore.getState().getProfiles(scopeA)).toEqual([
      a1,
      aNewer,
      aAfterRecovery,
    ]);
    expect(verified.useAgentProfileStore.getState().getProfiles(scopeB)).toEqual([bUnrelated]);
  });

  it("recovers safely from corrupt and partially corrupt storage without truncating oversized entries", async () => {
    const storage = createTrackedStorage();
    const initial = await loadTab(storage);
    const scope = makeScope("env-1", "proj-1");
    const [storageKey] = [...storage.keys];
    expect(storageKey).toBeDefined();

    // Completely corrupt JSON must not throw and must not block future valid writes.
    storage.setRaw(storageKey!, "{corrupt-json");
    const afterCorrupt = await loadTab(storage);
    expect(afterCorrupt.useAgentProfileStore.getState().getProfiles(scope)).toEqual([]);
    const healed = afterCorrupt.useAgentProfileStore.getState().saveProfile(scope, {
      name: "Healed",
      instructions: "Recovered cleanly",
      notes: "",
    });
    expect(healed).not.toBeNull();
    expect(afterCorrupt.useAgentProfileStore.getState().getProfiles(scope)).toEqual([healed]);

    // Partially corrupt payload: keep valid profiles, drop over-cap/malformed/duplicate-id/invalid-scope entries and extra fields.
    const validRaw = storage.getRaw(storageKey!);
    expect(validRaw).not.toBeNull();
    const parsed = JSON.parse(validRaw!) as {
      version: number;
      state: { profilesByScope: Record<string, unknown> };
    };
    const [validScopeKey] = Object.keys(parsed.state.profilesByScope);
    expect(validScopeKey).toBeDefined();

    storage.setRaw(
      storageKey!,
      JSON.stringify({
        version: parsed.version,
        state: {
          profilesByScope: {
            [validScopeKey!]: [
              {
                id: "kept-1",
                name: "  Valid Kept  ",
                instructions: "  Keep me  ",
                notes: "  clean  ",
                history: ["should-be-stripped"],
              },
              {
                id: "kept-1",
                name: "Duplicate ID",
                instructions: "Must be dropped",
                notes: "",
              },
              {
                id: "too-long",
                name: "x".repeat(81),
                instructions: "Must be dropped, not truncated",
                notes: "",
              },
              {
                id: "",
                name: "Blank ID",
                instructions: "Invalid",
                notes: "",
              },
              "not-an-object",
            ],
            "not-a-valid-scope": [
              { id: "orphan", name: "Orphan", instructions: "Drop", notes: "" },
            ],
          },
        },
      }),
    );

    const afterPartial = await loadTab(storage);
    const restored: ReadonlyArray<AgentProfile> = afterPartial.useAgentProfileStore
      .getState()
      .getProfiles(scope);
    expect(restored).toEqual([
      {
        id: "kept-1",
        name: "Valid Kept",
        instructions: "Keep me",
        notes: "clean",
      },
    ]);
    expect(Object.keys(restored[0]!).toSorted()).toEqual(["id", "instructions", "name", "notes"]);
    // Also verify initial tab handles wrong schema version gracefully on storage event.
    storage.setRaw(storageKey!, JSON.stringify({ version: 999, state: { profilesByScope: {} } }));
    dispatchStorageEvent(initial.window, storageKey!);
    expect(initial.useAgentProfileStore.getState().getProfiles(scope)).toEqual([]);
  });

  it("syncs across multiple windows and preserves selector stability for unchanged scopes", async () => {
    const storage = createTrackedStorage();
    const windowA = new EventTarget();
    const windowB = new EventTarget();
    const tabA = await loadTab(storage, windowA);
    const tabB = await loadTab(storage, windowB);
    const [storageKey] = [...storage.keys];
    expect(storageKey).toBeDefined();

    const scopeA = makeScope("env-1", "proj-a");
    const scopeB = makeScope("env-1", "proj-b");

    const fromA = tabA.useAgentProfileStore.getState().saveProfile(scopeA, {
      name: "Tab A Profile",
      instructions: "From A",
      notes: "",
    });
    expect(fromA).not.toBeNull();
    const listAInTabA = tabA.useAgentProfileStore.getState().getProfiles(scopeA);

    // Tab B saves to scopeB without having received Tab A's storage event yet: must preserve Tab A's scopeA.
    const fromB = tabB.useAgentProfileStore.getState().saveProfile(scopeB, {
      name: "Tab B Profile",
      instructions: "From B",
      notes: "",
    });
    expect(fromB).not.toBeNull();
    expect(tabB.useAgentProfileStore.getState().getProfiles(scopeA)).toEqual([fromA]);

    // Storage event reaches Tab A: scopeB updates, while unchanged scopeA keeps the same array reference.
    dispatchStorageEvent(windowA, storageKey!);
    expect(tabA.useAgentProfileStore.getState().getProfiles(scopeA)).toBe(listAInTabA);
    expect(tabA.useAgentProfileStore.getState().getProfiles(scopeB)).toEqual([fromB]);

    // Tab B deletes fromA; Tab A trying to update stale fromA before storage event must fail instead of resurrecting it.
    expect(tabB.useAgentProfileStore.getState().removeProfile(scopeA, fromA!.id)).toBe(true);
    expect(
      tabA.useAgentProfileStore.getState().saveProfile(scopeA, {
        id: fromA!.id,
        name: "Resurrected",
        instructions: "Should fail",
        notes: "",
      }),
    ).toBeNull();

    // Unreadable storage during a storage event keeps Tab A's current in-memory view.
    const unreadable = vi.spyOn(storage, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    dispatchStorageEvent(windowA, storageKey!);
    expect(tabA.useAgentProfileStore.getState().getProfiles(scopeB)).toEqual([fromB]);
    unreadable.mockRestore();

    // Storage cleared in another tab (key: null) clears Tab A cleanly.
    storage.deleteRaw(storageKey!);
    dispatchStorageEvent(windowA, null);
    expect(tabA.useAgentProfileStore.getState().getProfiles(scopeA)).toEqual([]);
    expect(tabA.useAgentProfileStore.getState().getProfiles(scopeB)).toEqual([]);
  });

  it("never logs plaintext profile content and works when localStorage access throws", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});

    const storage = createTrackedStorage();
    const { useAgentProfileStore } = await loadTab(storage);
    const scope = makeScope("env-1", "proj-1");

    const secret = "PRIVATE_PROFILE_PLAINTEXT_TOKEN";
    const [storageKey] = [...storage.keys];
    storage.setRaw(storageKey!, `{corrupt ${secret}`);
    const corruptTab = await loadTab(storage);
    corruptTab.useAgentProfileStore.getState().saveProfile(scope, {
      name: "x".repeat(81) + secret,
      instructions: secret,
      notes: secret,
    });
    const quotaSpy = vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    corruptTab.useAgentProfileStore.getState().saveProfile(scope, {
      name: "Secret Name",
      instructions: secret,
      notes: secret,
    });
    quotaSpy.mockRestore();

    // Accessing localStorage itself throwing SecurityError falls back to memory without crashing.
    const restrictedWindow = new EventTarget();
    Object.defineProperty(restrictedWindow, "localStorage", {
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    });
    vi.stubGlobal("window", restrictedWindow);
    vi.stubGlobal("localStorage", undefined);
    vi.resetModules();
    const fallbackMod = await import("./agentProfileStore");
    const saved = fallbackMod.useAgentProfileStore.getState().saveProfile(scope, {
      name: "Fallback",
      instructions: secret,
      notes: "",
    });
    expect(saved?.name).toBe("Fallback");

    for (const spy of [logSpy, warnSpy, errorSpy, infoSpy, debugSpy]) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(useAgentProfileStore.getState().getProfiles(scope)).toEqual([]);
  });
});
