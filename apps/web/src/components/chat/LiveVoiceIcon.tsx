import type { SVGProps } from "react";

import { cn } from "~/lib/utils";

const BAR = "origin-center [transform-box:fill-box]";

/** A speech bubble holding a waveform, drawn like a lucide icon. `speaking` pulses the bars. */
export function LiveVoiceIcon({
  speaking = false,
  ...props
}: SVGProps<SVGSVGElement> & { speaking?: boolean }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M12 3a9 9 0 0 1 0 18c-1.4 0-2.8-.3-4-.9L3 21l1-4.4A9 9 0 0 1 12 3z" />
      <line
        className={cn(BAR, speaking && "motion-safe:animate-live-voice")}
        x1="8.5"
        y1="10.5"
        x2="8.5"
        y2="13.5"
      />
      <line
        className={cn(BAR, speaking && "motion-safe:animate-live-voice-2")}
        x1="12"
        y1="8"
        x2="12"
        y2="16"
      />
      <line
        className={cn(BAR, speaking && "motion-safe:animate-live-voice-3")}
        x1="15.5"
        y1="10"
        x2="15.5"
        y2="14"
      />
    </svg>
  );
}
