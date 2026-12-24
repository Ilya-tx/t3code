// oxlint-disable effecttsgo/node-builtin-import -- Reads the translation files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { FILE_PATCHES } from "./brand.ts";
import { brandPlugins, renameModule, splitModule } from "./plugin.ts";
import { findLeftovers, messageKey, renameDeep, renameText, renameTranslations } from "./rename.ts";

const translationPath = (language: string, app = "web") =>
  NodePath.join(import.meta.dirname, `../../apps/${app}/src/i18n/translations/${language}.json`);
const translations = (language: string, app = "web") =>
  NodeFS.readFileSync(translationPath(language, app), "utf8");

/** What a bundler makes of a module: both plugins, one after the other. */
const bundled = (path: string, source: string) =>
  brandPlugins().reduce(
    (code, plugin) => plugin.transform.handler(code, path)?.code ?? code,
    source,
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

it("renames text in a compiled module, never its code", () => {
  // The React compiler names its variables T0, T1, T2, T3.
  const compiled = (name: string) => `let T3; const é = "é"; // ${name} is on
if ($[3] !== T3) { t1 = jsx(T3, { ...T3 , children: ["Restart ${name} and retry.", \`${name} runs \${T3 , T3 } now\`] }); }
[T3, T2]; T3.displayName = 'In ${name}, too'; t2 = T3 ? T3 : T3!; /The ${name} server stopped/i;
export { T3 };`;
  for (const path of ["/x/apps/web/src/a.tsx", "/x/apps/web/src/a.ts"]) {
    expect(renameModule(path, compiled("T3"))).toBe(compiled("TX"));
  }
  expect(renameModule("/x/a.tsx", "<p title='T3 is on'>Restart T3 now</p>")).toBe(
    "<p title='TX is on'>Restart TX now</p>",
  );
  expect(() => renameModule("/x/a.ts", "'T3 Code' = (")).toThrow("cannot read /x/a.ts");
});

it("reads a module without a script ending as code, and stops when it cannot", () => {
  for (const id of ["virtual:x", "\0virtual:x", "/x/a.vue", "/x/data.json"]) {
    expect(bundled(id, 'f(T3, "T3 is on");')).toBe('f(T3, "TX is on");');
    expect(() => bundled(id, "T3 is on, and this is no code")).toThrow("cannot read");
  }
  expect(() => bundled("/x/a.css", ".T3 { content: 'T3 is on' }")).toThrow("cannot read");
});

it("renames a page and a JSON file, never a script or a key in them", () => {
  const page = (name: string) => `<p>${name} is on</p><script>f(T3)</script>`;
  expect(bundled("/x/a.html", page("T3"))).toBe(page("TX"));
  expect(() => bundled("/x/a.html", "<script>f('T3 is on')</script>")).toThrow("changed its code");
  expect(bundled("/x/package.json", '{ "t3": 1, "productName": "T3 Code" }')).toBe(
    '{ "t3": 1, "productName": "TX" }',
  );
  expect(() => bundled("/x/a.json", '{ "T3 Code": 1 }')).toThrow("changed its keys");
});

it("tells the code of a module from its text", () => {
  const parts = splitModule("/x/a.ts", "f(T3, 'T3 is on'); // T3, too\n");
  expect(parts).toEqual(["f(T3, ", "'T3 is on'", "); ", "// T3, too", "\n"]);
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
    const after = JSON.parse(bundled(translationPath(language, app), source));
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

it("finds the line of every patch in the source", () => {
  const files = new Map<string, string>();
  for (const { file, from, to } of FILE_PATCHES) {
    const path = NodePath.join(import.meta.dirname, "../..", file);
    const source = files.get(file) ?? NodeFS.readFileSync(path, "utf8");
    expect(source, file).toContain(from);
    files.set(
      file,
      source.replace(from, () => to),
    );
  }
});

it("renames a version line and keeps the label of a linked machine", () => {
  expect(renameText("`Managed by T3 Code · v${version}.`")).toBe("`Managed by TX · v${version}.`");
  expect(renameText("Géré par T3 Code · v")).toBe("Géré par TX · v");
  expect(renameText('"T3 Code · "')).toBe('"T3 Code · "');
  expect(renameText("Revoke T3 Code · … there")).toBe("Revoke T3 Code · … there");
});

it("fails the build when a patched line changed upstream", () => {
  const [source] = brandPlugins();
  expect(() =>
    source!.transform.handler("something else", "/x/apps/desktop/src/app/DesktopEnvironment.ts"),
  ).toThrow("no longer contains");
});
