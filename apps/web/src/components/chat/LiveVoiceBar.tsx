import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { PointerEvent } from "react";

import { cn } from "~/lib/utils";
import {
  handsFreeWantsMicrophone,
  type HandsFreeHold,
  type HandsFreePauseReason,
  type HandsFreePhase,
} from "../../readAloud/handsFreeVad";
import { Button } from "../ui/button";

const METER_BARS = [0.6, 1, 0.75];

/** Three bars that follow the microphone level; still when nothing is heard. */
function LevelMeter({ level, active }: { level: number; active: boolean }) {
  return (
    <span aria-hidden="true" className="flex h-3 items-center gap-px">
      {METER_BARS.map((weight) => (
        <span
          key={weight}
          className={cn(
            "w-0.5 rounded-full bg-current transition-transform duration-75 motion-reduce:transition-none",
            active ? "text-primary" : "text-muted-foreground/60",
          )}
          style={{
            height: "100%",
            transform: `scaleY(${active ? Math.max(0.2, Math.min(1, level * 2.5 * weight)) : 0.2})`,
          }}
        />
      ))}
    </span>
  );
}

/**
 * The hands-free conversation's state, with a way to talk now and a way out. `off` means live
 * voice reads replies aloud here and waits for a press before it listens.
 */
export function LiveVoiceBar({
  phase,
  hold,
  pauseReason,
  sendPending,
  level,
  microphoneReady,
  onStart,
  onInterrupt,
  onResume,
  onStop,
}: {
  phase: HandsFreePhase;
  hold: HandsFreeHold | null;
  pauseReason: HandsFreePauseReason | null;
  /** A send is on its way, so nobody can talk over it yet. */
  sendPending: boolean;
  level: number;
  microphoneReady: boolean;
  onStart: () => void;
  onInterrupt: () => void;
  onResume: () => void;
  onStop: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const listening = handsFreeWantsMicrophone(phase);
  const label =
    !microphoneReady || phase === "off"
      ? gt`Reading replies aloud`
      : phase === "listening"
        ? gt`Listening`
        : phase === "hearing"
          ? gt`Hearing you`
          : phase === "submitting"
            ? gt({ context: "live voice: the spoken message is being sent" })`Sending`
            : phase === "waiting-reply"
              ? gt({ context: "live voice: the agent is working on a reply" })`Thinking`
              : phase === "speaking"
                ? gt({ context: "live voice: a reply is being read aloud" })`Speaking`
                : phase === "held"
                  ? hold === "question"
                    ? gt`Paused while a question waits for your answer`
                    : gt`Paused while the draft has text`
                  : phase === "paused"
                    ? pauseReason === "no-speech"
                      ? gt`Paused after hearing nothing`
                      : pauseReason === "blocked"
                        ? gt`Microphone blocked`
                        : gt`Paused after repeated errors`
                    : gt`One moment`;
  const canTalkNow =
    microphoneReady &&
    !sendPending &&
    (phase === "waiting-reply" || phase === "speaking" || phase === "cooldown");
  // Like the microphone, a press leaves the caret in the editor.
  const keepFocus = (event: PointerEvent) => event.preventDefault();
  return (
    <div
      data-live-voice-bar={phase}
      className="flex min-w-0 items-center gap-2 px-3 pt-1.5 text-xs text-muted-foreground"
    >
      <LevelMeter level={level} active={microphoneReady && listening} />
      <span role="status" className="min-w-0 truncate">
        {label}
      </span>
      {microphoneReady ? null : (
        <Button
          type="button"
          size="compact"
          variant="link"
          onClick={() =>
            void navigate({ to: "/settings/voice", hash: "voice-transcription-destination" })
          }
        >
          {gt`Set up voice input to talk hands-free`}
        </Button>
      )}
      <span className="ms-auto flex shrink-0 items-center gap-1">
        {canTalkNow ? (
          <Button
            type="button"
            size="compact"
            variant="ghost-muted"
            onPointerDown={keepFocus}
            onClick={onInterrupt}
          >
            {phase === "speaking" ? gt`Interrupt` : gt`Speak now`}
          </Button>
        ) : null}
        {microphoneReady && (phase === "off" || phase === "paused") ? (
          <Button
            type="button"
            size="compact"
            variant="ghost-muted"
            onPointerDown={keepFocus}
            onClick={phase === "off" ? onStart : onResume}
          >
            {phase === "off" ? gt`Start listening` : gt`Resume listening`}
          </Button>
        ) : null}
        <Button
          type="button"
          size="compact"
          variant="ghost-muted"
          aria-label={gt`Stop live voice`}
          onPointerDown={keepFocus}
          onClick={onStop}
        >
          {gt({ context: "verb, turns live voice off" })`Stop`}
        </Button>
      </span>
    </div>
  );
}
