import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { useEffect } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useOwnerWindow } from "../../lib/ownerWindow";
import {
  readAloudProblemAtom,
  readAloudSpeakingAtom,
  startReadAloud,
  stopReadAloud,
  watchReadAloudThread,
} from "../../readAloud/readAloud";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { LiveVoiceIcon } from "./LiveVoiceIcon";

/** While read aloud is on, speaks the thread this is mounted for. Renders nothing. */
export function ReadAloudThreadWatch({
  environmentId,
  threadId,
  isServerThread,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  isServerThread: boolean;
}) {
  const enabled = useClientSettings((settings) => settings.readAloudEnabled);
  const ownerWindow = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the audio player to the open thread's updates and releases it
  useEffect(() => {
    if (!enabled) return;
    return watchReadAloudThread(
      scopeThreadRef(environmentId, threadId),
      isServerThread,
      ownerWindow,
    );
  }, [enabled, environmentId, threadId, isServerThread, ownerWindow]);
  return null;
}

/** The live voice button beside the composer's microphone. */
export function ReadAloudToggle({
  onTurnOn,
}: {
  /**
   * Hands-free listening starts here too, inside the press that turns live voice on, or once its
   * provider's key is confirmed.
   */
  onTurnOn?: (() => void) | undefined;
}) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const enabled = useClientSettings((settings) => settings.readAloudEnabled);
  const problem = useAtomValue(readAloudProblemAtom);
  const speaking = useAtomValue(readAloudSpeakingAtom);
  const label = onTurnOn
    ? gt`Live voice: talk hands-free and hear replies`
    : gt`Live voice: read replies aloud`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          aria-pressed={enabled}
          data-pressed={enabled ? "" : undefined}
          // Like the microphone, a press leaves the caret in the editor.
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            if (enabled) return stopReadAloud();
            // Listening follows only once live voice is on: never after it refused to start.
            const started = startReadAloud(ownerWindow);
            if (started === true) onTurnOn?.();
            else if (started !== false)
              void started.then((confirmed) => {
                if (confirmed) onTurnOn?.();
              });
          }}
          className="shrink-0"
        >
          <LiveVoiceIcon
            className={enabled ? "text-primary" : undefined}
            speaking={enabled && speaking}
          />
        </Button>
      }
      label={
        problem !== null && !enabled
          ? problem
          : enabled
            ? label
            : onTurnOn
              ? gt`Live voice: talk hands-free and hear replies (off)`
              : gt`Live voice: read replies aloud (off)`
      }
    />
  );
}
