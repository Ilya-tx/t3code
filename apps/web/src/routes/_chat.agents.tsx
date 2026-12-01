import { createFileRoute } from "@tanstack/react-router";

import { AgentsMapPage } from "../components/AgentsMap";

export const Route = createFileRoute("/_chat/agents")({
  component: AgentsMapPage,
});
