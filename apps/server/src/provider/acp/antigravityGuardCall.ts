import {
  acpChangedPathsOfToolCall,
  unknownRecord,
} from "@t3tools/provider-acp/server/clientPolicy";
import {
  extractPermissionFilePaths,
  type AcpPermissionRequest,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";
import {
  guardArgumentPaths,
  guardCommandWrites,
  guardMcpCall,
  type GuardCall,
} from "@t3tools/provider-core/server/guard";
import type * as EffectAcpSchema from "effect-acp/compat";

import { antigravityApprovalPresentation } from "./AntigravityProtocol.ts";

/** agy titles a request for its own tools and for most MCP tools `Run <tool>?`. */
const RUN_TITLE = /^Run (?<tool>[A-Za-z0-9_-]+)\??$/u;
const PROXIED_MCP_TITLE = /^MCP Tool (?<tool>\S+?)\??$/u;
/** Also titles agy's own tools, so with a file's kind it may be either. */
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

type McpCall = ReturnType<typeof guardMcpCall>;

/** agy adds a `toolSummary` the MCP server never gets. */
const withoutSummary = (args: unknown) => {
  const record = unknownRecord(args);
  if (record === undefined) return args;
  const { toolSummary: _, ...rest } = record;
  return rest;
};

const targetOf = (call: Parameters<typeof guardMcpCall>[0]): McpCall => {
  const target = guardMcpCall(call);
  return { ...target, mcpArguments: withoutSummary(target.mcpArguments) };
};

function mcpCall(
  title: string,
  rawInput: Record<string, unknown> | undefined,
): McpCall | undefined {
  const proxied = PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  const run = RUN_TITLE.exec(title)?.groups?.tool;
  const namesTarget =
    typeof rawInput?.ServerName === "string" && typeof rawInput.ToolName === "string";
  if (namesTarget || run === "call_mcp_tool") {
    return targetOf({ tool: "call_mcp_tool", args: rawInput });
  }
  if (proxied !== undefined) {
    return { ...targetOf({ tool: proxied, args: rawInput }), unresolved: true };
  }
  const named = MCP_TOOL_NAME.exec(run ?? "")?.groups;
  if (named?.server !== undefined && named.tool !== undefined) {
    return targetOf({ server: named.server, tool: named.tool, args: rawInput });
  }
  const bare = BARE_TITLE.exec(title)?.groups?.tool;
  return bare === undefined || WRITE_TOOLS.has(bare)
    ? undefined
    : targetOf({ tool: bare, args: rawInput });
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
  const mcp = mcpCall(title, rawInput);
  const mcpPaths = guardArgumentPaths(mcp?.mcpArguments);
  const isFileCall =
    FILE_KINDS.has(parsed.kind) && mcp?.mcpTool === BARE_TITLE.exec(title)?.groups?.tool;
  if (mcp !== undefined && commandLine === undefined && !isFileCall) {
    return {
      kind: "mcp",
      tool: mcp.mcpTool ?? tool,
      ...mcp,
      paths: mcpPaths,
      raw: mcp.mcpArguments,
    };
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
      // The title may name an MCP tool, so the rules for its name and files apply as well.
      ...mcp,
      ...(mcp?.mcpServer === undefined ? {} : { paths: mcpPaths }),
      writePaths: guardCommandWrites(command),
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
    const writePaths = [...new Set([...files, ...named])];
    return { kind: "write", tool, paths: mcpPaths, writePaths, ...mcp, raw };
  }
  const paths = [
    ...new Set([
      ...extractPermissionFilePaths(toolCall),
      ...files,
      ...strings(rawInput, FOLDER_KEYS),
      ...mcpPaths,
    ]),
  ];
  return {
    kind: parsed.kind === "read" || parsed.kind === "search" ? "read" : "other",
    tool,
    paths,
    ...mcp,
    raw,
  };
}
