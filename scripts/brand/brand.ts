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
    // It asks for a star on the official repository.
    file: "/packages/client-runtime/src/githubStarPrompt.ts",
    from: "sent > PROMPTS_BEFORE_ASKING",
    to: "sent > Infinity",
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
    to: "The official T3 Code policy, for the services TX still uses. TX sends no usage data unless you turn it on.",
  },
  {
    // Our releases have one track, so nothing is a beta.
    file: "/apps/web/src/branding.logic.ts",
    from: 'input.stageLabel.trim().toLowerCase() === "latest"',
    to: '["latest", "beta"].includes(input.stageLabel.trim().toLowerCase())',
  },
];

/** Phrases rewritten besides the full name. A bare "T3" is never touched. */
export const PHRASES: ReadonlyArray<readonly [from: string, to: string]> = [
  ["T3 home", "TX home"],
  ["T3 server", "TX server"],
  ["T3 thread", "TX thread"],
  ["T3's browser", "TX's browser"],
  ["T3’s browser", "TX’s browser"],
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
