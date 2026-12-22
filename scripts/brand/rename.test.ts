import { describe, expect, it } from "vite-plus/test";

import { brandPlugins } from "./plugin.ts";
import { findLeftovers, renameDeep, renameText } from "./rename.ts";

describe("renameText", () => {
  it.each([
    ["Quit T3 Code?", "Quit TX?"],
    ["T3-Code-1.0.0.zip", "TX-1.0.0.zip"],
    ["T3 Codes Server", "TXs Server"],
    ["Open in T3's browser", "Open in TX's browser"],
    ["Searches T3 threads", "Searches TX threads"],
  ])("%s", (from, to) => {
    expect(renameText(from)).toBe(to);
  });

  it.each([
    "T3Code",
    "com.t3tools.T3Code",
    "https://github.com/pingdotgg/t3code",
    "T3 Connect",
    "T3 Tools",
    "T3CODE_HOME",
    "TX is based on T3 Code",
    "Sign in to T3 Code for GitHub",
    "T3 Code · Studio",
    "# Written by T3 Code",
  ])("keeps %s", (text) => {
    expect(renameText(text)).toBe(text);
  });
});

it("renames values and never keys", () => {
  expect(renameDeep({ "T3 Code": ["T3 Code"], n: 1 })).toEqual({ "T3 Code": ["TX"], n: 1 });
});

it("reports what still shows the upstream name", () => {
  expect(findLeftovers('x="Welcome to T3 Code. TX is based on T3 Code."')).toMatchObject([
    { segment: "WelcometoT3Code.TXisbasedon" },
  ]);
});

it("fails the build when a patched line changed upstream", () => {
  const [source] = brandPlugins();
  expect(() =>
    source!.transform.handler("something else", "/x/apps/desktop/src/app/DesktopEnvironment.ts"),
  ).toThrow("no longer contains");
});
