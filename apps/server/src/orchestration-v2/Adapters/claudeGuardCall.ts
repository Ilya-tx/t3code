import {
  guardArgumentPaths,
  guardCommandWrites,
  guardMcpCall,
  type GuardCall,
} from "@t3tools/provider-core/server/guard";

const MCP_TOOL = /^mcp__(?<server>.+?)__(?<tool>.+)$/u;
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const READ_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead"]);
const PATH_KEYS = ["file_path", "notebook_path", "path"];

/** The tool call a Claude Code PreToolUse hook is about. */
export function claudeGuardCall(hook: {
  readonly tool_name: string;
  readonly tool_input: unknown;
  readonly cwd: string;
}): GuardCall {
  const { tool_name: tool, tool_input: raw, cwd } = hook;
  const mcp = MCP_TOOL.exec(tool)?.groups;
  if (mcp?.tool !== undefined) {
    const target = guardMcpCall({ server: mcp.server, tool: mcp.tool, args: raw });
    return {
      kind: "mcp",
      tool,
      cwd,
      ...target,
      paths: guardArgumentPaths(target.mcpArguments),
      raw: target.mcpArguments,
    };
  }
  const input: Record<string, unknown> = typeof raw === "object" && raw !== null ? { ...raw } : {};
  // Bash, PowerShell and Monitor all run the shell command they are given.
  if (typeof input.command === "string") {
    const { command } = input;
    return { kind: "command", tool, command, cwd, writePaths: guardCommandWrites(command), raw };
  }
  const paths = PATH_KEYS.flatMap((key) => {
    const value = input[key];
    return typeof value === "string" && value !== "" ? [value] : [];
  });
  if (WRITE_TOOLS.has(tool)) return { kind: "write", tool, cwd, writePaths: paths, raw };
  return { kind: READ_TOOLS.has(tool) ? "read" : "other", tool, cwd, paths, raw };
}
