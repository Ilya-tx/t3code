import { createFileRoute } from "@tanstack/react-router";

import { AgentChatPage } from "../components/agentChat/AgentChatPage";

export const Route = createFileRoute("/_chat/agents")({
  component: AgentChatPage,
});
