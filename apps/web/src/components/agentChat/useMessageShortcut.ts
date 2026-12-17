import { useAtomValue } from "@effect/atom-react";
import type { KeyboardEvent } from "react";

import { composerSubmissionIntentForKey } from "~/composer-logic";
import { useClientSettings } from "~/hooks/useSettings";
import { useHasSoftwareKeyboard, useSoftwareKeyboardOpen } from "~/hooks/useSoftwareKeyboardOpen";
import { primaryServerKeybindingsAtom } from "~/state/server";

export function useMessageShortcut() {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();

  return (event: KeyboardEvent<HTMLTextAreaElement>) =>
    event.key === "Enter" &&
    composerSubmissionIntentForKey({
      event: event.nativeEvent,
      keybindings,
      context: {},
      isDraftThread: false,
      hasSoftwareKeyboard,
      isSoftwareKeyboardOpen,
      sendShortcut,
      prompt: event.currentTarget.value,
    }) === "foreground";
}
