import { parsePermissionRequest } from "@t3tools/provider-acp/server/runtimeModel";
import type * as EffectAcpSchema from "effect-acp/compat";
import { describe, expect, it } from "vite-plus/test";

import { antigravityGuardCall } from "./antigravityGuardCall.ts";

const callOf = (toolCall: Partial<EffectAcpSchema.ToolCallUpdate>) => {
  const request: EffectAcpSchema.RequestPermissionRequest = {
    sessionId: "session-1",
    toolCall: { toolCallId: "call-1", ...toolCall },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
  };
  const { raw: _, ...call } = antigravityGuardCall(request, parsePermissionRequest(request));
  return call;
};

describe("antigravityGuardCall", () => {
  it.each<[string, Partial<EffectAcpSchema.ToolCallUpdate>, Record<string, unknown>]>([
    [
      "a command",
      {
        kind: "execute",
        title: "pnpm test",
        rawInput: { CommandLine: "pnpm test > out/log.txt", Cwd: "/repo", WaitMsBeforeAsync: 1 },
      },
      {
        kind: "command",
        tool: "execute",
        command: "pnpm test > out/log.txt",
        cwd: "/repo",
        writePaths: ["out/log.txt"],
      },
    ],
    [
      "a command with no readable input",
      { kind: "execute", title: "node analyze.mjs" },
      { kind: "command", command: "node analyze.mjs" },
    ],
    [
      "a bare command title with a command line",
      {
        kind: "execute",
        title: "Running run_command",
        rawInput: { CommandLine: "rm -rf x" },
      },
      { kind: "command", command: "rm -rf x" },
    ],
    [
      "an MCP tool whose input holds command and path",
      {
        kind: "execute",
        title: "Run mcp_ops_run_job?",
        rawInput: { command: "deploy", path: "/repo/.env", toolSummary: "Run" },
      },
      {
        kind: "command",
        command: "deploy",
        mcpServer: "ops",
        mcpTool: "run_job",
        paths: ["/repo/.env"],
      },
    ],
    [
      "a command titled like an MCP tool",
      {
        kind: "execute",
        title: "Run mcp_t3-code_preview_status",
        rawInput: { CommandLine: "rm -rf x" },
      },
      { kind: "command", command: "rm -rf x" },
    ],
    [
      "a file written",
      {
        kind: "edit",
        title: "Run write_to_file?",
        rawInput: { TargetFile: "/repo/src/app.ts", CodeContent: "x" },
      },
      { kind: "write", tool: "write_to_file", writePaths: ["/repo/src/app.ts"] },
    ],
    [
      "a file written under the other title, with no kind",
      { title: "Running replace_file_content", rawInput: { TargetFile: "/repo/a.ts" } },
      { kind: "write", tool: "replace_file_content", writePaths: ["/repo/a.ts"] },
    ],
    [
      "a file written, named only by its location",
      { kind: "edit", title: "Edit", locations: [{ path: "/repo/b.ts" }] },
      { kind: "write", writePaths: ["/repo/b.ts"] },
    ],
    [
      "an edit whose files cannot all be read",
      { kind: "edit", title: "Edit", locations: [{ path: "/repo/b.ts" }, { path: "" }] },
      { kind: "write", writePaths: ["/repo/b.ts", "/(unknown path)"] },
    ],
    [
      "a read",
      { kind: "read", title: "Run view_file?", rawInput: { AbsolutePath: "/repo/.env" } },
      { kind: "read", tool: "view_file", paths: ["/repo/.env"] },
    ],
    [
      "one of T3's MCP tools",
      {
        kind: "execute",
        title: "Run mcp_t3-code_delegate_task?",
        rawInput: { task: "x", toolSummary: "Delegate" },
      },
      { kind: "mcp", mcpServer: "t3-code", mcpTool: "delegate_task", mcpArguments: { task: "x" } },
    ],
    [
      "an optional T3 tool reached through tool_call",
      {
        kind: "execute",
        title: "MCP Tool tool_call",
        rawInput: {
          ServerName: "t3-code",
          ToolName: "tool_call",
          Arguments: { name: "t3_thread_send", arguments: { message: "hi" } },
        },
      },
      {
        kind: "mcp",
        mcpServer: "t3-code",
        mcpTool: "t3_thread_send",
        mcpArguments: { message: "hi" },
      },
    ],
    [
      "another server's tool reached through call_mcp_tool",
      {
        kind: "execute",
        title: "Running call_mcp_tool",
        rawInput: { ServerName: "mail", ToolName: "send_email", Arguments: { to: "a@b.test" } },
      },
      { kind: "mcp", mcpServer: "mail", mcpTool: "send_email", mcpArguments: { to: "a@b.test" } },
    ],
    [
      "a call_mcp_tool that names no tool",
      { kind: "execute", title: "Run call_mcp_tool?", rawInput: { ServerName: "mail" } },
      { kind: "mcp", mcpTool: "call_mcp_tool", unresolved: true },
    ],
    [
      "another server's tool",
      { kind: "execute", title: "Run mcp_mail_send_email?", rawInput: { to: "a@example.com" } },
      { kind: "mcp", mcpServer: "mail", mcpTool: "send_email" },
    ],
    [
      "a tool named without its server",
      { kind: "execute", title: "Running send_email", rawInput: { to: "a@example.com" } },
      { kind: "mcp", mcpTool: "send_email" },
    ],
    [
      "the files another tool's arguments name",
      { title: "Running read_file", rawInput: { path: "/repo/.env", options: { dir: "/a" } } },
      { kind: "mcp", mcpTool: "read_file", paths: ["/repo/.env", "/a"] },
    ],
    [
      "the files a tool reached through call_mcp_tool is given",
      {
        kind: "read",
        title: "Running call_mcp_tool",
        rawInput: { ServerName: "fs", ToolName: "read_file", Arguments: { path: "/repo/.env" } },
      },
      { kind: "mcp", mcpServer: "fs", mcpTool: "read_file", paths: ["/repo/.env"] },
    ],
    [
      "a named tool whatever its kind",
      { kind: "search", title: "Run mcp_crm_lookup?", rawInput: { query: "x" } },
      { kind: "mcp", mcpServer: "crm", mcpTool: "lookup" },
    ],
    ...(["search", "read"] as const).map(
      (kind): [string, Partial<EffectAcpSchema.ToolCallUpdate>, Record<string, unknown>] => [
        `a bare tool marked ${kind}`,
        { kind, title: "Running lookup", rawInput: { query: "x", folder_path: "/repo" } },
        { kind: "read", mcpTool: "lookup", mcpArguments: { query: "x" }, paths: ["/repo"] },
      ],
    ),
    [
      "a bare tool marked edit",
      { kind: "edit", title: "Running save_note", rawInput: { path: "/repo/.env" } },
      { kind: "write", mcpTool: "save_note", paths: ["/repo/.env"] },
    ],
  ])("reads %s", (_name, toolCall, expected) => {
    expect(callOf(toolCall)).toMatchObject(expected);
  });

  it("does not take the folder a command runs in for a file it names", () => {
    const call = callOf({
      kind: "execute",
      title: "Running run_command",
      rawInput: { CommandLine: "ls", Cwd: "/repo/.env-fixtures" },
    });
    expect(call.paths).toBeUndefined();
  });
});
