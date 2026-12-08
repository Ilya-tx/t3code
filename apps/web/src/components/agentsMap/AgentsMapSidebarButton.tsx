import { useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { NetworkIcon } from "lucide-react";

import { useAgentChatBadges } from "~/state/agentChat";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { SidebarMenuButton } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Opens the agent chat from the sidebar's search row: a count when agents need you, a green dot while they work. */
export function AgentsMapSidebarButton() {
  const gt = useGT();
  const navigate = useNavigate();
  const leave = useNavigateToMainApp();
  const open = useLocation({ select: (location) => location.pathname === "/agents" });
  const { runningCount: running, needsYouCount: needsYou } = useAgentChatBadges();
  const label = gt`Agents map`;
  const tooltip =
    needsYou > 0
      ? running > 0
        ? gt`Agents map (${plural({ needsYou }, { one: part`${{ needsYou }} needs you`, other: part`${{ needsYou }} need you` })}, ${plural({ running }, { one: part`${{ running }} running`, other: part`${{ running }} running` })})`
        : gt`Agents map (${plural({ needsYou }, { one: part`${{ needsYou }} needs you`, other: part`${{ needsYou }} need you` })})`
      : running > 0
        ? gt`Agents map (${plural({ running }, { one: part`${{ running }} running`, other: part`${{ running }} running` })})`
        : label;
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
      {needsYou > 0 ? (
        <span
          aria-hidden
          data-testid="agents-needs-you-badge"
          className="pointer-events-none absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-3xs leading-none font-semibold text-primary-foreground tabular-nums ring-2 ring-sidebar"
        >
          {needsYou > 9 ? "9+" : needsYou}
        </span>
      ) : null}
      {running > 0 ? (
        <span
          aria-hidden
          data-testid="agents-running-dot"
          className={
            needsYou > 0
              ? "pointer-events-none absolute right-1 bottom-1 size-1.5 rounded-full bg-success ring-2 ring-sidebar"
              : "pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-success ring-2 ring-sidebar"
          }
        />
      ) : null}
      <span
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </SharedTooltipTrigger>
  );
}
