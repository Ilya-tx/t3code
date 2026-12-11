import { describe, expect, it } from "vite-plus/test";

import { claudeGuardCall } from "./claudeGuardCall.ts";

describe("claudeGuardCall", () => {
  it.each([
    [
      "Bash",
      { command: "cat a/b.ts > ~/out.txt", description: "Copy", run_in_background: true },
      {
        kind: "command",
        command: "cat a/b.ts > ~/out.txt",
        paths: ["a/b.ts", "~/out.txt"],
        writePaths: ["~/out.txt"],
      },
    ],
    ["Monitor", { command: "tail -f log", description: "Watch" }, { kind: "command" }],
    [
      "Write",
      { file_path: "/repo/a.ts", content: "x" },
      { kind: "write", writePaths: ["/repo/a.ts"] },
    ],
    [
      "Edit",
      { file_path: "/repo/a.ts", old_string: "x", new_string: "y" },
      { kind: "write", writePaths: ["/repo/a.ts"] },
    ],
    [
      "NotebookEdit",
      { notebook_path: "/repo/a.ipynb", new_source: "x" },
      { kind: "write", writePaths: ["/repo/a.ipynb"] },
    ],
    ["Read", { file_path: "/repo/.env" }, { kind: "read", paths: ["/repo/.env"] }],
    ["Grep", { pattern: "x", path: "/repo" }, { kind: "read", paths: ["/repo"] }],
    [
      "mcp__t3-code__t3_thread_send",
      { threadId: "a", message: "hi" },
      {
        kind: "mcp",
        mcpServer: "t3-code",
        mcpTool: "t3_thread_send",
        mcpArguments: { threadId: "a", message: "hi" },
      },
    ],
    [
      "mcp__claude_ai_Mail__send_message",
      {},
      { kind: "mcp", mcpServer: "claude_ai_Mail", mcpTool: "send_message" },
    ],
    [
      "mcp__t3-code__tool_call",
      { name: "t3_thread_send", arguments: { message: "hi" } },
      {
        kind: "mcp",
        mcpServer: "t3-code",
        mcpTool: "t3_thread_send",
        mcpArguments: { message: "hi" },
        raw: { message: "hi" },
      },
    ],
    [
      "mcp__t3-code__tool_call",
      { arguments: { message: "hi" } },
      { kind: "mcp", mcpTool: "tool_call", unresolved: true },
    ],
    ["Agent", { prompt: "x", subagent_type: "Explore" }, { kind: "other" }],
    ["WebFetch", { url: "https://example.com" }, { kind: "other" }],
  ])("reads %s", (tool_name, tool_input, expected) => {
    expect(claudeGuardCall({ tool_name, tool_input, cwd: "/repo" })).toMatchObject({
      tool: tool_name,
      cwd: "/repo",
      raw: tool_input,
      ...expected,
    });
  });
});
