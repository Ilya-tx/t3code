import { describe, expect, it } from "vite-plus/test";

import { codexGuardCall } from "./codexGuardCall.ts";

const PATCH = `*** Begin Patch
*** Add File: src/new.ts
+const a = "*** Add File: no.ts";
*** Update File: src/old.ts
*** Move to: lib/moved.ts
@@
-x
+y
*** Delete File: gone.ts
*** End Patch`;

describe("codexGuardCall", () => {
  it.each([
    [
      "Bash",
      { command: "cat a/b.ts > ~/out.txt" },
      {
        kind: "command",
        command: "cat a/b.ts > ~/out.txt",
        writePaths: ["~/out.txt"],
      },
    ],
    [
      "Bash",
      { command: `apply_patch <<'EOF'\n${PATCH}\nEOF` },
      { kind: "command", writePaths: ["src/new.ts", "src/old.ts", "lib/moved.ts", "gone.ts"] },
    ],
    [
      "apply_patch",
      { command: PATCH },
      { kind: "write", writePaths: ["src/new.ts", "src/old.ts", "lib/moved.ts", "gone.ts"] },
    ],
    ["apply_patch", {}, { kind: "write", writePaths: [] }],
    ["view_image", { path: "/repo/a.png" }, { kind: "read", paths: ["/repo/a.png"] }],
    ["spawn_agent", { message: "x" }, { kind: "other" }],
    [
      "mcp__t3_code__t3_thread_send",
      { message: "hi" },
      {
        kind: "mcp",
        mcpServer: "t3-code",
        mcpTool: "t3_thread_send",
        mcpArguments: { message: "hi" },
      },
    ],
    ["mcp__t3_code_direct__spawn", {}, { kind: "mcp", mcpServer: "t3-code", mcpTool: "spawn" }],
    [
      "mcp__other_mail__send",
      {},
      { kind: "mcp", mcpServer: "other_mail", mcpTool: "send", mcpArguments: {} },
    ],
  ])("reads %s", (tool_name, tool_input, expected) => {
    expect(codexGuardCall({ tool_name, tool_input, cwd: "/repo" }, ["t3-code"])).toMatchObject({
      tool: tool_name,
      cwd: "/repo",
      raw: tool_input,
      ...expected,
    });
  });

  it.each([
    [
      "names its target",
      { name: "t3_thread_send", arguments: { message: "hi" } },
      { mcpServer: "t3-code", mcpTool: "t3_thread_send", raw: { message: "hi" } },
    ],
    ["names none", { arguments: {} }, { mcpTool: "tool_call", unresolved: true }],
  ])("reads a wrapped MCP call that %s", (_name, tool_input, expected) => {
    expect(
      codexGuardCall({ tool_name: "mcp__t3_code__tool_call", tool_input, cwd: "/repo" }, [
        "t3-code",
      ]),
    ).toMatchObject({ kind: "mcp", ...expected });
  });
});
