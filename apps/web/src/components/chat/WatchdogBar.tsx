import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { msg, useMessages } from "gt-react";
import { TerminalIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";

import { ThreadNowLine } from "./ThreadNow";
import type { ActiveWatchdog } from "./WatchdogBar.logic";

/**
 * Commands an agent left running through `watchdog_run`. Each wakes the thread when it ends,
 * so the line only says what is still out there. Mount it only while tasks run: it holds the
 * minute tick, so an idle chat never re-renders for the clock.
 */
export function WatchdogBar({ tasks }: { readonly tasks: ReadonlyArray<ActiveWatchdog> }) {
  const m = useMessages();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const oldest = tasks.reduce<ActiveWatchdog | undefined>(
    (first, task) => (first === undefined || task.startedAtMs < first.startedAtMs ? task : first),
    undefined,
  );
  if (oldest === undefined) return null;
  const elapsedMinutes = Math.floor((nowMs - oldest.startedAtMs) / 60_000);
  const labels = tasks.map((task) => task.label).join(", ");
  return (
    <div data-watchdog-bar="true" role="status">
      <ThreadNowLine
        item={{
          id: "watchdog",
          icon: <TerminalIcon />,
          title:
            tasks.length === 1
              ? m(msg`Running in background: ${{ label: oldest.label }}`)
              : m(msg`${{ count: tasks.length }} commands running in background: ${{ labels }}`),
          description:
            elapsedMinutes < 1
              ? m(msg("wakes this thread when done"))
              : m(
                  msg`${{ elapsed: formatDuration(elapsedMinutes * 60_000, m) }} · wakes this thread when done`,
                ),
        }}
      />
    </div>
  );
}
