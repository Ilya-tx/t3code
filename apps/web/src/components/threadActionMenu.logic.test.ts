import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "change-workspace-folder",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });
});

describe("moving a thread", () => {
  const MOVE_TO_PROJECT = "Move to project…";
  const CHANGE_FOLDER = "Change workspace folder…";
  const flatten = (list: ReadonlyArray<ContextMenuItem>): ContextMenuItem[] =>
    list.flatMap((item) => [item, ...flatten(item.children ?? [])]);
  const moveItems = (items: ReadonlyArray<ContextMenuItem>) =>
    flatten(items).filter((item) => item.label === MOVE_TO_PROJECT || item.label === CHANGE_FOLDER);
  // Wherever the menu puts it (detail, tooltip), the reason is part of what the item carries.
  const says = (item: ContextMenuItem, reason: string) => JSON.stringify(item).includes(reason);
  const sidebarState = { ...baseState, grouped: false, confirmsDelete: true };

  it.each([
    ["thread header", buildThreadActionMenuItems({ ...baseState, canMoveWorkspace: true })],
    ["sidebar row", buildSidebarThreadMenuItems({ ...sidebarState, canMoveWorkspace: true })],
  ])("offers both move verbs in the %s menu", (_menu, items) => {
    const moves = moveItems(items);
    expect(moves.map((item) => item.label)).toEqual([MOVE_TO_PROJECT, CHANGE_FOLDER]);
    expect(moves.every((item) => !item.disabled)).toBe(true);
  });

  it("offers neither verb where the thread cannot move", () => {
    expect(moveItems(buildThreadActionMenuItems(baseState))).toEqual([]);
    expect(moveItems(buildSidebarThreadMenuItems(sidebarState))).toEqual([]);
  });

  it("disables both verbs while a turn runs and says how to move it", () => {
    const moves = moveItems(
      buildThreadActionMenuItems({ ...baseState, canMoveWorkspace: true, isRunning: true }),
    );
    expect(moves).toHaveLength(2);
    for (const item of moves) {
      expect(item.disabled).toBe(true);
      expect(says(item, "Stop or finish the current turn to move this thread.")).toBe(true);
    }
  });

  it("disables both verbs while the thread's agents run and says to wait for them", () => {
    const state = { ...baseState, canMoveWorkspace: true, hasRunningSubagents: true };
    const moves = moveItems(buildThreadActionMenuItems(state));
    expect(moves).toHaveLength(2);
    for (const item of moves) {
      expect(item.disabled).toBe(true);
      expect(says(item, "Wait for this thread's agents to finish before moving it.")).toBe(true);
    }
  });

  it("locks both verbs for a read-only client", () => {
    const moves = moveItems(
      buildThreadActionMenuItems({ ...baseState, canOperate: false, canMoveWorkspace: true }),
    );
    expect(moves).toHaveLength(2);
    expect(moves.every((item) => item.disabled)).toBe(true);
  });
});
