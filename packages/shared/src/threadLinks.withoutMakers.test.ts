import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_HOSTED_APP_URL } from "./connectAuth.ts";
import { buildNewThreadLink, promptLinkAppPath } from "./promptLinks.ts";
import { hostedThreadLink, parseThreadLinkHref } from "./threadLinks.ts";

const ref = (threadId: string) => ({
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make(threadId),
});

const copied = (threadId: string) => hostedThreadLink(ref(threadId), DEFAULT_HOSTED_APP_URL, false);

describe("links in a build without the makers' services", () => {
  it("copies a chat as a link this app opens", () => {
    const link = copied("mcp:launch:1");
    expect(link).toBe("t3-thread://v2/env-1/mcp:launch:1");
    expect(parseThreadLinkHref(link)).toMatchObject(ref("mcp:launch:1"));
  });

  it("keeps ids a chat link cannot hold readable", () => {
    for (const id of ["a b", "a(b)"]) {
      expect(parseThreadLinkHref(copied(id))).toMatchObject(ref(id));
    }
  });

  it("links to a server of your own when one is given", () => {
    expect(hostedThreadLink(ref("a"), "https://box.example", false)).toBe(
      "https://box.example/threads/env-1/a",
    );
  });

  it("still opens links made by the official app", () => {
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env-1/a")).toMatchObject(ref("a"));
    expect(promptLinkAppPath("https://app.t3.codes/new?prompt=hi")).toBe("/new?prompt=hi");
  });

  it("makes new-chat links that open the desktop app", () => {
    const link = buildNewThreadLink({ prompt: "say hi" }, false);
    expect(link).toBe("t3code://new?prompt=say+hi");
    expect(promptLinkAppPath(link)).toBe("/new?prompt=say+hi");
  });
});
