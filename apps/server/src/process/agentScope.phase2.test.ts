import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type AgentSandboxOptions,
  agentScopeCommand,
  type AgentScopeWrapInput,
  type AgentSystemdScope,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { make } from "./agentScope.ts";

const SANDBOX_ISOLATED: AgentSandboxOptions = {
  writableDirs: ["/work/wt"],
  networkAccess: false,
};

const SANDBOX_WITH_NETWORK: AgentSandboxOptions = {
  writableDirs: ["/work/wt"],
  networkAccess: true,
};

const findSequenceIndex = (
  args: ReadonlyArray<string>,
  sequence: ReadonlyArray<string>,
): number => {
  for (let index = 0; index <= args.length - sequence.length; index++) {
    if (sequence.every((token, offset) => args[index + offset] === token)) {
      return index;
    }
  }
  return -1;
};

const assertBwrapInsideSystemdScope = (input: {
  readonly args: ReadonlyArray<string>;
  readonly sandbox: AgentSandboxOptions;
  readonly expectedCommand: string;
  readonly expectedArgs: ReadonlyArray<string>;
}) => {
  const { args, sandbox, expectedCommand, expectedArgs } = input;
  const systemdIndex = args.findIndex(
    (arg) => arg === "systemd-run" || arg.endsWith("/systemd-run"),
  );
  expect(systemdIndex).toBeGreaterThanOrEqual(0);

  const systemdSeparator = args.indexOf("--", systemdIndex);
  expect(systemdSeparator).toBeGreaterThan(systemdIndex);

  const systemdFlags = args.slice(systemdIndex, systemdSeparator);
  expect(systemdFlags).toContain("--scope");
  expect(systemdFlags.some((arg) => arg.startsWith("--slice="))).toBe(true);
  expect(systemdFlags.some((arg) => arg.startsWith("--unit="))).toBe(true);

  const insideScope = args.slice(systemdSeparator + 1);
  const bwrapBinary = insideScope[0] ?? "";
  expect(bwrapBinary === "bwrap" || bwrapBinary.endsWith("/bwrap")).toBe(true);

  const bwrapSeparator = insideScope.indexOf("--");
  expect(bwrapSeparator).toBeGreaterThan(0);

  const bwrapFlags = insideScope.slice(1, bwrapSeparator);
  const roBindIndex = findSequenceIndex(bwrapFlags, ["--ro-bind", "/", "/"]);
  expect(roBindIndex).toBeGreaterThanOrEqual(0);
  expect(findSequenceIndex(bwrapFlags, ["--dev", "/dev"])).toBeGreaterThan(roBindIndex);
  expect(findSequenceIndex(bwrapFlags, ["--proc", "/proc"])).toBeGreaterThan(roBindIndex);
  expect(findSequenceIndex(bwrapFlags, ["--tmpfs", "/tmp"])).toBeGreaterThan(roBindIndex);
  for (const dir of sandbox.writableDirs) {
    expect(findSequenceIndex(bwrapFlags, ["--bind", dir, dir])).toBeGreaterThan(roBindIndex);
  }
  expect(bwrapFlags).toContain("--die-with-parent");

  if (sandbox.networkAccess === false) {
    expect(bwrapFlags).toContain("--unshare-net");
  } else if (sandbox.networkAccess === true) {
    expect(bwrapFlags).not.toContain("--unshare-net");
  }

  // A launch may start through the script that keeps its scope loaded.
  expect(insideScope.slice(-1 - expectedArgs.length)).toEqual([expectedCommand, ...expectedArgs]);
};

const withHostScope = <A, E>(
  platform: NodeJS.Platform,
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly binDir: string;
    readonly path: Path.Path;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agent-scope-p2-" });
    for (const binary of ["systemd-run", "systemctl", "bwrap", "agent"]) {
      const binaryPath = path.join(binDir, binary);
      yield* fileSystem.writeFileString(binaryPath, "");
      yield* fileSystem.chmod(binaryPath, 0o755);
    }

    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ args }) =>
        Effect.succeed({
          stdout:
            args[1] === "show" ? "LoadState=not-found\nActiveState=inactive\nResult=success\n" : "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    });

    const scope = yield* make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.TotalMemoryBytes, () => 16 * 1024 ** 3),
      Effect.provideService(HostProcess.Environment, {
        PATH: binDir,
        XDG_RUNTIME_DIR: "/run/user/1000",
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        readFileString: (filePath, encoding) =>
          filePath === "/proc/meminfo"
            ? Effect.succeed("MemTotal:       16384 kB\nSwapTotal:      2097152 kB\n")
            : fileSystem.readFileString(filePath, encoding),
      }),
    );

    return yield* body({ scope, binDir, path });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-p2-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

describe("Linux bwrap sandbox composition in AgentScope (Phase 2 RED iron-cage)", () => {
  const systemdScope: AgentSystemdScope = {
    systemdRun: "/usr/bin/systemd-run",
    slice: "app-t3code-agents.slice",
    unit: "t3code-automation-12345678.scope",
    runtimeDir: "/run/user/1000",
    options: ["--property=TimeoutStopSec=10s", "--property=Delegate=yes"],
  };

  it("composes bwrap inside systemd-run --scope in agentScopeCommand", () => {
    const sandboxed = agentScopeCommand({
      command: "/usr/local/bin/agent",
      args: ["--mode", "supervised"],
      scope: systemdScope,
      sandbox: SANDBOX_ISOLATED,
    });

    assertBwrapInsideSystemdScope({
      args: sandboxed.args,
      sandbox: SANDBOX_ISOLATED,
      expectedCommand: "/usr/local/bin/agent",
      expectedArgs: ["--mode", "supervised"],
    });
  });

  it("leaves agentScopeCommand unchanged when sandbox is omitted", () => {
    const plain = agentScopeCommand({
      command: "/usr/local/bin/agent",
      args: ["--mode", "supervised"],
      scope: systemdScope,
    });
    const separator = plain.args.indexOf("--");
    expect(separator).toBeGreaterThan(0);
    expect(plain.args.slice(separator + 1)).toEqual([
      "/usr/local/bin/agent",
      "--mode",
      "supervised",
    ]);
    expect(plain.args.some((arg) => arg.includes("bwrap"))).toBe(false);
    expect(plain.args).not.toContain("--ro-bind");
    expect(plain.args).not.toContain("--unshare-net");
  });

  it.effect(
    "wraps Linux AgentScope commands with bwrap inside systemd-run --scope while preserving cgroup unit accounting",
    () =>
      withHostScope("linux", ({ scope, binDir, path }) =>
        Effect.gen(function* () {
          const wrapInput: AgentScopeWrapInput = {
            command: "agent",
            args: ["--task", "run"],
            name: "automation",
            threadId: "thread-bwrap-1",
            sandbox: SANDBOX_ISOLATED,
          };
          const launch = yield* scope.wrap(wrapInput);
          const expectedAgent = path.join(binDir, "agent");

          expect(launch.unit).toMatch(/^t3code-automation-[0-9a-f]{8}\.scope$/);
          expect(launch.args).toContain(`--unit=${launch.unit}`);
          assertBwrapInsideSystemdScope({
            args: launch.args,
            sandbox: SANDBOX_ISOLATED,
            expectedCommand: expectedAgent,
            expectedArgs: ["--task", "run"],
          });

          const networked = yield* scope.wrap({
            ...wrapInput,
            sandbox: SANDBOX_WITH_NETWORK,
          });
          assertBwrapInsideSystemdScope({
            args: networked.args,
            sandbox: SANDBOX_WITH_NETWORK,
            expectedCommand: expectedAgent,
            expectedArgs: ["--task", "run"],
          });
        }),
      ),
  );

  it.effect("leaves Linux AgentScope commands unchanged when sandbox is omitted", () =>
    withHostScope("linux", ({ scope, binDir, path }) =>
      Effect.gen(function* () {
        const expectedAgent = path.join(binDir, "agent");
        const unsandboxed = yield* scope.wrap({
          command: "agent",
          args: ["--task", "run"],
          name: "automation",
          threadId: "thread-plain-1",
        });
        const separator = unsandboxed.args.indexOf("--");
        expect(separator).toBeGreaterThan(0);
        expect(unsandboxed.args.slice(-3)).toEqual([expectedAgent, "--task", "run"]);
        expect(unsandboxed.args.some((arg) => arg.includes("bwrap"))).toBe(false);
        expect(unsandboxed.args).not.toContain("--ro-bind");
        expect(unsandboxed.args).not.toContain("--unshare-net");
      }),
    ),
  );

  it.effect.each(["darwin", "win32"] as const)(
    "never emits bwrap on non-Linux platform %s even when sandbox options are supplied",
    (platform) =>
      withHostScope(platform, ({ scope }) =>
        Effect.gen(function* () {
          const launch = yield* scope.wrap({
            command: "agent",
            args: ["--task", "run"],
            name: "automation",
            threadId: `thread-${platform}`,
            sandbox: SANDBOX_ISOLATED,
          });

          expect(launch.command).toBe("agent");
          expect(launch.args).toEqual(["--task", "run"]);
          expect(launch.args.some((arg) => arg.includes("bwrap"))).toBe(false);
          expect(launch.args).not.toContain("--ro-bind");
          expect(launch.args).not.toContain("--unshare-net");
        }),
      ),
  );
});
