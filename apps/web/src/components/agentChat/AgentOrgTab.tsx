import { useSeatThreads } from "~/state/agentSeats";
import { agentKey } from "../agentsMap/agentsMap.logic";
import { AgentsMap, type AgentThreadRef, useOpenAgentThread } from "../AgentsMap";
import type { AgentChatSlotContext } from "./AgentChatPage";
import { AgentRoster } from "./AgentRoster";
import { AgentSeatMap, FrontDoorMenu } from "./AgentSeatMap";

type OrgView = "seats" | "map" | "workers";

export function AgentOrgTab({
  context,
  view,
}: {
  readonly context: AgentChatSlotContext;
  readonly view: OrgView;
}) {
  const openThread = useOpenAgentThread();
  const threads = useSeatThreads();
  const members = Array.from(context.snapshot.members.values());
  const memberByThread = new Map(
    members.flatMap((member) =>
      member.environmentId && member.threadId
        ? [[agentKey(member.environmentId, member.threadId), member.id] as const]
        : [],
    ),
  );
  /** Seats and map open the agent's profile in place; a thread with no member opens directly. */
  const openAgent = (ref: AgentThreadRef) => {
    const memberId = memberByThread.get(agentKey(ref.environmentId, ref.threadId));
    if (memberId === undefined) openThread(ref);
    else context.openProfile(memberId);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {view === "seats" && threads.some((thread) => thread.frontDoor) ? (
        <div className="self-end px-3 py-1">
          <FrontDoorMenu threads={threads} />
        </div>
      ) : null}
      {view === "seats" ? (
        <AgentSeatMap threads={threads} onOpen={openAgent} />
      ) : view === "map" ? (
        <AgentsMap embedded onSelectAgent={openAgent} />
      ) : (
        <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col px-2 pt-4 sm:px-6 sm:pt-8">
          <AgentRoster
            members={members}
            onOpenProfile={context.openProfile}
            onOpenThread={openThread}
          />
        </div>
      )}
    </div>
  );
}
