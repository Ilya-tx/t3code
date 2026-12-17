import { createFileRoute } from "@tanstack/react-router";

import { AgentChatPage } from "../components/agentChat/AgentChatPage";

export const Route = createFileRoute("/_chat/agents")({
  validateSearch: (search: Record<string, unknown>): { readonly view?: "workers" } =>
    search.view === "workers" ? { view: "workers" } : {},
  component: AgentsRoute,
});

function AgentsRoute() {
  const { view } = Route.useSearch();
  return <AgentChatPage key={view ?? "agents"} initialWorkers={view === "workers"} />;
}
