import {
  guardArgumentPaths,
  guardCommandPaths,
  guardMcpCall,
  type GuardCall,
} from "@t3tools/provider-core/server/guard";

const MCP_TOOL = /^mcp__(?<server>.+?)__(?<tool>.+)$/u;
const PATCHED_FILE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (?<path>.+?)\s*$/gmu;

/** Codex shows `my-server` as `my_server`. */
const codexName = (server: string) => server.replaceAll(/[^A-Za-z0-9_]/gu, "_");

const patchedFiles = (patch: string) =>
  [...patch.matchAll(PATCHED_FILE)].flatMap(({ groups }) =>
    groups?.path === undefined ? [] : [groups.path],
  );

/** The tool call a Codex PreToolUse hook is about. */
export function codexGuardCall(
  hook: { readonly tool_name: string; readonly tool_input: unknown; readonly cwd: string },
  /** The thread's MCP servers under their own names. */
  mcpServers: ReadonlyArray<string> = [],
): GuardCall {
  const { tool_name: tool, tool_input: raw, cwd } = hook;
  const mcp = MCP_TOOL.exec(tool)?.groups;
  if (mcp?.server !== undefined && mcp.tool !== undefined) {
    const { server } = mcp;
    const target = guardMcpCall({
      server: mcpServers.find((name) => codexName(name) === server) ?? server,
      tool: mcp.tool,
      args: raw,
    });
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
  const text = typeof input.command === "string" ? input.command : undefined;
  if (tool === "apply_patch") {
    return { kind: "write", tool, cwd, writePaths: patchedFiles(text ?? ""), raw };
  }
  if (text !== undefined) {
    const { paths, writePaths } = guardCommandPaths(text);
    return {
      kind: "command",
      tool,
      command: text,
      cwd,
      paths,
      // The shell applies a patch too, in an `apply_patch` heredoc.
      writePaths: [...writePaths, ...patchedFiles(text)],
      raw,
    };
  }
  return {
    kind: tool === "view_image" ? "read" : "other",
    tool,
    cwd,
    paths: guardArgumentPaths(raw),
    raw,
  };
}
