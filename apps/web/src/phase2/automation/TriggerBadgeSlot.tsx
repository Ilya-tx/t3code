import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { Badge } from "../../components/ui/badge";
import { phase2AutomationEventsAtom } from "../phase2UiState";

export function TriggerBadgeSlot(props: { readonly environmentIds: readonly EnvironmentId[] }) {
  const gt = useGT();
  const triggers = useAtomValue(phase2AutomationEventsAtom).filter((trigger) =>
    props.environmentIds.includes(trigger.environmentId),
  );
  if (triggers.length === 0) return null;

  // Badges only: the host task row's Switch stays the one-click disable.
  return (
    <ul className="space-y-1 px-3 sm:px-4">
      {triggers.map((trigger) => (
        <li
          key={`${trigger.environmentId}:${trigger.kind === "event" ? trigger.rule.taskId : trigger.taskId}`}
          className="flex min-w-0 items-center gap-2 text-sm"
        >
          <span className="min-w-0 truncate">{trigger.taskTitle}</span>
          <Badge variant="outline">
            {trigger.kind === "event" ? (
              gt`On ${{ event: trigger.rule.source }}`
            ) : (
              <T>Trigger unavailable</T>
            )}
          </Badge>
        </li>
      ))}
    </ul>
  );
}
