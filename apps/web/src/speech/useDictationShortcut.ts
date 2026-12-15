import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useEffect, useRef, type RefObject } from "react";

import { isCommandPaletteOpen } from "../commandPaletteBus";
import { useClientSettings } from "../hooks/useSettings";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import { isElementOfAnyWindow } from "../lib/ownerWindow";
import { getTerminalFocusOwner } from "../lib/terminalFocus";

const HOLD_THRESHOLD_MS = 300;

function shouldFinishDictationOnRelease(mode: "auto" | "hold" | "toggle", elapsedMs: number) {
  return mode === "hold" || (mode === "auto" && elapsedMs >= HOLD_THRESHOLD_MS);
}

type SpeechActions = {
  available: boolean;
  state: VoiceInputState;
  start(): Promise<void>;
  stop(): Promise<void>;
  bindRecording(): { stop(): Promise<void>; cancel(): void };
  cancel(): void;
};

export type DictationKeyHandlers = {
  keydown(event: KeyboardEvent): void;
  keyup(event: KeyboardEvent): void;
  blur(): void;
};

type ShortcutInput = {
  keybindings: ResolvedKeybindingsConfig;
  speech: SpeechActions;
  disabled: boolean;
  terminalOpen: boolean;
  modelPickerOpen: boolean;
  /** Resolve the chord as if the preview had focus; the keys arrive relayed from its guest. */
  previewFocus?: boolean;
  /** When set, the chord targets this editor only while it has focus. */
  targetRef?: RefObject<HTMLElement | null>;
  /** An editor outside this document reports whether it holds the keyboard. */
  ownsFocus?: () => boolean;
  /** Receives handlers that replay keys an outside editor relayed, as if typed here. */
  subscribeKeys?: (handlers: DictationKeyHandlers) => () => void;
  /** The window hosting this editor (main window or a thread pop-out). */
  ownerWindow?: Window;
};

// Several editors can bind the chord; within one window, the busy one, then the focused one, then the untargeted one wins.
const shortcutTargets = new Map<symbol, () => ShortcutInput>();

const targetWindow = (input: ShortcutInput) => input.ownerWindow ?? window;

function ownsShortcut(id: symbol, eventWindow: Window) {
  const entries = [...shortcutTargets].filter(([, read]) => targetWindow(read()) === eventWindow);
  const busy = entries.find(([, read]) => {
    const phase = read().speech.state.phase;
    return phase !== "idle" && phase !== "error";
  });
  if (busy) return busy[0] === id;
  const focused =
    entries.find(([, read]) => read().ownsFocus?.()) ??
    entries.find(([, read]) =>
      read().targetRef?.current?.contains(eventWindow.document.activeElement),
    );
  if (focused) return focused[0] === id;
  return entries.find(([, read]) => !read().targetRef && !read().ownsFocus)?.[0] === id;
}

const targetScope = (field: HTMLElement | null | undefined) =>
  field?.closest('[role="dialog"]') ?? field;

// Keys an outside editor (the preview guest) relays arrive on window, so remember their editor.
const relayedFrom = new WeakMap<Event, symbol>();

// Escape inside another shown dictation editor, or the dialog hosting it, belongs to that editor;
// Escape inside any other dialog belongs to that dialog, so it closes before dictation cancels.
// The editor itself is checked before dialogs, since one dialog can host several editors.
function inOtherShortcutTarget(id: symbol, event: Event, eventWindow: Window) {
  const source = relayedFrom.get(event);
  if (source) return source !== id;
  const target = event.target;
  if (!target || typeof target !== "object" || !("nodeType" in target)) return false;
  const node = target as Node;
  const own = shortcutTargets.get(id)?.().targetRef?.current;
  const others = [...shortcutTargets]
    .filter(([other, read]) => other !== id && targetWindow(read()) === eventWindow)
    .map(([, read]) => read().targetRef?.current)
    .filter((field): field is HTMLElement => !!field?.getClientRects().length);
  for (const scope of [(field?: HTMLElement | null) => field, targetScope]) {
    if (scope(own)?.contains(node)) return false;
    if (others.some((field) => scope(field)?.contains(node))) return true;
  }
  const dialog = (isElementOfAnyWindow(target) ? target : node.parentElement)?.closest(
    '[role="dialog"]',
  );
  return !!dialog && !dialog.contains(own ?? null);
}

type HoldPress = {
  generation: number;
  ownerWindow: Window;
  code: string;
  modifiers: string[];
  startedAt: number;
  mode: "auto" | "hold" | "toggle";
  starting: Promise<void>;
  recording: ReturnType<SpeechActions["bindRecording"]>;
};

// The held chord outlives the editor that started it: switching threads can unmount that editor.
let held: HoldPress | null = null;
let holdGeneration = 0;

function releaseHold(event: KeyboardEvent | null) {
  const press = held;
  if (!press) return;
  // macOS can omit the letter keyup while Command is held; releasing a chord modifier ends it too.
  if (event && (event.code || event.key) !== press.code && !press.modifiers.includes(event.key))
    return;
  endHold();
  if (shouldFinishDictationOnRelease(press.mode, performance.now() - press.startedAt)) {
    void press.starting.then(() => {
      if (holdGeneration === press.generation) return press.recording.stop();
    });
  }
}
const releaseHoldOnBlur = () => releaseHold(null);

function endHold() {
  const press = held;
  held = null;
  if (!press) return;
  press.ownerWindow.removeEventListener("keyup", releaseHold, true);
  press.ownerWindow.removeEventListener("blur", releaseHoldOnBlur);
}

// Outside the hook on purpose: the React Compiler inlines a local copy of `held` in the
// hook's handlers, so the copy would read null once endHold() ran.
function cancelHold() {
  const press = held;
  endHold();
  holdGeneration += 1;
  press?.recording.cancel();
}

function beginHold(press: HoldPress) {
  endHold();
  held = press;
  press.ownerWindow.addEventListener("keyup", releaseHold, true);
  press.ownerWindow.addEventListener("blur", releaseHoldOnBlur);
}

export function useDictationShortcut(input: ShortcutInput) {
  const id = useRef(Symbol("dictation-target"));
  const subscribeKeys = input.subscribeKeys;
  const ownerWindow = input.ownerWindow;
  const mode = useClientSettings((settings) => settings.voiceShortcutMode);
  const current = useRef(input);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed actions to the window keyboard listener and shortcut registry
  useEffect(() => {
    current.current = input;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the window keyboard listeners and dictation target registry entry
  useEffect(() => {
    if (typeof window === "undefined") return;
    const hostWindow = ownerWindow ?? window;
    shortcutTargets.set(id.current, () => current.current);

    const onKeyDown = (event: KeyboardEvent) => {
      if (!ownsShortcut(id.current, hostWindow)) return;
      if (event.isComposing || event.keyCode === 229) return;
      const { speech } = current.current;
      if (
        event.defaultPrevented ||
        isCommandPaletteOpen() ||
        (isElementOfAnyWindow(event.target) && event.target.closest("[data-keybinding-capture]"))
      )
        return;
      if (
        event.key === "Escape" &&
        ((held !== null && held.ownerWindow === hostWindow) ||
          (speech.state.phase !== "idle" && speech.state.phase !== "error")) &&
        !inOtherShortcutTarget(id.current, event, hostWindow)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        speech.cancel();
        if (held !== null && held.ownerWindow === hostWindow) cancelHold();
        return;
      }
      const { keybindings, terminalOpen, modelPickerOpen, disabled } = current.current;
      const previewFocus = current.current.previewFocus ?? false;
      const command = resolveShortcutCommand(event, keybindings, {
        matchCommand: (candidate) => candidate === "composer.dictation",
        readContext: () => ({
          terminalFocus: getTerminalFocusOwner() !== null,
          terminalOpen,
          modelPickerOpen,
          previewFocus,
          previewOpen: previewFocus,
          ...(previewFocus ? { editableFocus: true } : {}),
        }),
      });
      if (command !== "composer.dictation") return;
      const canStart = speech.state.phase === "idle" || speech.state.phase === "error";
      if (canStart && (!speech.available || disabled)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || (!canStart && speech.state.phase !== "recording")) return;
      // macOS may omit the previous non-modifier keyup while Command is held.
      endHold();
      holdGeneration += 1;
      if (speech.state.phase === "recording") {
        void speech.stop();
        return;
      }
      beginHold({
        generation: holdGeneration,
        ownerWindow: hostWindow,
        code: event.code || event.key,
        modifiers: ["Alt", "Control", "Meta", "Shift"].filter((key) => event.getModifierState(key)),
        startedAt: performance.now(),
        mode,
        starting: speech.start(),
        recording: speech.bindRecording(),
      });
    };
    const relay = (event: KeyboardEvent) => {
      relayedFrom.set(event, id.current);
      hostWindow.dispatchEvent(event);
    };
    const unsubscribe = subscribeKeys?.({
      keydown: relay,
      keyup: relay,
      blur: releaseHoldOnBlur,
    });
    hostWindow.addEventListener("keydown", onKeyDown, true);
    return () => {
      shortcutTargets.delete(id.current);
      unsubscribe?.();
      hostWindow.removeEventListener("keydown", onKeyDown, true);
    };
  }, [mode, subscribeKeys, ownerWindow]);

  return shortcutLabelForCommand(input.keybindings, "composer.dictation", {
    context: { terminalFocus: false, terminalOpen: input.terminalOpen },
  });
}
