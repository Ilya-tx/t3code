import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import type { AccountPoolThread } from "../phase2/failover/accountPoolInstances";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
} from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { useThreadShell } from "../state/entities";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope, configPending } = useSettingsScope();
  const gt = useGT();
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  // Only the saved server thread Settings opened over, in this environment; never a draft.
  const shownRef =
    modalOpen &&
    shownTarget?.kind === "server" &&
    shownTarget.threadRef.environmentId === environment?.environmentId
      ? shownTarget.threadRef
      : null;
  const shell = useThreadShell(shownRef);
  if (!environment && configPending) {
    return (
      <SettingsPageContainer>
        <SettingsLoadingNotice />
      </SettingsPageContainer>
    );
  }
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt`Reconnect ${{ label: scope.label }} to set up its providers.`
          : gt`Connect an environment to set up its providers.`}
      </p>
    );
  }
  const projectIds =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members
          .filter((member) => member.environmentId === environment.environmentId)
          .map((member) => member.id)
      : null;
  const poolThread: AccountPoolThread | undefined =
    shownRef !== null &&
    shell !== null &&
    shell.id === shownRef.threadId &&
    shell.environmentId === environment.environmentId &&
    shell.archivedAt === null &&
    shell.handoff === null &&
    (projectIds === null || projectIds.includes(shell.projectId))
      ? {
          environmentId: shell.environmentId,
          threadId: shell.id,
          projectId: shell.projectId,
          activeInstanceId: shell.runtime?.providerInstanceId ?? shell.modelSelection.instanceId,
        }
      : undefined;
  return (
    <ProviderSettingsPanel
      environmentId={environment.environmentId}
      {...(target.instanceId ? { instanceId: target.instanceId } : {})}
      projectIds={projectIds ?? []}
      poolThread={poolThread}
      scoped
    />
  );
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { environmentId?: EnvironmentId; instanceId?: ProviderInstanceId | undefined } => {
    const environmentId = Option.getOrUndefined(decodeEnvironmentId(raw.environmentId));
    return {
      ...(environmentId ? { environmentId } : {}),
      // An explicit undefined stops an invalid raw id from surviving the router's search merge.
      instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
    };
  },
  component: SettingsProvidersRoute,
});
