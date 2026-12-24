// oxlint-disable effecttsgo/node-builtin-import -- Reads the translation files.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import { brandPlugins } from "./plugin.ts";
import { findLeftovers, messageKey, renameDeep, renameText, renameTranslations } from "./rename.ts";

const translations = (language: string, app = "web") =>
  NodeFS.readFileSync(
    new URL(`../../apps/${app}/src/i18n/translations/${language}.json`, import.meta.url),
    "utf8",
  );

describe("renameText", () => {
  it.each([
    ["Quit T3 Code?", "Quit TX?"],
    ["T3-Code-1.0.0.zip", "TX-1.0.0.zip"],
    ["T3 Codes Server", "TXs Server"],
    ["Open in T3's browser", "Open in TX's browser"],
    ["Searches T3 threads", "Searches TX threads"],
    ["T3 sends it again.", "TX sends it again."],
    ["Search\\nSearching\\nSearched\\nT3 tools", "Search\\nSearching\\nSearched\\nTX tools"],
    ["runs T3 as a service", "runs TX as a service"],
    ["Turn this on from T3 on ", "Turn this on from TX on "],
    ["turn it on in T3.", "turn it on in TX."],
    [
      "The process is not a child of the T3 Server.",
      "The process is not a child of the TX Server.",
    ],
    ["T3’s guard, so T3 did not start", "TX’s guard, so TX did not start"],
    ["`T3 ${verb} it`", "`TX ${verb} it`"],
  ])("%s", (from, to) => {
    expect(renameText(from)).toBe(to);
  });

  it.each([
    "T3Code",
    "com.t3tools.T3Code",
    "https://github.com/pingdotgg/t3code",
    "T3 Connect",
    "T3 Tools",
    "Feedback for the T3 team",
    "your T3 account",
    "Wrote T3 feedback",
    "Add-Type -Namespace T3 -Name Env",
    "[T3.Env]::SendMessageTimeout",
    "{ T3: { ...t3, workflow } }",
    "function f<T1, T2, T3 extends T2>",
    "http://t3/",
    "const { workflow, step } = T3;\n",
    "let T3 of list",
    "export{xB as f43c,T3 as f43f,es as f448}",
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

it("renames a translation where its English text names this app", () => {
  const english = {
    a: ["T3 stops ", ["x"]],
    b: "The T3 team",
    c: "Sign in to T3 Connect",
    d: "Hi",
  };
  const german = {
    a: [["x"], " stoppt T3-Aufgaben, siehe `t3 up`"],
    b: "Das T3-Team",
    c: "Bei T3 Connect anmelden",
    d: "Hallo",
  };
  expect(JSON.parse(renameTranslations(JSON.stringify(german), JSON.stringify(english)))).toEqual({
    ...german,
    a: [["x"], " stoppt TX-Aufgaben, siehe `t3 up`"],
  });
});

it.each(["web", "desktop", "mobile"])("keeps the makers' name in every language of %s", (app) => {
  const english = translations("en", app);
  const kept = Object.entries(JSON.parse(english) as Record<string, unknown>).filter(([, text]) =>
    /\bT3\b/.test(renameText(JSON.stringify(text))),
  );
  expect(kept.length).toBeGreaterThan(0);
  const names = (entry: unknown) =>
    JSON.stringify(entry)
      .replaceAll("T3 Code", "")
      .match(/\bT3\b/g) ?? [];
  for (const language of ["de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"]) {
    const source = translations(language, app);
    const before = JSON.parse(source);
    const after = JSON.parse(renameTranslations(source, english));
    for (const [key] of kept) {
      expect(names(after[key]), `${language}: ${JSON.stringify(after[key])}`).toEqual(
        names(before[key]),
      );
    }
  }
});

it("lists a renamed translation under the key of the English text as built", () => {
  const key = messageKey("T3 process");
  expect(JSON.parse(translations("en"))[key]).toBe("T3 process");
  const german = JSON.parse(renameTranslations(translations("de"), translations("en")));
  expect(german[messageKey("TX process")]).toBe("TX-Prozess");
  expect(german[key]).toBe("TX-Prozess");
});

it("reports what still shows the upstream name", () => {
  expect(findLeftovers('x="Welcome to T3 Code. TX is based on T3 Code."')).toMatchObject([
    { segment: "WelcometoT3Code.TXisbasedon" },
  ]);
  expect(findLeftovers('x="Restart T3 and retry."')).toHaveLength(1);
});

it("fails the build when a patched line changed upstream", () => {
  const [source] = brandPlugins();
  expect(() =>
    source!.transform.handler("something else", "/x/apps/desktop/src/app/DesktopEnvironment.ts"),
  ).toThrow("no longer contains");
});
