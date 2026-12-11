import { useGT } from "gt-react";
import { useState } from "react";

import { useSeatThreads } from "~/state/agentSeats";
import { AgentsMap, useOpenAgentThread } from "../AgentsMap";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import type { AgentChatSlotContext } from "./AgentChatPage";
import { AgentSeatMap, FrontDoorMenu } from "./AgentSeatMap";

/** Who answers to whom: the fixed map of seats, or the pan-and-zoom map of every thread. */
export function AgentOrgTab({ context }: { readonly context: AgentChatSlotContext }) {
  const gt = useGT();
  const [view, setView] = useState<"seats" | "map">("seats");
  const openThread = useOpenAgentThread();
  const threads = useSeatThreads();
  const members = Array.from(context.snapshot.members.values());
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <ToggleGroup
          aria-label={gt`Show the org as`}
          value={[view]}
          onValueChange={(next) => {
            if (next[0] === "seats" || next[0] === "map") setView(next[0]);
          }}
        >
          <Toggle value="seats">
            {gt({ context: "view agents placed in a fixed chart of roles" })`Seats`}
          </Toggle>
          <Toggle value="map">
            {gt({ context: "view agents as a diagram of who started whom" })`Map`}
          </Toggle>
        </ToggleGroup>
        {view === "seats" && threads.some((thread) => thread.frontDoor) ? (
          <FrontDoorMenu threads={threads} />
        ) : null}
      </div>
      {view === "seats" ? (
        <AgentSeatMap threads={threads} />
      ) : (
        <AgentsMap
          embedded
          onSelectAgent={(ref) => {
            const member = members.find(
              (entry) =>
                entry.environmentId === ref.environmentId && entry.threadId === ref.threadId,
            );
            if (member) context.openProfile(member.id);
            else openThread(ref);
          }}
        />
      )}
    </div>
  );
}
