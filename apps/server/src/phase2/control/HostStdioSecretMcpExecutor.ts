import {
  AuthorityDeniedError,
  McpServerName,
  type McpServerVariable,
  type McpStdioTransport,
  type ProjectId,
  type SecretRef,
  type ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { REFERENCE as ENV_TEMPLATE_REFERENCE } from "../../mcp/mcpEnvironmentReferences.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { areSecretRefsValid, findOwnerOnlyAction, hasPathTraversalSegment } from "./authority.ts";
import * as ControlService from "./service.ts";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const MCP_PROTOCOL_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_EXECUTION_TIMEOUT = Duration.seconds(30);
const DEFAULT_MAX_STDOUT_BYTES = 1_048_576;
const MAX_STDOUT_MESSAGES = 256;
const CHILD_FORCE_KILL_AFTER = Duration.seconds(1);

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9._:/-]{1,128}$/;
const SECRET_REF_EXACT_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
const SECRET_REF_PREFIX = "secret-ref:";
const CONTROL_CHAR_PATTERN = /[\u0000\r\n]/;
const WINDOWS_EXEC_EXTENSION_PATTERN = /\.(?:exe|cmd|bat|com)$/;

const BLOCKED_COMMAND_BASENAMES: ReadonlySet<string> = new Set([
  "asdf",
  "ash",
  "awk",
  "bash",
  "bunx",
  "busybox",
  "chroot",
  "cmd",
  "command",
  "corepack",
  "cscript",
  "csh",
  "dash",
  "direnv",
  "doas",
  "docker",
  "env",
  "eval",
  "exec",
  "expect",
  "find",
  "fish",
  "gawk",
  "gdb",
  "ionice",
  "ksh",
  "kubectl",
  "lldb",
  "ltrace",
  "make",
  "mawk",
  "mise",
  "mksh",
  "mshta",
  "nawk",
  "nice",
  "nix",
  "nix-run",
  "nix-shell",
  "nohup",
  "npm",
  "npx",
  "open",
  "osascript",
  "pdksh",
  "pipx",
  "pkexec",
  "pnpm",
  "pnpx",
  "podman",
  "powershell",
  "pwsh",
  "rbash",
  "regsvr32",
  "rsh",
  "rundll32",
  "runuser",
  "script",
  "sed",
  "setsid",
  "sh",
  "ssh",
  "stdbuf",
  "strace",
  "su",
  "sudo",
  "taskset",
  "tcsh",
  "time",
  "timeout",
  "toybox",
  "uvx",
  "volta",
  "watch",
  "wscript",
  "wsl",
  "xargs",
  "xdg-open",
  "yarn",
  "zsh",
]);

const BLOCKED_COMMAND_VERSION_PATTERN =
  /^(?:r?bash|dash|ash|zsh|fish|t?csh|m?ksh|pdksh|busybox|toybox|pwsh|powershell|g?m?n?awk|sed|expect|stdbuf|timeout|env)(?:[-._]?\d+(?:\.\d+)*)?$/;

const INTERPRETER_BASENAME_PATTERN =
  /^(?:node(?:js|\.js)?|bun|deno|pythonw?|pypy|j?ruby|perl|php(?:-cgi)?|lua(?:jit)?|tsx|ts-node|tclsh|wish|rscript|julia|elixir|erl|groovy|guile|sbcl|clisp)(?:[-._]?\d+(?:\.\d+)*[a-z]?)?$/;

const BASELINE_HOST_ENV_ALLOWLIST: ReadonlyArray<string> = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "SYSTEMROOT",
];

const PRIVATE_DIRECTORY_KEYS = ["HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP"];
const RESERVED_ENV_NAMES: ReadonlySet<string> = new Set([
  ...BASELINE_HOST_ENV_ALLOWLIST,
  ...PRIVATE_DIRECTORY_KEYS,
]);

const DANGEROUS_ENV_NAMES: ReadonlySet<string> = new Set([
  "APPDATA",
  "BASH_ENV",
  "BASHOPTS",
  "BROWSER",
  "BUNDLE_GEMFILE",
  "CDPATH",
  "CLASSPATH",
  "COMSPEC",
  "CONDA_PREFIX",
  "CURL_CA_BUNDLE",
  "EDITOR",
  "ENV",
  "FPATH",
  "GCONV_PATH",
  "GEM_HOME",
  "GEM_PATH",
  "GETCONF_DIR",
  "GLOBIGNORE",
  "GOCACHE",
  "GOFLAGS",
  "GOPATH",
  "GOROOT",
  "HOSTALIASES",
  "IFS",
  "LOCALAPPDATA",
  "LOCALDOMAIN",
  "LOCPATH",
  "NLSPATH",
  "PAGER",
  "PATHEXT",
  "PROMPT_COMMAND",
  "PROXY",
  "PS4",
  "REQUESTS_CA_BUNDLE",
  "RES_OPTIONS",
  "RUSTFLAGS",
  "SHELL",
  "SHELLOPTS",
  "SSH_ASKPASS",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "VIRTUAL_ENV",
  "VISUAL",
  "WINDIR",
  "ZDOTDIR",
]);

const DANGEROUS_ENV_PREFIXES: ReadonlyArray<string> = [
  "BASH_",
  "BUN_",
  "CARGO_BUILD_",
  "CORECLR_",
  "COREPACK_",
  "DENO_",
  "DOTNET_",
  "DYLD_",
  "ELECTRON_",
  "GIT_",
  "GLIBC_",
  "GLOBAL_AGENT_",
  "JAVA_",
  "_JAVA_",
  "JDK_",
  "LD_",
  "MALLOC_",
  "NODE_",
  "NPM_CONFIG_",
  "OPENSSL_",
  "PERL",
  "PHP",
  "PNPM_",
  "PYTHON",
  "RUBY",
  "T3_",
  "T3CODE_",
  "TS_NODE_",
  "TSX_",
  "UV_",
  "XDG_",
  "YARN_",
  "ZSH_",
];

const decodeMcpServerName = Schema.decodeUnknownOption(McpServerName);
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasEnvTemplate = (value: string): boolean => {
  ENV_TEMPLATE_REFERENCE.lastIndex = 0;
  return ENV_TEMPLATE_REFERENCE.test(value);
};

const normalizeExecutableBasename = (basename: string): string =>
  basename.toLowerCase().replace(WINDOWS_EXEC_EXTENSION_PATTERN, "");

const isBlockedCommandBasename = (basename: string): boolean => {
  const normalized = normalizeExecutableBasename(basename);
  return (
    BLOCKED_COMMAND_BASENAMES.has(normalized) || BLOCKED_COMMAND_VERSION_PATTERN.test(normalized)
  );
};

const isInterpreterBasename = (basename: string): boolean =>
  INTERPRETER_BASENAME_PATTERN.test(normalizeExecutableBasename(basename));

const isDangerousEnvName = (name: string): boolean => {
  const upper = name.toUpperCase();
  if (RESERVED_ENV_NAMES.has(upper) || DANGEROUS_ENV_NAMES.has(upper)) return true;
  if (upper.endsWith("_PROXY")) return true;
  return DANGEROUS_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
};

const isValidInitializeResult = (result: Record<string, unknown>): boolean => {
  const protocolVersion = result["protocolVersion"];
  const capabilities = result["capabilities"];
  const serverInfo = result["serverInfo"];
  return (
    typeof protocolVersion === "string" &&
    MCP_PROTOCOL_VERSION_PATTERN.test(protocolVersion) &&
    isPlainRecord(capabilities) &&
    isPlainRecord(serverInfo) &&
    typeof serverInfo["name"] === "string" &&
    serverInfo["name"].trim().length > 0 &&
    typeof serverInfo["version"] === "string" &&
    serverInfo["version"].trim().length > 0
  );
};

const isValidToolCallResult = (result: Record<string, unknown>): boolean => {
  if (result["isError"] !== undefined && result["isError"] !== false) {
    return false;
  }
  const content = result["content"];
  const structuredContent = result["structuredContent"];
  if (content === undefined && structuredContent === undefined) {
    return false;
  }
  if (
    content !== undefined &&
    (!Array.isArray(content) ||
      !content.every(
        (entry) =>
          isPlainRecord(entry) &&
          typeof entry["type"] === "string" &&
          entry["type"].trim().length > 0,
      ))
  ) {
    return false;
  }
  if (structuredContent !== undefined && !isPlainRecord(structuredContent)) {
    return false;
  }
  return true;
};

const canonicalizeJsonValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (isPlainRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).toSorted()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
};

const deny = (threadId: ThreadId, reason: string) =>
  new AuthorityDeniedError({
    action: "secrets_access",
    reason,
    threadId,
  });

interface ValidatedStdioTarget {
  readonly serverName: McpServerName;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly staticEnv: ReadonlyArray<readonly [string, string]>;
  readonly pinnedSecretBindings: ReadonlyArray<readonly [string, SecretRef]>;
  readonly unboundSecretSlotName: string | undefined;
}

const resolveRegularRealFile = Effect.fn("HostStdioSecretMcpExecutor.resolveRegularRealFile")(
  function* (
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    candidatePath: string,
    threadId: ThreadId,
    reason: string,
  ): Effect.fn.Return<string, AuthorityDeniedError> {
    const resolved = yield* fileSystem
      .realPath(candidatePath)
      .pipe(Effect.mapError(() => deny(threadId, reason)));
    if (
      resolved.length === 0 ||
      CONTROL_CHAR_PATTERN.test(resolved) ||
      !path.isAbsolute(resolved)
    ) {
      return yield* deny(threadId, reason);
    }
    const stat = yield* fileSystem
      .stat(resolved)
      .pipe(Effect.mapError(() => deny(threadId, reason)));
    if (stat.type !== "File") {
      return yield* deny(threadId, reason);
    }
    return resolved;
  },
);

const validateCommandAndArgs = Effect.fn("HostStdioSecretMcpExecutor.validateCommandAndArgs")(
  function* (
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    transport: McpStdioTransport,
    threadId: ThreadId,
  ): Effect.fn.Return<
    { readonly command: string; readonly args: ReadonlyArray<string> },
    AuthorityDeniedError
  > {
    const command = transport.command.trim();
    if (
      command.length === 0 ||
      CONTROL_CHAR_PATTERN.test(command) ||
      hasPathTraversalSegment(command) ||
      hasEnvTemplate(command)
    ) {
      return yield* deny(threadId, "Configured stdio MCP command failed strict validation.");
    }
    if (!path.isAbsolute(command)) {
      return yield* deny(
        threadId,
        "Configured stdio MCP command must be an absolute executable path.",
      );
    }

    const configuredBasename = path.basename(command);
    if (isBlockedCommandBasename(configuredBasename)) {
      return yield* deny(
        threadId,
        "Configured stdio MCP command cannot invoke a shell or wrapper binary.",
      );
    }

    const resolvedCommand = yield* resolveRegularRealFile(
      fileSystem,
      path,
      command,
      threadId,
      "Configured stdio MCP executable could not be resolved to a regular file.",
    );
    const resolvedBasename = path.basename(resolvedCommand);
    if (isBlockedCommandBasename(resolvedBasename)) {
      return yield* deny(
        threadId,
        "Configured stdio MCP command cannot resolve to a shell or wrapper binary.",
      );
    }

    for (const arg of transport.args) {
      if (CONTROL_CHAR_PATTERN.test(arg) || hasEnvTemplate(arg)) {
        return yield* deny(threadId, "Configured stdio MCP arguments failed strict validation.");
      }
    }

    const isInterpreter =
      isInterpreterBasename(configuredBasename) || isInterpreterBasename(resolvedBasename);
    if (!isInterpreter) {
      return { command: resolvedCommand, args: [...transport.args] };
    }

    // Interpreters are only permitted when invoking a direct absolute script file with no leading flags.
    const scriptArg = transport.args[0];
    if (
      scriptArg === undefined ||
      scriptArg.length === 0 ||
      scriptArg.startsWith("-") ||
      hasPathTraversalSegment(scriptArg) ||
      !path.isAbsolute(scriptArg)
    ) {
      return yield* deny(
        threadId,
        "Configured stdio MCP interpreter must run a direct absolute script file without interpreter flags.",
      );
    }

    const resolvedScript = yield* resolveRegularRealFile(
      fileSystem,
      path,
      scriptArg,
      threadId,
      "Configured stdio MCP interpreter script must resolve to an existing regular file.",
    );
    if (resolvedScript.startsWith("/proc/") || resolvedScript.startsWith("/dev/")) {
      return yield* deny(
        threadId,
        "Configured stdio MCP interpreter script cannot point to a virtual device or procfs file.",
      );
    }

    return {
      command: resolvedCommand,
      args: [resolvedScript, ...transport.args.slice(1)],
    };
  },
);

const validateEnvBindings = (
  envVariables: ReadonlyArray<McpServerVariable>,
  uniqueSecretRefs: ReadonlyArray<SecretRef>,
  threadId: ThreadId,
): Effect.Effect<
  {
    readonly staticEnv: ReadonlyArray<readonly [string, string]>;
    readonly pinnedSecretBindings: ReadonlyArray<readonly [string, SecretRef]>;
    readonly unboundSecretSlotName: string | undefined;
  },
  AuthorityDeniedError
> => {
  const seenNames = new Set<string>();
  const staticEnv: Array<readonly [string, string]> = [];
  const pinnedSecretBindings: Array<readonly [string, SecretRef]> = [];
  const unboundSlots: Array<string> = [];
  const requestedSet = new Set<SecretRef>(uniqueSecretRefs);
  const boundRefs = new Set<SecretRef>();

  for (const variable of envVariables) {
    const normalizedName = variable.name.toUpperCase();
    if (
      !ENV_NAME_PATTERN.test(variable.name) ||
      isDangerousEnvName(variable.name) ||
      seenNames.has(normalizedName)
    ) {
      return Effect.fail(
        deny(threadId, "Configured stdio MCP environment declaration failed strict validation."),
      );
    }
    seenNames.add(normalizedName);

    if (CONTROL_CHAR_PATTERN.test(variable.value) || hasEnvTemplate(variable.value)) {
      return Effect.fail(
        deny(threadId, "Configured stdio MCP environment value failed strict validation."),
      );
    }

    if (!variable.sensitive) {
      if (variable.value.startsWith(SECRET_REF_PREFIX)) {
        return Effect.fail(
          deny(threadId, "Secret reference bindings must be declared sensitive in server config."),
        );
      }
      staticEnv.push([variable.name, variable.value]);
      continue;
    }

    if (variable.valueRedacted === true && variable.value.length === 0) {
      return Effect.fail(
        deny(threadId, "Configured stdio MCP stored secret could not be materialized."),
      );
    }

    if (SECRET_REF_EXACT_PATTERN.test(variable.value)) {
      const pinnedRef = variable.value as SecretRef;
      if (!requestedSet.has(pinnedRef)) {
        return Effect.fail(
          deny(threadId, "Configured stdio MCP server requires a pinned secretRef not supplied."),
        );
      }
      pinnedSecretBindings.push([variable.name, pinnedRef]);
      boundRefs.add(pinnedRef);
      continue;
    }

    if (variable.value.startsWith(SECRET_REF_PREFIX)) {
      return Effect.fail(deny(threadId, "Configured stdio MCP secretRef binding is malformed."));
    }

    if (variable.value.length === 0) {
      unboundSlots.push(variable.name);
      continue;
    }

    staticEnv.push([variable.name, variable.value]);
  }

  const remainingRefs = uniqueSecretRefs.filter((ref) => !boundRefs.has(ref));
  if (remainingRefs.length === 0 && unboundSlots.length === 0) {
    return Effect.succeed({
      staticEnv,
      pinnedSecretBindings,
      unboundSecretSlotName: undefined,
    });
  }
  if (remainingRefs.length === 1 && unboundSlots.length === 1) {
    return Effect.succeed({
      staticEnv,
      pinnedSecretBindings,
      unboundSecretSlotName: unboundSlots[0],
    });
  }
  return Effect.fail(
    deny(
      threadId,
      "Cannot strictly bind supplied secretRefs to declared sensitive stdio MCP environment slots.",
    ),
  );
};

interface HostStdioSecretMcpExecutorOptions {
  readonly timeout?: Duration.Input | undefined;
  readonly maxStdoutBytes?: number | undefined;
}

const makeWithOptions = Effect.fn("HostStdioSecretMcpExecutor.make")(function* (
  options?: HostStdioSecretMcpExecutorOptions,
) {
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const spawnerOption = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const timeout =
    options?.timeout === undefined
      ? DEFAULT_EXECUTION_TIMEOUT
      : Duration.fromInputUnsafe(options.timeout);
  const maxStdoutBytes = options?.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;

  const resolveValidatedTarget = Effect.fn("HostStdioSecretMcpExecutor.resolveValidatedTarget")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly projectId?: ProjectId | undefined;
      readonly toolOverrides?: ThreadToolOverrides | undefined;
      readonly serverName: string;
      readonly toolName: string;
      readonly secretRefs: ReadonlyArray<SecretRef>;
    }): Effect.fn.Return<ValidatedStdioTarget, AuthorityDeniedError> {
      if (!areSecretRefsValid(input.secretRefs)) {
        return yield* deny(
          input.threadId,
          "Invalid or empty secretRefs; refusing host stdio secret MCP execution.",
        );
      }
      if (
        !TOOL_NAME_PATTERN.test(input.toolName) ||
        CONTROL_CHAR_PATTERN.test(input.toolName) ||
        findOwnerOnlyAction([input.toolName, input.serverName]) !== undefined
      ) {
        return yield* deny(
          input.threadId,
          "Target MCP server or tool name failed strict host execution validation.",
        );
      }

      const decodedServerName = decodeMcpServerName(input.serverName);
      if (Option.isNone(decodedServerName)) {
        return yield* deny(
          input.threadId,
          "Target MCP server name is not a valid configured server identifier.",
        );
      }

      const settingsService = Option.orElse(
        yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
        () => serverSettingsOption,
      );
      const spawner = Option.orElse(
        yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
        () => spawnerOption,
      );
      const path = Option.orElse(yield* Effect.serviceOption(Path.Path), () => pathOption);
      const fileSystem = Option.orElse(
        yield* Effect.serviceOption(FileSystem.FileSystem),
        () => fileSystemOption,
      );
      if (
        Option.isNone(settingsService) ||
        Option.isNone(spawner) ||
        Option.isNone(path) ||
        Option.isNone(fileSystem)
      ) {
        return yield* deny(
          input.threadId,
          "No host stdio secret MCP configuration or process spawner is available; refusing execution.",
        );
      }

      const settings = yield* settingsService.value.getSettings.pipe(
        Effect.mapError(() =>
          deny(
            input.threadId,
            "Unable to load trusted server MCP settings; refusing host stdio execution.",
          ),
        ),
      );

      const effectiveSettings = resolveProjectSettings(settings, input.projectId ?? null).settings;
      const serverConfig = effectiveSettings.mcpServers[decodedServerName.value];
      if (serverConfig === undefined || !serverConfig.enabled) {
        return yield* deny(
          input.threadId,
          "Target MCP server is not configured and enabled in trusted host settings.",
        );
      }
      if (input.toolOverrides?.mcpServers?.[decodedServerName.value] === false) {
        return yield* deny(input.threadId, "Target MCP server is disabled for this thread.");
      }
      if (serverConfig.transport.type !== "stdio") {
        return yield* deny(
          input.threadId,
          "Only configured local stdio MCP servers are supported for secret execution.",
        );
      }

      const { command, args } = yield* validateCommandAndArgs(
        fileSystem.value,
        path.value,
        serverConfig.transport,
        input.threadId,
      );
      const uniqueSecretRefs = Array.from(new Set(input.secretRefs));
      const { staticEnv, pinnedSecretBindings, unboundSecretSlotName } = yield* validateEnvBindings(
        serverConfig.transport.env,
        uniqueSecretRefs,
        input.threadId,
      );

      return {
        serverName: decodedServerName.value,
        command,
        args,
        staticEnv,
        pinnedSecretBindings,
        unboundSecretSlotName,
      };
    },
  );

  const validateTarget: NonNullable<ControlService.SecretMcpExecutor["Service"]["validateTarget"]> =
    Effect.fn("HostStdioSecretMcpExecutor.validateTarget")(function* (input) {
      yield* resolveValidatedTarget(input);
    });

  const execute: ControlService.SecretMcpExecutor["Service"]["execute"] = Effect.fn(
    "HostStdioSecretMcpExecutor.execute",
  )(function* (input) {
    const target = yield* resolveValidatedTarget(input);
    const uniqueSecretRefs = Array.from(new Set(input.secretRefs));
    for (const ref of uniqueSecretRefs) {
      const value = input.resolvedSecrets.get(ref);
      if (typeof value !== "string" || value.length === 0) {
        return yield* deny(
          input.threadId,
          "Resolved secret value is missing; refusing host stdio secret MCP execution.",
        );
      }
    }

    const spawner = Option.orElse(
      yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
      () => spawnerOption,
    );
    const fileSystem = Option.orElse(
      yield* Effect.serviceOption(FileSystem.FileSystem),
      () => fileSystemOption,
    );
    if (Option.isNone(spawner) || Option.isNone(fileSystem)) {
      return yield* deny(
        input.threadId,
        "No host process spawner or filesystem is available; refusing host stdio secret MCP execution.",
      );
    }

    const hostEnv = yield* HostProcess.Environment;
    const spawnEnv: Record<string, string> = {};
    for (const key of BASELINE_HOST_ENV_ALLOWLIST) {
      const value = hostEnv[key];
      if (typeof value === "string" && value.length > 0) {
        spawnEnv[key] = value;
      }
    }
    for (const [name, value] of target.staticEnv) {
      spawnEnv[name] = value;
    }
    const boundRefs = new Set<SecretRef>();
    for (const [name, ref] of target.pinnedSecretBindings) {
      spawnEnv[name] = input.resolvedSecrets.get(ref)!;
      boundRefs.add(ref);
    }
    if (target.unboundSecretSlotName !== undefined) {
      const remaining = uniqueSecretRefs.filter((ref) => !boundRefs.has(ref));
      if (remaining.length !== 1) {
        return yield* deny(
          input.threadId,
          "Cannot unambiguously bind secretRef to declared sensitive environment slot.",
        );
      }
      spawnEnv[target.unboundSecretSlotName] = input.resolvedSecrets.get(remaining[0]!)!;
    }

    const writeLine = (
      child: ChildProcessSpawner.ChildProcessHandle,
      payload: unknown,
    ): Effect.Effect<void, AuthorityDeniedError> =>
      Stream.run(
        Stream.encodeText(Stream.make(`${encodeUnknownJson(payload)}\n`)),
        child.stdin,
      ).pipe(
        Effect.mapError(() =>
          deny(input.threadId, "Failed to write MCP JSON-RPC request to stdio host."),
        ),
      );

    const runSession = Effect.scoped(
      Effect.gen(function* () {
        const neutralCwd = yield* fileSystem.value
          .makeTempDirectoryScoped({ prefix: "t3-host-secret-mcp-cwd-" })
          .pipe(
            Effect.mapError(() =>
              deny(
                input.threadId,
                "Failed to prepare isolated working directory for stdio MCP host process.",
              ),
            ),
          );

        for (const key of PRIVATE_DIRECTORY_KEYS) {
          spawnEnv[key] = neutralCwd;
        }
        const child = yield* spawner.value
          .spawn(
            ChildProcess.make(target.command, target.args, {
              cwd: neutralCwd,
              env: spawnEnv,
              extendEnv: false,
              shell: false,
              stdin: { stream: "pipe", endOnDone: false },
              stdout: "pipe",
              stderr: "pipe",
              killSignal: "SIGTERM",
              forceKillAfter: CHILD_FORCE_KILL_AFTER,
            }),
          )
          .pipe(
            Effect.mapError(() =>
              deny(input.threadId, "Failed to start configured stdio MCP host process."),
            ),
            Effect.catchDefect(() =>
              Effect.fail(
                deny(input.threadId, "Failed to start configured stdio MCP host process."),
              ),
            ),
          );

        // Always drain stderr without recording or logging raw output so secrets cannot leak.
        yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);

        const initDeferred = yield* Deferred.make<Record<string, unknown>, AuthorityDeniedError>();
        const callDeferred = yield* Deferred.make<Record<string, unknown>, AuthorityDeniedError>();
        const failAllPending = (reason: string) => {
          const error = deny(input.threadId, reason);
          return Effect.all(
            [Deferred.fail(initDeferred, error), Deferred.fail(callDeferred, error)],
            { discard: true },
          );
        };

        const decoder = new TextDecoder("utf-8");
        let stdoutBytes = 0;
        let lineBuffer = "";
        let messageCount = 0;
        let phase: "starting" | "awaiting_init" | "initialized" | "awaiting_call" | "completed" =
          "starting";

        // Per-line parser runs inside execute's span; untraced to avoid a span per JSON-RPC frame.
        const processLine = Effect.fnUntraced(function* (rawLine: string) {
          const trimmed = rawLine.trim();
          if (trimmed.length === 0) return;
          messageCount += 1;
          if (messageCount > MAX_STDOUT_MESSAGES) {
            yield* failAllPending("Host stdio secret MCP response exceeded message limit.");
            return yield* Effect.fail("abort" as const);
          }
          const parsed = decodeUnknownJson(trimmed);
          if (Option.isNone(parsed) || !isPlainRecord(parsed.value)) {
            yield* failAllPending("Host stdio secret MCP emitted malformed JSON-RPC output.");
            return yield* Effect.fail("abort" as const);
          }
          const envelope = parsed.value;
          if (envelope["jsonrpc"] !== "2.0") {
            yield* failAllPending("Host stdio secret MCP emitted non-JSON-RPC-2.0 message.");
            return yield* Effect.fail("abort" as const);
          }

          if (envelope["method"] !== undefined) {
            if (
              typeof envelope["method"] !== "string" ||
              envelope["method"].trim().length === 0 ||
              envelope["id"] !== undefined
            ) {
              yield* failAllPending(
                "Host stdio secret MCP emitted unsupported JSON-RPC request or malformed notification.",
              );
              return yield* Effect.fail("abort" as const);
            }
            return;
          }

          const hasResult = envelope["result"] !== undefined;
          const hasError = envelope["error"] !== undefined;
          if (hasResult === hasError) {
            yield* failAllPending("Host stdio secret MCP emitted malformed JSON-RPC response.");
            return yield* Effect.fail("abort" as const);
          }

          if (envelope["id"] === 1) {
            if (phase !== "awaiting_init") {
              yield* failAllPending(
                "Host stdio secret MCP emitted unexpected or duplicate initialize response.",
              );
              return yield* Effect.fail("abort" as const);
            }
            if (
              hasError ||
              !isPlainRecord(envelope["result"]) ||
              !isValidInitializeResult(envelope["result"])
            ) {
              yield* failAllPending("Host stdio secret MCP initialization failed.");
              return yield* Effect.fail("abort" as const);
            }
            phase = "initialized";
            yield* Deferred.succeed(initDeferred, envelope["result"]);
            return;
          }

          if (envelope["id"] === 2) {
            if (phase !== "awaiting_call") {
              yield* failAllPending(
                "Host stdio secret MCP emitted tools/call response before call was sent.",
              );
              return yield* Effect.fail("abort" as const);
            }
            if (hasError || !isPlainRecord(envelope["result"])) {
              yield* failAllPending("Host stdio secret MCP tools/call returned an error.");
              return yield* Effect.fail("abort" as const);
            }
            if (envelope["result"]["isError"] === true) {
              yield* failAllPending("Host stdio secret MCP tools/call reported isError.");
              return yield* Effect.fail("abort" as const);
            }
            if (!isValidToolCallResult(envelope["result"])) {
              yield* failAllPending(
                "Host stdio secret MCP tools/call returned an invalid result payload.",
              );
              return yield* Effect.fail("abort" as const);
            }
            phase = "completed";
            yield* Deferred.succeed(callDeferred, envelope["result"]);
            return;
          }

          yield* failAllPending("Host stdio secret MCP emitted unexpected JSON-RPC response id.");
          return yield* Effect.fail("abort" as const);
        });

        const readerFiber = yield* child.stdout.pipe(
          Stream.runForEach((chunk) =>
            Effect.gen(function* () {
              stdoutBytes += chunk.byteLength;
              if (stdoutBytes > maxStdoutBytes) {
                yield* failAllPending("Host stdio secret MCP response exceeded byte limit.");
                return yield* Effect.fail("abort" as const);
              }
              lineBuffer += decoder.decode(chunk, { stream: true });
              let newlineIndex = lineBuffer.indexOf("\n");
              while (newlineIndex !== -1) {
                const line = lineBuffer.slice(0, newlineIndex);
                lineBuffer = lineBuffer.slice(newlineIndex + 1);
                yield* processLine(line);
                newlineIndex = lineBuffer.indexOf("\n");
              }
            }),
          ),
          Effect.andThen(
            Effect.gen(function* () {
              lineBuffer += decoder.decode();
              if (lineBuffer.trim().length > 0) {
                yield* processLine(lineBuffer);
              }
              yield* failAllPending(
                "Host stdio secret MCP process exited before completing tools/call.",
              );
            }),
          ),
          Effect.catch((error) =>
            error === "abort"
              ? Effect.void
              : failAllPending("Host stdio secret MCP stdout stream failed unexpectedly."),
          ),
          Effect.forkScoped,
        );

        phase = "awaiting_init";
        yield* writeLine(child, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "t3code-host-secret-mcp", version: "1.0.0" },
          },
        });
        yield* Deferred.await(initDeferred);

        yield* writeLine(child, {
          jsonrpc: "2.0",
          method: "notifications/initialized",
        });
        phase = "awaiting_call";
        yield* writeLine(child, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: input.toolName,
            arguments: {},
          },
        });

        const toolResult = yield* Deferred.await(callDeferred);
        yield* Fiber.interrupt(readerFiber).pipe(Effect.ignore);

        const canonicalOutput = encodeUnknownJson(canonicalizeJsonValue(toolResult));
        return {
          output: canonicalOutput,
          provenance: `host-stdio-mcp:${target.serverName}:${input.toolName}:refs=${uniqueSecretRefs.length}`,
        };
      }),
    );

    const timed = yield* runSession.pipe(Effect.timeoutOption(timeout));
    if (Option.isNone(timed)) {
      return yield* deny(
        input.threadId,
        "Host stdio secret MCP execution timed out and was terminated.",
      );
    }
    return timed.value;
  });

  return ControlService.SecretMcpExecutor.of({
    validateTarget,
    execute,
  });
});

export const makeLayer = (options?: HostStdioSecretMcpExecutorOptions) =>
  Layer.effect(ControlService.SecretMcpExecutor, makeWithOptions(options));

export const layer = makeLayer();
