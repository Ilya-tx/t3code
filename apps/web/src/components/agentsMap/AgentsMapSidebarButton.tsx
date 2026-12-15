import { useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { NetworkIcon } from "lucide-react";

import { useQuietThreadShells } from "~/state/entities";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { SidebarMenuButton } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { agentStatusOf } from "./agentsMap.logic";

/** Opens the agents map from the sidebar's search row; a green dot says agents are at work. */
export function AgentsMapSidebarButtonView({ running }: { readonly running: number }) {
  const gt = useGT();
  const navigate = useNavigate();
  const leave = useNavigateToMainApp();
  const open = useLocation({ select: (location) => location.pathname === "/agents" });
  const label = gt`Agents map`;
  const tooltip =
    running === 0
      ? label
      : gt`Agents map (${plural({ running }, { one: part`${{ running }} running`, other: part`${{ running }} running` })})`;
  return (
    <SharedTooltipTrigger
      render={
        <SidebarMenuButton
          size="icon"
          type="button"
          isActive={open}
          aria-label={tooltip}
          aria-current={open ? "page" : undefined}
          onClick={() => void (open ? leave() : navigate({ to: "/agents" }))}
          className="relative size-7 shrink-0"
        />
      }
      label={tooltip}
    >
      <NetworkIcon />
      {running > 0 ? (
        <span
          aria-hidden
          data-testid="agents-running-dot"
          className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-success ring-2 ring-sidebar"
        />
      ) : null}
      <span
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </SharedTooltipTrigger>
  );
}

export function AgentsMapSidebarButton() {
  const running = useQuietThreadShells().filter(
    (shell) => shell.archivedAt === null && agentStatusOf(shell) === "running",
  ).length;
  return <AgentsMapSidebarButtonView running={running} />;
}
