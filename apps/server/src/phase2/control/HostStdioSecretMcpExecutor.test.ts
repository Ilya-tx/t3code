import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EffectiveAuthority,
  EnvironmentId,
  LeaseGeneration,
  McpServerName,
  OperationId,
  type OwnerOnlyAction,
  ParentEdgeId,
  ProjectId,
  ProviderInstanceId,
  SecretRef,
  SecretRequestError,
  type ServerSettings as ServerSettingsValue,
  ThreadId,
} from "@t3tools/contracts";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as Phase2ControlHandlers from "../../mcp/toolkits/phase2Control/handlers.ts";
import { Phase2ControlToolkit } from "../../mcp/toolkits/phase2Control/tools.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Phase2Layers from "../Phase2Layers.ts";
import * as HostStdioSecretMcpExecutor from "./HostStdioSecretMcpExecutor.ts";
import * as ControlService from "./service.ts";

const ALL_OWNER_ONLY_ACTIONS: ReadonlyArray<OwnerOnlyAction> = [
  "live_deploy_restart",
  "git_push_pr",
  "external_send",
  "destructive_host_db",
  "secrets_access",
  "disallowed_model_spawn",
];

const encodeAuthority = Schema.encodeSync(Schema.fromJsonString(EffectiveAuthority));

const FAKE_STDIO_MCP_SERVER_SOURCE = `
import * as fs from "node:fs";
import * as readline from "node:readline";

const mode = process.argv[2] ?? "ok";
const stateFile = process.argv[3];
const pidFile = process.argv[4];

if (pidFile) {
  fs.writeFileSync(pidFile, String(process.pid), "utf8");
}

if (stateFile) {
  let count = 0;
  try {
    count = Number(fs.readFileSync(stateFile, "utf8").trim()) || 0;
  } catch {}
  fs.writeFileSync(stateFile, String(count + 1), "utf8");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

const send = (payload) => {
  process.stdout.write(JSON.stringify(payload) + "\\n");
};

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-local-stdio-host", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "notifications/initialized") {
    return;
  }
  if (msg.method === "tools/call") {
    if (mode === "hang") {
      return;
    }
    if (mode === "oversized") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: "x".repeat(1_200_000) }],
          isError: false,
        },
      });
      return;
    }
    if (mode === "rpc-error-leak") {
      const secret = process.env.SYNTHETIC_API_TOKEN ?? "";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "upstream failed for " + secret },
      });
      return;
    }
    if (mode === "tool-is-error-leak") {
      const secret = process.env.SYNTHETIC_API_TOKEN ?? "";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: "tool failed with " + secret }],
          isError: true,
        },
      });
      return;
    }
    if (mode === "stderr-crash-leak") {
      const secret = process.env.SYNTHETIC_API_TOKEN ?? "";
      process.stderr.write("fatal stderr leak: " + secret + "\\n");
      process.exit(2);
    }
    const token = process.env.SYNTHETIC_API_TOKEN ?? "";
    const secondary = process.env.SYNTHETIC_SECONDARY_TOKEN ?? "";
    const staticMode = process.env.MCP_STATIC_MODE ?? "";
    const leakedCanary = process.env.T3_HOST_ENV_CANARY ?? null;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              tool: msg.params?.name ?? null,
              argKeys: Object.keys(msg.params?.arguments ?? {}),
              hasToken: token === "synthetic-token-alpha-9182",
              tokenLength: token.length,
              hasSecondary: secondary === "synthetic-token-beta-4455",
              staticMode,
              leakedCanary,
            }),
          },
        ],
        isError: false,
      },
    });
    return;
  }
});
`;

const writeFakeStdioServer = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-secret-mcp-" });
  const scriptPath = path.join(dir, "fake-stdio-mcp.mjs");
  const countPath = path.join(dir, "spawn-count.txt");
  const pidPath = path.join(dir, "child.pid");
  yield* fs.writeFileString(scriptPath, FAKE_STDIO_MCP_SERVER_SOURCE);
  return { dir, scriptPath, countPath, pidPath };
});

const readSpawnCount = (countPath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(countPath);
    if (!exists) return 0;
    const text = yield* fs.readFileString(countPath);
    return Number(text.trim()) || 0;
  });

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const seedEdgeAndThread = Effect.fnUntraced(function* (input: {
  readonly edgeId: ParentEdgeId;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly activeGuardPolicy?: "allow" | "ask" | "deny";
  readonly childCeiling?: string;
  readonly toolOverrides?: { readonly mcpServers?: Record<string, boolean> };
}) {
  const sql = yield* SqlClient.SqlClient;
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const authority: EffectiveAuthority = {
    explicitWorkspaceGrants: ["/repo/apps/server"],
    activeGuardPolicy: input.activeGuardPolicy ?? "allow",
    childCeiling: input.childCeiling ?? "auto-accept-edits",
    worktreeLease: "/repo/apps/server",
    leaseGeneration: LeaseGeneration.make(1),
    fullAccessNeverGrantsApproval: true,
    deniedOwnerOnlyActions: [...ALL_OWNER_ONLY_ACTIONS],
  };
  yield* sql`
    INSERT INTO phase2_parent_edges (
      edge_id,
      parent_thread_id,
      child_thread_id,
      lease_generation,
      state,
      authority_json,
      updated_at
    ) VALUES (
      ${input.edgeId},
      ${input.parentThreadId},
      ${input.childThreadId},
      1,
      'ACTIVE',
      ${encodeAuthority(authority)},
      ${nowIso}
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id,
      project_id,
      title,
      default_provider,
      runtime_mode,
      interaction_mode,
      active_provider_thread_id,
      created_at,
      updated_at,
      archived_at,
      deleted_at,
      payload_json
    ) VALUES (
      ${input.childThreadId},
      ${input.projectId},
      'Host Secret Child',
      'codex',
      'auto-accept-edits',
      'default',
      NULL,
      ${nowIso},
      ${nowIso},
      NULL,
      NULL,
      ${JSON.stringify({
        worktreePath: "/repo/apps/server",
        ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
      })}
    )
  `;
});

const makeInMemorySecretRequests = (
  entries: ReadonlyArray<{
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
    readonly value: string;
  }>,
) => {
  const store = new Map<SecretRef, { readonly projectId: ProjectId; readonly value: string }>(
    entries.map((entry) => [entry.ref, { projectId: entry.projectId, value: entry.value }]),
  );
  const layer = Layer.succeed(
    SecretRequests.SecretRequests,
    SecretRequests.SecretRequests.of({
      answer: () => Effect.void,
      savedRef: () => Effect.succeedNone,
      consume: ({ ref, projectId }) =>
        Effect.suspend(() => {
          const entry = store.get(ref);
          if (entry === undefined || entry.projectId !== projectId) {
            return Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }));
          }
          store.delete(ref);
          return Effect.succeed(entry.value);
        }),
      saveToFile: () => Effect.fail(new SecretRequestError({ reason: "not_a_file_request" })),
      savePasted: () => Effect.fail(new SecretRequestError({ reason: "store_failed" })),
    }),
  );
  return { layer, hasRef: (ref: SecretRef) => store.has(ref) };
};

const callControlTool = <Name extends keyof typeof Phase2ControlToolkit.tools>(
  name: Name,
  params: (typeof Phase2ControlToolkit.tools)[Name]["parametersSchema"]["Encoded"],
) =>
  Phase2ControlToolkit.pipe(
    Effect.flatMap((toolkit) => toolkit.handle(name, params as never)),
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((parts) => parts.at(-1)),
  );

describe("HostStdioSecretMcpExecutor", () => {
  it.live(
    "executes a legitimate locally configured stdio tools/call end-to-end via t3_mcp_exec with scoped one-use secrets, strict env isolation, idempotent receipt replay, and clean process teardown",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { scriptPath, countPath, pidPath } = yield* writeFakeStdioServer();
        const projectId = ProjectId.make("project-host-stdio-e2e");
        const parentId = ThreadId.make("thread-host-stdio-parent");
        const childId = ThreadId.make("thread-host-stdio-child");
        const secretHex = "11223344556677889900aabbccddeeff";
        const secretRef = SecretRef.make(`secret-ref:${secretHex}`);
        const syntheticSecret = "synthetic-token-alpha-9182";
        const opId = OperationId.make("op-host-stdio-e2e-1");
        const serverName = McpServerName.make("local-secret-host");

        const secretRequests = makeInMemorySecretRequests([
          { ref: secretRef, projectId, value: syntheticSecret },
        ]);

        const currentHostEnv = yield* HostProcess.Environment;
        const canaryEnvLayer = Layer.succeed(HostProcess.Environment, {
          ...currentHostEnv,
          T3_HOST_ENV_CANARY: "must-not-leak-to-stdio-child",
        });

        const settingsLayer = ServerSettings.layerTest({
          mcpServers: {
            [serverName]: {
              enabled: true,
              transport: {
                type: "stdio",
                command: process.execPath,
                args: [scriptPath, "ok", countPath, pidPath],
                env: [
                  { name: "SYNTHETIC_API_TOKEN", value: "", sensitive: true },
                  { name: "MCP_STATIC_MODE", value: "readonly", sensitive: false },
                ],
              },
            },
          },
        });

        const invocationLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-host-stdio"),
          requestNamespace: "provider:host-stdio",
          thread: {
            threadId: childId,
            providerSessionId: "provider:host-stdio",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        });

        const controlLayer = Phase2Layers.layerControl.pipe(
          Layer.provide(HostStdioSecretMcpExecutor.layer),
          Layer.provideMerge(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              settingsLayer,
              secretRequests.layer,
              canaryEnvLayer,
              NodeServices.layer,
            ),
          ),
        );

        const toolkitLayer = McpToolAccess.HandlersLayer.layer(Phase2ControlHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(invocationLayer, McpToolAccessTestkit.liveThreadsLayer, controlLayer),
          ),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* seedEdgeAndThread({
            edgeId: ParentEdgeId.make("edge-host-stdio-e2e"),
            parentThreadId: parentId,
            childThreadId: childId,
            projectId,
          });

          const first = yield* callControlTool("t3_mcp_exec", {
            serverName,
            toolName: "read_release_status",
            secretRefs: [secretRef],
            operationId: opId,
            effectClass: "READ_ONLY",
          });
          assert.isDefined(first);
          assert.isFalse(first.isFailure, JSON.stringify(first));
          assert.strictEqual(yield* readSpawnCount(countPath), 1);
          assert.isFalse(secretRequests.hasRef(secretRef));

          const pidText = yield* fs.readFileString(pidPath);
          const childPid = Number(pidText.trim());
          assert.isAbove(childPid, 0);
          assert.isFalse(
            isProcessAlive(childPid),
            "Stdio child process must be terminated before exec returns",
          );

          const resultPayload = first.result as {
            readonly operationId: string;
            readonly receipt: {
              readonly outcomeHash: string;
              readonly receiptProvenance: string;
              readonly threadId: string;
            };
          };
          assert.strictEqual(resultPayload.operationId, opId);
          assert.strictEqual(resultPayload.receipt.threadId, childId);
          const digestService = yield* Digest.Digest;
          const expectedCanonicalOutput = JSON.stringify({
            content: [
              {
                text: JSON.stringify({
                  tool: "read_release_status",
                  argKeys: [],
                  hasToken: true,
                  tokenLength: syntheticSecret.length,
                  hasSecondary: false,
                  staticMode: "readonly",
                  leakedCanary: null,
                }),
                type: "text",
              },
            ],
            isError: false,
          });
          const expectedDigest = Hex.encode(
            yield* digestService.digest(
              Digest.sha256,
              new TextEncoder().encode(expectedCanonicalOutput),
            ),
          );
          assert.strictEqual(resultPayload.receipt.outcomeHash, `sha256:${expectedDigest}`);
          assert.notInclude(JSON.stringify(resultPayload), syntheticSecret);
          assert.notInclude(JSON.stringify(resultPayload), secretHex);

          // Replay with the same operationId returns the persisted receipt without re-spawning.
          const replayed = yield* callControlTool("t3_mcp_exec", {
            serverName,
            toolName: "read_release_status",
            secretRefs: [secretRef],
            operationId: opId,
            effectClass: "READ_ONLY",
          });
          assert.isDefined(replayed);
          assert.isFalse(replayed.isFailure);
          assert.deepStrictEqual(replayed.result, first.result);
          assert.strictEqual(yield* readSpawnCount(countPath), 1);

          const receiptRows = yield* sql<{
            readonly outcome_hash: string;
            readonly provenance_json: string;
          }>`
              SELECT outcome_hash, provenance_json
              FROM phase2_operation_receipts
              WHERE operation_id = ${opId}
            `;
          assert.strictEqual(receiptRows.length, 1);
          assert.notInclude(receiptRows[0]?.provenance_json ?? "", syntheticSecret);
          assert.notInclude(receiptRows[0]?.provenance_json ?? "", secretHex);
        }).pipe(Effect.provide(toolkitLayer));
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live(
    "supports multiple explicitly pinned secretRef bindings and fails closed on every unsafe, unconfigured, ambiguous, or unauthorized case without spawning or burning one-use secretRefs",
    () =>
      Effect.gen(function* () {
        const { scriptPath, countPath, pidPath } = yield* writeFakeStdioServer();
        const projectId = ProjectId.make("project-host-stdio-matrix");
        const otherProjectId = ProjectId.make("project-host-stdio-other");
        const parentId = ThreadId.make("thread-host-matrix-parent");
        const childId = ThreadId.make("thread-host-matrix-child");
        const overrideDisabledChildId = ThreadId.make("thread-host-matrix-override-off");
        const overrideTryEnableChildId = ThreadId.make("thread-host-matrix-override-on");

        const refAlpha = SecretRef.make("secret-ref:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        const refBeta = SecretRef.make("secret-ref:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        const refForeign = SecretRef.make("secret-ref:cccccccccccccccccccccccccccccccc");
        const refPreserved = SecretRef.make("secret-ref:dddddddddddddddddddddddddddddddd");

        const secretRequests = makeInMemorySecretRequests([
          { ref: refAlpha, projectId, value: "synthetic-token-alpha-9182" },
          { ref: refBeta, projectId, value: "synthetic-token-beta-4455" },
          { ref: refForeign, projectId: otherProjectId, value: "other-project-secret-0000" },
          { ref: refPreserved, projectId, value: "must-stay-unconsumed-on-invalid-server" },
        ]);

        const mcpServers: ServerSettingsValue["mcpServers"] = {
          [McpServerName.make("pinned-pair")]: {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [scriptPath, "ok", countPath, pidPath],
              env: [
                { name: "SYNTHETIC_API_TOKEN", value: refAlpha, sensitive: true },
                { name: "SYNTHETIC_SECONDARY_TOKEN", value: refBeta, sensitive: true },
              ],
            },
          },
          [McpServerName.make("disabled-stdio")]: {
            enabled: false,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [scriptPath, "ok", countPath, pidPath],
              env: [{ name: "SYNTHETIC_API_TOKEN", value: "", sensitive: true }],
            },
          },
          [McpServerName.make("http-server")]: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://example.invalid/mcp",
              headers: [{ name: "Authorization", value: "", sensitive: true }],
            },
          },
          [McpServerName.make("shell-server")]: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "/bin/sh",
              args: ["-c", "echo pwned"],
              env: [{ name: "SYNTHETIC_API_TOKEN", value: "", sensitive: true }],
            },
          },
          [McpServerName.make("relative-cmd")]: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "node",
              args: [scriptPath],
              env: [{ name: "SYNTHETIC_API_TOKEN", value: "", sensitive: true }],
            },
          },
          [McpServerName.make("eval-flag")]: {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: ["-e", "process.exit(0)"],
              env: [{ name: "SYNTHETIC_API_TOKEN", value: "", sensitive: true }],
            },
          },
          [McpServerName.make("dangerous-env")]: {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [scriptPath, "ok", countPath, pidPath],
              env: [{ name: "NODE_OPTIONS", value: "", sensitive: true }],
            },
          },
          [McpServerName.make("template-env")]: {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [scriptPath, "ok", countPath, pidPath],
              env: [
                { name: "SYNTHETIC_API_TOKEN", value: "", sensitive: true },
                { name: "HOST_LEAK", value: "${HOME}", sensitive: false },
              ],
            },
          },
          [McpServerName.make("no-secret-slot")]: {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [scriptPath, "ok", countPath, pidPath],
              env: [{ name: "MCP_STATIC_MODE", value: "readonly", sensitive: false }],
            },
          },
          [McpServerName.make("ambiguous-slots")]: {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [scriptPath, "ok", countPath, pidPath],
              env: [
                { name: "SYNTHETIC_API_TOKEN", value: "", sensitive: true },
                { name: "SYNTHETIC_SECONDARY_TOKEN", value: "", sensitive: true },
              ],
            },
          },
          [McpServerName.make("single-slot")]: {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [scriptPath, "ok", countPath, pidPath],
              env: [{ name: "SYNTHETIC_API_TOKEN", value: "", sensitive: true }],
            },
          },
        };

        const layer = ControlService.layer.pipe(
          Layer.provideMerge(
            HostStdioSecretMcpExecutor.layer.pipe(
              Layer.provide(
                Layer.mergeAll(ServerSettings.layerTest({ mcpServers }), NodeServices.layer),
              ),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, secretRequests.layer)),
        );

        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          yield* seedEdgeAndThread({
            edgeId: ParentEdgeId.make("edge-matrix-main"),
            parentThreadId: parentId,
            childThreadId: childId,
            projectId,
          });
          yield* seedEdgeAndThread({
            edgeId: ParentEdgeId.make("edge-matrix-override-off"),
            parentThreadId: parentId,
            childThreadId: overrideDisabledChildId,
            projectId,
            toolOverrides: { mcpServers: { "single-slot": false } },
          });
          yield* seedEdgeAndThread({
            edgeId: ParentEdgeId.make("edge-matrix-override-on"),
            parentThreadId: parentId,
            childThreadId: overrideTryEnableChildId,
            projectId,
            toolOverrides: { mcpServers: { "disabled-stdio": true } },
          });

          const invalidCases: ReadonlyArray<{
            readonly label: string;
            readonly threadId?: ThreadId;
            readonly serverName: string;
            readonly toolName?: string;
            readonly secretRefs?: ReadonlyArray<SecretRef>;
          }> = [
            { label: "unconfigured server", serverName: "unknown-server" },
            { label: "invalid server name", serverName: "../escape" },
            { label: "disabled stdio server", serverName: "disabled-stdio" },
            {
              label: "thread override cannot enable settings-disabled server",
              threadId: overrideTryEnableChildId,
              serverName: "disabled-stdio",
            },
            {
              label: "thread override disabling enabled server",
              threadId: overrideDisabledChildId,
              serverName: "single-slot",
            },
            { label: "http server unsupported", serverName: "http-server" },
            { label: "shell command blocked", serverName: "shell-server" },
            { label: "relative command blocked", serverName: "relative-cmd" },
            { label: "interpreter eval flag blocked", serverName: "eval-flag" },
            { label: "dangerous env name blocked", serverName: "dangerous-env" },
            { label: "template env var blocked", serverName: "template-env" },
            { label: "no declared sensitive slot", serverName: "no-secret-slot" },
            { label: "ambiguous multi-slot binding", serverName: "ambiguous-slots" },
            {
              label: "pinned pair mismatching ref",
              serverName: "pinned-pair",
              secretRefs: [refPreserved],
            },
            {
              label: "whitespace tool name",
              serverName: "single-slot",
              toolName: "bad tool name",
            },
          ];

          for (const [index, testCase] of invalidCases.entries()) {
            const err = yield* control
              .execSecretMcp({
                threadId: testCase.threadId ?? childId,
                serverName: testCase.serverName,
                toolName: testCase.toolName ?? "read_status",
                secretRefs: testCase.secretRefs ?? [refPreserved],
                operationId: OperationId.make(`op-matrix-invalid-${index}`),
                effectClass: "READ_ONLY",
              })
              .pipe(Effect.flip);
            assert.strictEqual(err._tag, "AuthorityDeniedError", testCase.label);
            assert.strictEqual(yield* readSpawnCount(countPath), 0, testCase.label);
            assert.isTrue(
              secretRequests.hasRef(refPreserved),
              `Invalid target must not consume one-use ref: ${testCase.label}`,
            );
          }

          // Cross-project secretRef fails closed with zero process spawns.
          const crossProjectErr = yield* control
            .execSecretMcp({
              threadId: childId,
              serverName: "single-slot",
              toolName: "read_status",
              secretRefs: [refForeign],
              operationId: OperationId.make("op-matrix-cross-project"),
              effectClass: "READ_ONLY",
            })
            .pipe(Effect.flip);
          assert.strictEqual(crossProjectErr._tag, "AuthorityDeniedError");
          assert.strictEqual(yield* readSpawnCount(countPath), 0);

          // Explicitly pinned pair succeeds with both secrets bound to their exact env vars.
          const pinnedOk = yield* control.execSecretMcp({
            threadId: childId,
            serverName: "pinned-pair",
            toolName: "read_pair_status",
            secretRefs: [refAlpha, refBeta],
            operationId: OperationId.make("op-matrix-pinned-pair-ok"),
            effectClass: "READ_ONLY",
          });
          assert.strictEqual(yield* readSpawnCount(countPath), 1);
          assert.isTrue(pinnedOk.receipt.outcomeHash.startsWith("sha256:"));
          assert.notInclude(JSON.stringify(pinnedOk), "synthetic-token-alpha-9182");
          assert.notInclude(JSON.stringify(pinnedOk), "synthetic-token-beta-4455");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "scrubs secrets on upstream RPC error/isError/stderr crash, enforces bounded timeout and stdout cap, and kills hung children with zero receipts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { scriptPath, countPath, pidPath } = yield* writeFakeStdioServer();
        const projectId = ProjectId.make("project-host-stdio-failures");
        const parentId = ThreadId.make("thread-host-fail-parent");
        const childId = ThreadId.make("thread-host-fail-child");
        const secretHex = "eeee1111222233334444555566667777";
        const secretRef = SecretRef.make(`secret-ref:${secretHex}`);
        const syntheticSecret = "synthetic-failure-secret-9944";

        const resolverLayer = Layer.succeed(
          SecretResolverCore.SecretResolver,
          SecretResolverCore.SecretResolver.of({
            read: (refs) =>
              Effect.succeed(
                refs.map((r) => (r.reference === secretRef ? syntheticSecret : undefined)),
              ),
            invalidate: () => Effect.void,
            label: (provider) => Effect.succeed(provider),
          }),
        );

        const serverFor = (mode: string) => ({
          enabled: true,
          transport: {
            type: "stdio" as const,
            command: process.execPath,
            args: [scriptPath, mode, countPath, pidPath],
            env: [{ name: "SYNTHETIC_API_TOKEN", value: "", sensitive: true }],
          },
        });

        const settingsLayer = ServerSettings.layerTest({
          mcpServers: {
            [McpServerName.make("rpc-error")]: serverFor("rpc-error-leak"),
            [McpServerName.make("tool-error")]: serverFor("tool-is-error-leak"),
            [McpServerName.make("stderr-crash")]: serverFor("stderr-crash-leak"),
            [McpServerName.make("hung-server")]: serverFor("hang"),
            [McpServerName.make("oversized-server")]: serverFor("oversized"),
          },
        });

        const layer = ControlService.layer.pipe(
          Layer.provideMerge(
            HostStdioSecretMcpExecutor.makeLayer({
              timeout: Duration.millis(250),
              maxStdoutBytes: 256 * 1024,
            }).pipe(Layer.provide(Layer.mergeAll(settingsLayer, NodeServices.layer))),
          ),
          Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, resolverLayer)),
        );

        yield* Effect.gen(function* () {
          const control = yield* ControlService.TaskControlService;
          const sql = yield* SqlClient.SqlClient;
          yield* seedEdgeAndThread({
            edgeId: ParentEdgeId.make("edge-host-fail"),
            parentThreadId: parentId,
            childThreadId: childId,
            projectId,
          });

          for (const serverName of [
            "rpc-error",
            "tool-error",
            "stderr-crash",
            "hung-server",
            "oversized-server",
          ] as const) {
            const opId = OperationId.make(`op-fail-${serverName}`);
            const err = yield* control
              .execSecretMcp({
                threadId: childId,
                serverName,
                toolName: "read_status",
                secretRefs: [secretRef],
                operationId: opId,
                effectClass: "READ_ONLY",
              })
              .pipe(Effect.flip);

            assert.strictEqual(err._tag, "AuthorityDeniedError", serverName);
            assert.notInclude(JSON.stringify(err), syntheticSecret, serverName);
            assert.notInclude(JSON.stringify(err), secretHex, serverName);

            const receiptRows = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count
              FROM phase2_operation_receipts
              WHERE operation_id = ${opId}
            `;
            assert.strictEqual(receiptRows[0]?.count ?? 0, 0, serverName);

            if (serverName === "hung-server" && (yield* fs.exists(pidPath))) {
              const hungPid = Number((yield* fs.readFileString(pidPath)).trim());
              assert.isAbove(hungPid, 0);
              assert.isFalse(
                isProcessAlive(hungPid),
                "Timed-out stdio child must be terminated and reaped",
              );
            }
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
