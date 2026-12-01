import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { msg, useMessages } from "gt-react";
import { TerminalIcon } from "lucide-react";

import { ThreadNowLine } from "./ThreadNow";
import type { ActiveWatchdog } from "./WatchdogBar.logic";

/**
 * Commands an agent left running through `watchdog_run`. Each wakes the thread when it ends,
 * so the line only says what is still out there.
 */
export function WatchdogBar({
  tasks,
  nowMs,
}: {
  readonly tasks: ReadonlyArray<ActiveWatchdog>;
  /** Minute precision is enough, and keeps the line from repainting every second. */
  readonly nowMs: number;
}) {
  const m = useMessages();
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
              ? m(msg("Running in background: {label}", { label: oldest.label }))
              : m(
                  msg("{count} commands running in background: {labels}", {
                    count: tasks.length,
                    labels,
                  }),
                ),
          description:
            elapsedMinutes < 1
              ? m(msg("wakes this thread when done"))
              : m(
                  msg("{elapsed} · wakes this thread when done", {
                    elapsed: formatDuration(elapsedMinutes * 60_000, m),
                  }),
                ),
        }}
      />
    </div>
  );
}
