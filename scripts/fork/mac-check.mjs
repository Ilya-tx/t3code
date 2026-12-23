// mac-check.mjs <builds> <shots>: on a throwaway Mac, let a switch to TX fail and go back, then switch,
// then update TX from a local feed. Exits 1 when a saved sign-in or the new version is missing.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { chromium } from "playwright-core";

const [builds, shots] = process.argv.slice(2).map((entry) => NodePath.resolve(entry));
const [first, second] = ["26.12.90", "26.12.91"];
const home = NodeOS.homedir();
const here = import.meta.dirname;
NodeFS.mkdirSync(shots, { recursive: true });
const started = Date.now();
const say = (...parts) => console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s]`, ...parts);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failed = false;
const expect = (what, ok, detail = "") => {
  say(ok ? "PASS" : "FAIL", what, detail);
  failed ||= !ok;
};
let picture = 0;
const screen = (name) =>
  NodeChildProcess.spawnSync("screencapture", [
    "-x",
    NodePath.join(shots, `${++picture}-screen-${name}.png`),
  ]);
const dialogOpen = () => NodeChildProcess.spawnSync("pgrep", ["-x", "SecurityAgent"]).status === 0;
const debug = ["--args", "--remote-debugging-port=9333"];

/** The app's first window, once its page has loaded. */
async function connect(name, seconds = 90) {
  const end = Date.now() + seconds * 1000;
  let asked = false;
  while (Date.now() < end) {
    if (!asked && dialogOpen()) {
      asked = true;
      say("a macOS password dialog is open during", name);
      screen(`dialog-${name}`);
    }
    try {
      const browser = await chromium.connectOverCDP("http://127.0.0.1:9333", { timeout: 5000 });
      const page = browser
        .contexts()
        .flatMap((context) => context.pages())
        .find((candidate) => !candidate.url().startsWith("devtools"));
      if (page && (await page.evaluate(() => "desktopBridge" in window))) return { browser, page };
      await browser.close();
    } catch {}
    await sleep(1000);
  }
  screen(`no-window-${name}`);
  throw new Error(`${name}: no window after ${seconds}s`);
}

async function look(page, name) {
  await sleep(4000);
  await page
    .screenshot({ path: NodePath.join(shots, `${++picture}-page-${name}.png`) })
    .catch(() => {});
  screen(name);
}

const quit = (id) => {
  NodeChildProcess.spawnSync("osascript", ["-e", `tell application id "${id}" to quit`], {
    timeout: 30_000,
  });
};
const plist = (app, key) =>
  NodeChildProcess.execFileSync("plutil", ["-extract", key, "raw", `${app}/Contents/Info.plist`], {
    encoding: "utf8",
  }).trim();
const cli = (...args) =>
  NodeChildProcess.spawnSync(NodePath.join(home, ".t3/bin/t3"), args, {
    encoding: "utf8",
    timeout: 60_000,
  });

const signIn = (from) =>
  Promise.race([
    from.evaluate(() => window.desktopBridge.getConnectionCatalog()),
    sleep(20_000).then(() => "no answer in 20 s"),
  ]);
/** The list of chats is there, and no error page. */
async function works(page) {
  const text = await page.evaluate(() => document.body.innerText);
  return !text.includes("Something went wrong") && text.includes("check-project");
}

const oldApp = `/Applications/${NodeFS.readdirSync("/Applications").find((entry) => entry.startsWith("T3"))}`;
const newApp = "/Applications/TX.app";
// A real saved machine, as the app writes it: anything else would be replaced by an empty list.
const machine = {
  environmentId: "00000000-0000-4000-8000-000000000001",
  label: "Saved machine",
};
const secret = "saved-sign-in-of-the-check";
const savedMachines = JSON.stringify({
  schemaVersion: 1,
  targets: [{ _tag: "BearerConnectionTarget", ...machine, connectionId: "check" }],
  profiles: [
    {
      _tag: "BearerConnectionProfile",
      ...machine,
      connectionId: "check",
      httpBaseUrl: "http://127.0.0.1:9",
      wsBaseUrl: "ws://127.0.0.1:9",
    },
  ],
  credentials: [
    {
      connectionId: "check",
      credential: { _tag: "BearerConnectionCredential", token: secret },
    },
  ],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
  pinnedEnvironmentIds: [],
});
/** Whether the catalog still holds the saved machine and its key. Says what it holds otherwise. */
function holds(catalog) {
  try {
    const { targets, credentials } = JSON.parse(catalog);
    return (
      targets.some((target) => target.label === machine.label) &&
      credentials.some(({ credential }) => credential.token === secret)
    );
  } catch {
    return false;
  }
}

try {
  const oldVersion = plist(oldApp, "CFBundleShortVersionString");
  say("old app", oldApp, oldVersion);
  if (process.env.OLD_COMMIT) {
    const commit = NodeFS.readFileSync(`${oldApp}/Contents/Resources/app.asar`)
      .toString("latin1")
      .match(/"t3codeCommitHash":\s*"([0-9a-f]{12,40})"/)?.[1];
    if (
      oldVersion !== process.env.OLD_VERSION ||
      !commit ||
      !process.env.OLD_COMMIT.startsWith(commit)
    )
      throw new Error(`the old app is ${oldVersion} from ${commit}, not the one in use`);
    say("PASS old app is the one in use", commit);
  }
  NodeChildProcess.execFileSync("open", [oldApp, ...debug]);
  let { browser, page } = await connect("old");
  await look(page, "old");
  const saved = await page.evaluate(
    (text) => window.desktopBridge.setConnectionCatalog(text),
    savedMachines,
  );
  // The window reads it back itself, as on any other start.
  await page.reload();
  await look(page, "old-with-a-saved-machine");
  const written = await signIn(page);
  expect("old app saves a sign-in", saved === true && holds(written), String(written).slice(0, 80));
  await page.evaluate(() => window.desktopBridge.cliCommand?.install?.()).catch(() => {});
  const project = NodePath.join(home, "check-project");
  NodeFS.mkdirSync(project, { recursive: true });
  const added = cli("project", "add", project);
  say("project add:", (added.stdout || added.stderr || String(added.error)).trim().slice(0, 200));
  await browser.close();

  // Both versions of TX are built from this checkout, so its newest database step is theirs.
  const databaseStep = Math.max(
    ...NodeFS.readdirSync(NodePath.join(here, "../../apps/server/src/persistence/Migrations"))
      .map((name) => Number.parseInt(name, 10))
      .filter(Number.isInteger),
  );
  say("database step of TX:", databaseStep);
  const config = NodePath.join(home, "switch.json");
  NodeFS.writeFileSync(
    config,
    JSON.stringify({
      mac: {
        home: "~/.t3",
        version: first,
        step: databaseStep,
        backups: "~/switch-backups",
        settle: 5,
        patience: 120,
        old_app: oldApp,
        new_app: newApp,
        archive: NodePath.join(
          builds,
          `app-${first}`,
          `TX-${first}-${process.env.ARCH ?? "arm64"}.zip`,
        ),
        updater_cache: "~/Library/Caches/t3code-updater/pending",
        open_args: debug,
      },
    }),
  );
  const runSwitch = async (name, extra = {}) => {
    const swap = NodeChildProcess.spawn("python3", [NodePath.join(here, "tx_switch.py"), "go"], {
      env: { ...process.env, TX_SWITCH_CONFIG: config, ...extra },
      stdio: "inherit",
    });
    const swapped = new Promise((resolve) => swap.on("exit", resolve));
    const watch = setInterval(() => {
      if (dialogOpen()) {
        say("a macOS password dialog is open during", name);
        screen(`dialog-${name}`);
        clearInterval(watch);
      }
    }, 1000);
    const code = await swapped;
    clearInterval(watch);
    screen(`after-${name}`);
    return code;
  };
  // TX starts, a check is made to fail, and the old app has to come back by itself.
  const broken = await runSwitch("failed-switch", { TX_SWITCH_BREAK: "prove" });
  // TX has to answer first: any other reason to go back is a real failure.
  const backups = NodePath.join(home, "switch-backups");
  const log = NodeFS.readdirSync(backups)
    .map((entry) => NodePath.join(backups, entry, "switch.log"))
    .map((file) => (NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : ""))
    .join("");
  expect(
    "TX ran, then the planned failure sent it back",
    broken === 1 && log.includes("FAILED: rehearsed failure"),
    `exit ${broken}`,
  );
  expect(
    "the old app is back in its place",
    NodeFS.existsSync(oldApp) && !NodeFS.existsSync(newApp),
  );
  ({ browser, page } = await connect("back"));
  await look(page, "back");
  const kept = await signIn(page);
  expect("saved sign-in opens in the old app again", holds(kept), String(kept).slice(0, 80));
  expect(
    "the old app is the same version",
    plist(oldApp, "CFBundleShortVersionString") === oldVersion,
  );
  await browser.close();

  const code = await runSwitch("switch");
  expect("switch script", code === 0, `exit ${code}`);

  ({ browser, page } = await connect("tx"));
  await look(page, "tx");
  expect("window title", (await page.title()).includes("TX"), await page.title());
  expect("the TX window shows the project", await works(page));
  const read = await signIn(page);
  expect("saved sign-in opens in TX", holds(read), String(read).slice(0, 80));
  const tx = NodePath.join(home, ".local/bin/tx");
  expect(
    "tx command",
    NodeFS.existsSync(tx),
    NodeFS.existsSync(tx) ? NodeFS.readlinkSync(tx) : "missing",
  );

  const feed = NodePath.join(builds, `app-${second}`);
  const server = NodeHttp.createServer((request, response) => {
    const file = NodePath.join(feed, NodePath.basename(new URL(request.url, "http://x").pathname));
    say("feed", request.method, NodePath.basename(file), request.headers.range ?? "");
    if (!NodeFS.existsSync(file)) return response.writeHead(404).end();
    response.writeHead(200, { "content-length": NodeFS.statSync(file).size });
    if (request.method === "HEAD") return response.end();
    NodeFS.createReadStream(file).pipe(response);
  }).listen(3000);
  const state = () => page.evaluate(() => window.desktopBridge.getUpdateState());
  await page.evaluate(() => window.desktopBridge.checkForUpdate());
  let now;
  for (let i = 0; i < 60; i++) {
    now = await state();
    if (now.status === "available")
      await page.evaluate(() => window.desktopBridge.downloadUpdate());
    if (now.status === "downloaded" || now.status === "error") break;
    await sleep(1000);
  }
  say("update state", JSON.stringify(now).slice(0, 500));
  expect("update downloads", now.status === "downloaded");
  await look(page, "update-ready");
  await page.evaluate((v) => void window.desktopBridge.installUpdate(v), second).catch(() => {});
  await browser.close().catch(() => {});
  for (let i = 0; i < 60 && plist(newApp, "CFBundleShortVersionString") !== second; i++)
    await sleep(1000);
  expect("update installs", plist(newApp, "CFBundleShortVersionString") === second);
  let relaunched = false;
  for (let i = 0; i < 40 && !relaunched; i++) {
    relaunched =
      NodeChildProcess.spawnSync("pgrep", ["-f", `${newApp}/Contents/MacOS/`]).status === 0;
    await sleep(1000);
  }
  await sleep(10_000);
  expect("app starts again by itself", relaunched);
  if (dialogOpen()) say("a macOS password dialog is open after the update");
  screen("after-update");
  quit("io.github.ilya-tx.tx");
  await sleep(6000);
  NodeChildProcess.execFileSync("open", [newApp, ...debug]);
  ({ browser, page } = await connect("updated"));
  await look(page, "updated");
  const again = await signIn(page);
  expect("saved sign-in opens after the update", holds(again), String(again).slice(0, 80));
  await browser.close();
  server.close();
} catch (error) {
  screen("error");
  expect("run", false, String(error?.stack ?? error).slice(0, 800));
}
const logs = NodePath.join(home, ".t3/userdata/logs");
if (NodeFS.existsSync(logs)) NodeFS.cpSync(logs, NodePath.join(shots, "logs"), { recursive: true });
process.exit(failed ? 1 : 0);
