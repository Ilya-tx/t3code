import { CLI_RELEASE_REPOSITORY } from "@t3tools/shared/cliRelease";

/**
 * The one place that names this app. The source keeps upstream's name, so upstream merges stay
 * small; the build puts this name in. See scripts/brand/README.md.
 */
export const BRAND = {
  name: "TX",
  /** Bundle identifier of the desktop app. */
  appId: "io.github.ilya-tx.tx",
  artifactPrefix: "TX",
} as const;

/** Where this fork publishes its releases, and the scripts that install them. */
const RELEASES = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/latest`;
const SCRIPTS = `https://raw.githubusercontent.com/${CLI_RELEASE_REPOSITORY}/main/scripts`;

export interface FilePatch {
  /** Ends the module's path. */
  readonly file: string;
  readonly from: string;
  readonly to: string;
  /** Left out in tests, which cover the upstream behaviour. */
  readonly buildOnly?: boolean;
}

/**
 * Edits for the few places where a name swap alone reads wrong. Every one must match, so an
 * upstream change to one of these lines fails the build instead of showing the old look.
 */
export const FILE_PATCHES: ReadonlyArray<FilePatch> = [
  {
    file: "/apps/web/src/components/sidebar/SidebarChrome.tsx",
    from: '<T3Wordmark aria-label="T3" className="h-[1cap] w-auto shrink-0" />',
    to: '<T3Wordmark aria-hidden className="h-[1cap] w-auto shrink-0" />',
  },
  {
    file: "/apps/web/src/components/sidebar/SidebarChrome.tsx",
    from: '{"Code"}',
    to: "{null}",
  },
  {
    file: "/apps/web/src/components/ui/standalone-page.tsx",
    from: '<span className="text-lg font-medium tracking-tight">Code</span>',
    to: "",
  },
  {
    file: "/apps/desktop/src/app/DesktopEnvironment.ts",
    from: "displayName: `${APP_BASE_NAME} (${stageLabel})`",
    to: 'displayName: stageLabel === "Beta" ? APP_BASE_NAME : `${APP_BASE_NAME} (${stageLabel})`',
  },
  {
    // The start of this line is matched when old transcripts are read, so it stays.
    file: "/packages/provider-core/src/server/runtimeInstructions.ts",
    from: "you are running in T3 Code through",
    to: "you are running in T3 Code, which this app calls TX, through",
  },
  {
    file: "/apps/web/src/components/chat/ThreadDetailsMachineLoad.tsx",
    from: 'text-muted-foreground">T3</span>',
    to: 'text-muted-foreground">TX</span>',
  },
  // Links that would install the official app over this one, or send our users to its makers.
  {
    file: "/apps/web/src/branding.ts",
    from: 'DESKTOP_DOWNLOAD_URL = "https://t3.codes/download"',
    to: `DESKTOP_DOWNLOAD_URL = "${RELEASES}"`,
  },
  {
    file: "/apps/web/src/lib/bootError.ts",
    from: 'DOWNLOAD_URL = "https://t3.codes/download"',
    to: `DOWNLOAD_URL = "${RELEASES}"`,
  },
  {
    file: "/apps/web/src/lib/bootError.ts",
    from: "https://github.com/pingdotgg/t3code/issues/new",
    to: `https://github.com/${CLI_RELEASE_REPOSITORY}/issues/new`,
  },
  {
    file: "/apps/web/src/components/InstallT3Commands.tsx",
    from: "https://t3.codes/install.sh",
    to: `${SCRIPTS}/install.sh`,
  },
  {
    file: "/apps/web/src/components/InstallT3Commands.tsx",
    from: "https://t3.codes/install.ps1",
    to: `${SCRIPTS}/install.ps1`,
  },
  {
    file: "/apps/server/src/cli/install.ts",
    from: "https://t3.codes/install.sh",
    to: `${SCRIPTS}/install.sh`,
  },
  {
    file: "/apps/server/src/cli/install.ts",
    from: "https://t3.codes/install.ps1",
    to: `${SCRIPTS}/install.ps1`,
  },
  {
    file: "/apps/server/src/cloud/servicePreflight.ts",
    from: "https://t3.codes/install.sh",
    to: `${SCRIPTS}/install.sh`,
  },
  {
    file: "/packages/ssh/src/tunnel.ts",
    from: "https://t3.codes/install.sh",
    to: `${SCRIPTS}/install.sh`,
  },
  {
    file: "/packages/shared/src/cliRelease.ts",
    from: '"https://t3.codes/download?channel=nightly"',
    to: `"${RELEASES}"`,
  },
  {
    file: "/packages/shared/src/cliRelease.ts",
    from: '"https://t3.codes/download"',
    to: `"${RELEASES}"`,
  },
  {
    file: "/apps/web/src/components/desktopUpdate.logic.ts",
    from: 'DEFAULT_DESKTOP_RELEASE_REPOSITORY = "pingdotgg/t3code"',
    to: `DEFAULT_DESKTOP_RELEASE_REPOSITORY = "${CLI_RELEASE_REPOSITORY}"`,
  },
  {
    // Usage reports go to the makers of the official app.
    file: "/packages/contracts/src/settings.ts",
    from: 'DEFAULT_TELEMETRY_TIER: TelemetryTier = "minimal"',
    to: 'DEFAULT_TELEMETRY_TIER: TelemetryTier = "off"',
  },
  {
    // It files reports about this fork with the official project.
    file: "/apps/web/src/components/CommandPalette.tsx",
    from: "?.environment.capabilities.triage === true",
    to: "?.environment.capabilities.triage === true && false",
  },
  {
    file: "/apps/web/src/components/settings/SettingsPanels.tsx",
    from: '<SettingsSection id="legal" title={gt`Legal`}>',
    to: '<SettingsSection id="legal" title={gt`Legal`}><SettingsRow title="Credits" description="TX is based on T3 Code. It is not made by or connected to T3 Tools." />',
  },
  {
    file: "/apps/web/src/components/settings/SettingsPanels.tsx",
    from: "How we handle your data, including the pseudonymous product usage data T3 Code collects.",
    to: "TX sends no usage data and does not contact T3 Tools.",
  },
  {
    // Nothing in TX talks to the makers of T3 Code.
    file: "/packages/shared/src/makersServices.ts",
    from: "MAKERS_SERVICES: boolean = true",
    to: "MAKERS_SERVICES: boolean = false",
    buildOnly: true,
  },
  // The addresses that are left, in case something still reads them.
  {
    file: "/apps/web/src/branding.ts",
    from: 'MOBILE_APP_URL = "https://t3.codes/mobile"',
    to: `MOBILE_APP_URL = "${RELEASES}"`,
  },
  {
    file: "/apps/web/src/legalLinks.ts",
    from: 'PRIVACY_POLICY_URL = "https://t3.codes/privacy-policy"',
    to: `PRIVACY_POLICY_URL = "${RELEASES}"`,
  },
  {
    file: "/packages/client-runtime/src/newProvider.ts",
    from: "https://github.com/pingdotgg/t3code/blob/main/docs/user/faq.md#can-i-add-a-bunch-of-accounts-for-one-provider",
    to: `https://github.com/${CLI_RELEASE_REPOSITORY}/blob/main/docs/user/faq.md#can-i-add-a-bunch-of-accounts-for-one-provider`,
  },
  {
    file: "/apps/web/src/components/workflows/WorkflowInbox.tsx",
    from: "https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md",
    to: `https://github.com/${CLI_RELEASE_REPOSITORY}/blob/main/docs/user/workflows.md`,
  },
  {
    file: "/packages/provider-cursor/src/server/adapter.ts",
    from: "https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-grok.md",
    to: `https://github.com/${CLI_RELEASE_REPOSITORY}/blob/main/docs/user/providers-grok.md`,
  },
  {
    file: "/apps/web/src/components/cloud/TunnelUsage.tsx",
    from: 'T3CHAT_SUBSCRIPTION_URL = "https://t3.chat/settings/subscription"',
    to: 'T3CHAT_SUBSCRIPTION_URL = "https://t3chat.invalid/settings/subscription"',
  },
  {
    file: "/apps/desktop/src/window/DesktopFrontendPages.ts",
    from: 'GUIDE = "https://t3.codes/docs/custom-frontends"',
    to: `GUIDE = "https://github.com/${CLI_RELEASE_REPOSITORY}/blob/main/docs/user/custom-frontends.md"`,
  },
  {
    file: "/apps/desktop/src/window/DesktopFrontendPages.ts",
    from: 'TERMS = "https://t3.codes/terms-of-service#liability"',
    to: `TERMS = "https://github.com/${CLI_RELEASE_REPOSITORY}/blob/main/LICENSE"`,
  },
  {
    file: "/packages/contracts/src/t3ProjectFile.ts",
    from: 'T3_PROJECT_FILE_SCHEMA_URL = "https://t3.codes/schema/t3.json"',
    to: 'T3_PROJECT_FILE_SCHEMA_URL = "urn:tx:schema:t3.json"',
  },
  {
    file: "/packages/contracts/src/t3ProjectFile.ts",
    from: "Checked-in project configuration for T3 Code (t3.json at the repository root). See https://t3.codes for documentation.",
    to: "Checked-in project configuration for TX (t3.json at the repository root).",
  },
  {
    file: "/packages/contracts/src/environmentHttp.ts",
    from: "https://github.com/pingdotgg/t3code/blob/main/docs/user/t3-connect-troubleshooting.md#${section}",
    to: `https://github.com/${CLI_RELEASE_REPOSITORY}/blob/main/docs/user/t3-connect-troubleshooting.md#\${section}`,
  },
  {
    file: "/packages/contracts/src/server.ts",
    from: "https://github.com/pingdotgg/t3code/blob/main/docs/user/updating.md#${section}",
    to: `https://github.com/${CLI_RELEASE_REPOSITORY}/blob/main/docs/user/updating.md#\${section}`,
  },
  {
    // Which "More info" links in a message can be opened: the guides above.
    file: "/packages/client-runtime/src/state/server.ts",
    from: 'T3_DOCS_PATH_PREFIX = "/pingdotgg/t3code/blob/main/docs/"',
    to: `T3_DOCS_PATH_PREFIX = "/${CLI_RELEASE_REPOSITORY}/blob/main/docs/"`,
  },
  {
    file: "/packages/shared/src/connectAuth.ts",
    from: 'DEFAULT_HOSTED_APP_URL = "https://app.t3.codes"',
    to: 'DEFAULT_HOSTED_APP_URL = "https://hosted-app.invalid"',
    buildOnly: true,
  },
  {
    file: "/packages/shared/src/providerAuthReturnUrl.ts",
    from: 'url.origin === "https://app.t3.codes"',
    to: 'url.origin === "https://hosted-app.invalid"',
  },
  {
    file: "/packages/source-control-github/src/server/githubStackRebase.ts",
    from: 'GIT_CONFIG_VALUE_2: "noreply@t3.codes"',
    to: 'GIT_CONFIG_VALUE_2: "noreply@users.noreply.github.com"',
  },
  {
    file: "/packages/client-runtime/src/githubStarPrompt.ts",
    from: 'GITHUB_STAR_PROMPT_REPOSITORY = "pingdotgg/t3code"',
    to: `GITHUB_STAR_PROMPT_REPOSITORY = "${CLI_RELEASE_REPOSITORY}"`,
  },
  {
    file: "/packages/client-runtime/src/threadRowPreviewThreads.ts",
    from: 'repository: "pingdotgg/t3code"',
    to: `repository: "${CLI_RELEASE_REPOSITORY}"`,
  },
  {
    file: "/packages/client-runtime/src/threadRowPreviewThreads.ts",
    from: "https://github.com/pingdotgg/t3code/pull/${spec.pullRequest.number}",
    to: `https://github.com/${CLI_RELEASE_REPOSITORY}/pull/\${spec.pullRequest.number}`,
  },
  {
    file: "/packages/client-runtime/src/threadRowPreviewThreads.ts",
    from: 'scope: "pingdotgg/t3code"',
    to: `scope: "${CLI_RELEASE_REPOSITORY}"`,
  },
  {
    file: "/packages/client-runtime/src/threadRowPreviewThreads.ts",
    from: "https://github.com/pingdotgg/t3code/issues/${41 + issue}",
    to: `https://github.com/${CLI_RELEASE_REPOSITORY}/issues/\${41 + issue}`,
  },
  {
    file: "/apps/server/src/telemetry/AnalyticsService.ts",
    from: 'Config.withDefault("https://ingest.t3.codes")',
    to: 'Config.withDefault("https://ingest.invalid")',
  },
  {
    file: "/apps/server/src/provider/ModelManifest.ts",
    from: '"https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json"',
    to: '"https://manifest.invalid/model-manifest.json"',
  },
  {
    file: "/apps/server/src/cloud/npmRelease.ts",
    from: "`https://registry.npmjs.org/t3/${spec}`",
    to: "`https://registry.invalid/t3/${spec}`",
  },
  {
    file: "/apps/server/src/cloud/publicConfig.ts",
    from: 'NIGHTLY_HOSTED_APP_URL = "https://nightly.app.t3.codes"',
    to: 'NIGHTLY_HOSTED_APP_URL = "https://hosted-app.invalid"',
  },
  {
    file: "/apps/server/src/triage/TriageService.ts",
    from: 'T3CODE_REPOSITORY_URL = "https://github.com/pingdotgg/t3code"',
    to: `T3CODE_REPOSITORY_URL = "https://github.com/${CLI_RELEASE_REPOSITORY}"`,
  },
  {
    file: "/apps/server/src/triage/TriageService.ts",
    from: 'client.webDeployment === "hosted" ? "(app.t3.codes)" : undefined',
    to: "undefined",
  },
  {
    file: "/apps/server/src/project/ManagedProjectFolders.ts",
    from: '"Created in [T3 Code](https://t3.codes)."',
    to: '"Created in TX."',
  },
  {
    file: "/apps/server/src/policy/policyTemplates.ts",
    from: 'label: "Remote: phones, other computers, app.t3.codes"',
    to: 'label: "Remote: phones, other computers"',
  },
  {
    file: "/apps/server/src/auth/McpOAuth.ts",
    from: '"Outside MCP clients get app.t3.codes thread links"',
    to: '"Outside MCP clients get local thread links"',
  },
  {
    file: "/packages/audio-cpp/src/runtime.ts",
    from: "`https://github.com/pingdotgg/audio.cpp/releases/download/${AUDIO_CPP_VERSION}/${filename}`",
    to:
      "`https://github.com/" +
      CLI_RELEASE_REPOSITORY +
      "/releases/download/audio-${AUDIO_CPP_VERSION}/${filename}`",
  },
  {
    file: "/packages/audio-cpp/src/runtime.ts",
    from: "`https://github.com/pingdotgg/audio.cpp/releases/download/${AUDIO_CPP_VERSION}/audio-${AUDIO_CPP_VERSION}-espeak-ng-data.bin`",
    to:
      "`https://github.com/" +
      CLI_RELEASE_REPOSITORY +
      "/releases/download/audio-${AUDIO_CPP_VERSION}/audio-${AUDIO_CPP_VERSION}-espeak-ng-data.bin`",
  },
  {
    file: "/apps/server/src/speech/LocalSpeechSynthesis.ts",
    from: "`https://github.com/pingdotgg/audio.cpp/releases/download/${VOICE_CLIP_RELEASE}/${filename}`",
    to:
      "`https://github.com/" +
      CLI_RELEASE_REPOSITORY +
      "/releases/download/audio-${VOICE_CLIP_RELEASE}/${filename}`",
  },
  {
    // Our releases have one track, so nothing is a beta.
    file: "/apps/web/src/branding.logic.ts",
    from: 'input.stageLabel.trim().toLowerCase() === "latest"',
    to: '["latest", "beta"].includes(input.stageLabel.trim().toLowerCase())',
  },
];

/** Phrases rewritten besides the full name. `rename.ts` decides about a "T3" on its own. */
export const PHRASES: ReadonlyArray<readonly [from: string, to: string]> = [
  ["T3 home", "TX home"],
  ["T3 server", "TX server"],
  ["T3 thread", "TX thread"],
  ["T3's browser", "TX's browser"],
  ["T3’s browser", "TX’s browser"],
  ["<strong>T3</strong> Code", "<strong>TX</strong>"],
];

/**
 * Text that keeps the official name because it is about the official project, its services or its
 * apps, or because another program compares it. Longest match wins over the rename.
 */
export const KEPT_TEXT: ReadonlyArray<string> = [
  // Attribution.
  "based on T3 Code",
  "official T3 Code",
  // The official GitHub App and phone apps people sign in to or install.
  "T3 Code for GitHub",
  "T3 Code mobile app",
  "T3 Code widget",
  "next version of the T3 Code",
  "T3 Code triage playbook",
  // Markers in files and stored records that older builds wrote and both builds look for.
  "Written by T3 Code",
  "# Added by T3 Code",
  "T3 Code · ",
  "T3 Code (background compaction)",
  "[T3 Code: ",
  // What other companies' sign-ins know this client by; some only let known names in.
  'agent_name_hint: "T3 Code"',
  'client_name: "T3 Code"',
  'CODEX_CLIENT_NAME = "T3 Code"',
  'title: "T3 Code", version:',
];

/** Modules left alone: text for agents, some of it matched in old transcripts, and old folders. */
export const KEPT_FILES: ReadonlyArray<string> = [
  "/packages/provider-core/src/server/orchestrationInstructions.ts",
  "/packages/provider-core/src/server/runtimeInstructions.ts",
  "/packages/provider-core/src/server/textGenerationPrompts.ts",
  "/apps/server/src/provider/CodexDeveloperInstructions.ts",
  "/apps/server/src/orchestration-v2/RestartBackgroundNote.ts",
  "/apps/server/src/orchestration-v2/pullRequestWatch.ts",
  "/apps/server/src/triage/triagePrompt.ts",
  "/apps/desktop/src/app/DesktopUserData.ts",
  "/apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
  "/apps/web/src/components/clerk/MobileClientsUserProfilePage.tsx",
  "/apps/web/src/legalLinks.ts",
];

/**
 * The upstream name as a whole string in built output: the minified code just before it, and how
 * many times that may happen.
 */
export const KEPT_VALUES: ReadonlyArray<readonly [before: RegExp, times: number]> = [
  [/\bagent_name_hint:$/, 1],
  [/\bclient_name:$/, 1],
  [/\btitle:$/, 2],
  [/,[\w$]+=$/, 1],
];
