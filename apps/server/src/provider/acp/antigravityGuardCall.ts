import {
  acpChangedPathsOfToolCall,
  unknownRecord,
} from "@t3tools/provider-acp/server/clientPolicy";
import {
  extractPermissionFilePaths,
  type AcpPermissionRequest,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";
import { guardCommandPaths, type GuardCall } from "@t3tools/provider-core/server/guard";
import type * as EffectAcpSchema from "effect-acp/compat";

import { antigravityApprovalPresentation } from "./AntigravityProtocol.ts";

/** agy titles a request for its own tools and for most MCP tools `Run <tool>?`. */
const RUN_TITLE = /^Run (?<tool>[A-Za-z0-9_-]+)\??$/u;
const PROXIED_MCP_TITLE = /^MCP Tool (?<tool>\S+?)\??$/u;
/** Also titles agy's own tools, so only one with no kind of its own can be an MCP tool. */
const BARE_TITLE = /^Running (?<tool>\S+)$/u;
const FILE_KINDS = new Set(["edit", "delete", "move", "read", "search"]);
const MCP_TOOL_NAME = /^mcp_(?<server>[^_]+)_(?<tool>.+)$/u;

const WRITE_TOOLS = new Set([
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
const FILE_KEYS = [
  "TargetFile",
  "target_file",
  "AbsolutePath",
  "absolute_path",
  "Path",
  "File",
  "oldPath",
  "newPath",
];
const FOLDER_KEYS = ["DirectoryPath", "SearchPath", "SearchDirectory"];

/** Stands for a file the request does not name in a readable way, so no `writeAllow` covers it. */
const UNKNOWN_PATH = "/(unknown path)";

const strings = (record: Record<string, unknown> | undefined, keys: ReadonlyArray<string>) =>
  keys.flatMap((key) => {
    const value = record?.[key];
    return typeof value === "string" && value.trim() !== "" ? [value] : [];
  });

type McpCall = Pick<GuardCall, "mcpServer" | "mcpTool" | "mcpArguments">;

/** agy adds a `toolSummary` the MCP server never gets. */
const withoutSummary = (args: unknown) => {
  const record = unknownRecord(args);
  if (record === undefined) return args;
  const { toolSummary: _, ...rest } = record;
  return rest;
};

/** T3's own server runs an optional tool through its `tool_call` tool. */
const unproxied = (call: McpCall): McpCall => {
  const args = unknownRecord(call.mcpArguments);
  return call.mcpTool === "tool_call" && typeof args?.name === "string"
    ? { ...call, mcpTool: args.name.trim(), mcpArguments: withoutSummary(args.arguments) }
    : { ...call, mcpArguments: withoutSummary(call.mcpArguments) };
};

function mcpCall(
  title: string,
  kind: string,
  rawInput: Record<string, unknown> | undefined,
): McpCall | undefined {
  const proxied = PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  if (proxied !== undefined) {
    return unproxied({
      ...(typeof rawInput?.ServerName === "string" ? { mcpServer: rawInput.ServerName } : {}),
      mcpTool: typeof rawInput?.ToolName === "string" ? rawInput.ToolName : proxied,
      mcpArguments: rawInput?.Arguments,
    });
  }
  const named = MCP_TOOL_NAME.exec(RUN_TITLE.exec(title)?.groups?.tool ?? "")?.groups;
  if (named?.server !== undefined && named.tool !== undefined) {
    return unproxied({
      mcpServer: named.server,
      mcpTool: named.tool,
      mcpArguments: rawInput,
    });
  }
  const bare = BARE_TITLE.exec(title)?.groups?.tool;
  return bare === undefined || FILE_KINDS.has(kind) || WRITE_TOOLS.has(bare)
    ? undefined
    : unproxied({ mcpTool: bare, mcpArguments: rawInput });
}

/** The tool call an Antigravity permission request is about. */
export function antigravityGuardCall(
  request: EffectAcpSchema.RequestPermissionRequest,
  parsed: AcpPermissionRequest,
  tracked?: AcpToolCallState,
): GuardCall {
  const { toolCall } = request;
  const title = (toolCall.title ?? "").trim();
  const rawInput = unknownRecord(toolCall.rawInput);
  const runTool = (RUN_TITLE.exec(title) ?? BARE_TITLE.exec(title))?.groups?.tool;
  const tool = toolCall.name ?? runTool ?? toolCall.kind ?? title;
  const raw = { title, ...(toolCall.rawInput === undefined ? {} : { input: toolCall.rawInput }) };
  const commandLine = strings(rawInput, [
    "CommandLine",
    "command_line",
    "commandLine",
    "command",
  ])[0];
  const mcp = mcpCall(title, parsed.kind, rawInput);
  if (mcp !== undefined && commandLine === undefined) {
    return { kind: "mcp", tool: mcp.mcpTool ?? tool, ...mcp, raw };
  }
  if (parsed.kind === "execute" || commandLine !== undefined) {
    const command =
      antigravityApprovalPresentation(request, { ...parsed, kind: "execute" }, tracked)?.prompt ??
      commandLine ??
      parsed.detail ??
      title;
    const cwd = strings(rawInput, ["Cwd", "cwd", "WorkingDirectory"])[0];
    return {
      kind: "command",
      tool,
      command,
      ...(cwd === undefined ? {} : { cwd }),
      ...guardCommandPaths(command),
      ...mcp,
      raw,
    };
  }
  const files = strings(rawInput, FILE_KEYS);
  if (
    parsed.kind === "edit" ||
    parsed.kind === "delete" ||
    parsed.kind === "move" ||
    (runTool !== undefined && WRITE_TOOLS.has(runTool))
  ) {
    const changed = acpChangedPathsOfToolCall(toolCall);
    const named =
      changed === "unknown" ? [...extractPermissionFilePaths(toolCall), UNKNOWN_PATH] : changed;
    return { kind: "write", tool, writePaths: [...new Set([...files, ...named])], raw };
  }
  const paths = [
    ...new Set([
      ...extractPermissionFilePaths(toolCall),
      ...files,
      ...strings(rawInput, FOLDER_KEYS),
    ]),
  ];
  return {
    kind: parsed.kind === "read" || parsed.kind === "search" ? "read" : "other",
    tool,
    paths,
    raw,
  };
}
