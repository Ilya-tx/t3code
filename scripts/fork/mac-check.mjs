// mac-check.mjs <builds> <shots>: on a throwaway Mac, let a switch to TX fail and go back, then switch,
// then update TX from a local feed. Exits 1 when a chat, a saved sign-in or the new version is missing.
// Nobody answers when macOS asks who may use the key of the saved sign-ins, so the second switch
// gets the key in the state it has after the password and "Always Allow".
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { chromium } from "playwright-core";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted")
  throw new Error("Only for a throwaway Mac of GitHub: this changes the keychain and the apps.");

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
/** Ends the check. What the apps wrote down goes with the pictures. */
function finish() {
  const logs = NodePath.join(home, ".t3/userdata/logs");
  if (NodeFS.existsSync(logs))
    NodeFS.cpSync(logs, NodePath.join(shots, "logs"), { recursive: true });
  process.exit(failed ? 1 : 0);
}
// A page that never answers would otherwise hold the Mac until the job runs out.
setTimeout(() => {
  screen("too-slow");
  expect("done within 40 minutes", false);
  finish();
}, 40 * 60_000);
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
/** The numbers of an app's own processes. */
const processes = (app) =>
  NodeChildProcess.spawnSync("pgrep", ["-f", `${app}/Contents/MacOS/`], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean);
const running = (app) => processes(app).length > 0;
const plist = (app, key) =>
  NodeChildProcess.execFileSync("plutil", ["-extract", key, "raw", `${app}/Contents/Info.plist`], {
    encoding: "utf8",
  }).trim();
const cli = (...args) =>
  NodeChildProcess.spawnSync(NodePath.join(home, ".t3/bin/t3"), args, {
    encoding: "utf8",
    timeout: 60_000,
  });

const database = NodePath.join(home, ".t3/userdata/statev2.sqlite");
/** Rows of the database while an app has it open. */
function rows(sql) {
  const db = new NodeSqlite.DatabaseSync(database, { readOnly: true, timeout: 20_000 });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}
/** Every chat with its number of messages. */
const chats = () =>
  rows(`select t.title, count(m.thread_id) as messages from orchestration_v2_projection_threads t
        left join orchestration_v2_projection_messages m using (thread_id)
        where t.deleted_at is null group by t.thread_id order by t.title`)
    .map((row) => `${row.title}: ${row.messages}`)
    .join(", ");
/** 2 GB that no app looks at, so the switch handles a database as large as one in daily use. */
function fill() {
  const db = new NodeSqlite.DatabaseSync(database, { timeout: 20_000 });
  db.exec("pragma synchronous=off; create table check_filler(data blob)");
  const insert = db.prepare("insert into check_filler values (randomblob(1000000))");
  for (let i = 0; i < 2000; i++) insert.run();
  db.close();
}
/** The version that answers for this home, as the running server says it. */
async function answering() {
  try {
    const file = NodePath.join(home, ".t3/userdata/server-runtime.json");
    const { origin } = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    const text = await (await fetch(`${origin}/.well-known/t3/environment`)).text();
    return /"serverVersion":"([^"]+)"/.exec(text)?.[1] ?? "no version";
  } catch {
    return "no answer";
  }
}
const freeDisk = () => {
  const { bavail, bsize } = NodeFS.statfsSync(home);
  return bavail * bsize;
};
const gigabytes = (bytes) => `${(bytes / 1e9).toFixed(2)} GB`;

/** Runs macOS's keychain tool. It never waits for an answer on the screen. */
const security = (...args) => {
  const done = NodeChildProcess.spawnSync("security", args, { encoding: "utf8", timeout: 30_000 });
  if (done.status !== 0)
    throw new Error(`security ${args[0]}: ${(done.stderr || String(done.error)).trim()}`);
  return done.stdout + done.stderr;
};
const keychain = NodePath.join(home, "Library/Keychains/check.keychain-db");
const password = "check";
/** A keychain with a known password, where the apps keep their key from now on. */
function useOwnKeychain() {
  const before = [...security("list-keychains", "-d", "user").matchAll(/"([^"]+)"/g)];
  security("create-keychain", "-p", password, keychain);
  security("set-keychain-settings", keychain); // it never locks by itself
  security("unlock-keychain", "-p", password, keychain);
  security("list-keychains", "-d", "user", "-s", keychain, ...before.map((match) => match[1]));
  security("default-keychain", "-d", "user", "-s", keychain);
}
/** The signature macOS remembers for an app that no developer account signed. */
function codeHash(app) {
  const shown = NodeChildProcess.spawnSync("codesign", ["-dvvv", app], { encoding: "utf8" });
  const hash = /^CDHash=([0-9a-f]{40})$/m.exec(shown.stderr)?.[1];
  if (!hash) throw new Error(`no signature on ${app}: ${shown.stderr.slice(0, 300)}`);
  return hash;
}
const service = "t3code Safe Storage";
const keyAccount = () => {
  const found = security("find-generic-password", "-s", service, keychain);
  const account = /"acct"<blob>="([^"]+)"/.exec(found)?.[1];
  if (!account) throw new Error("the key has no account name");
  return account;
};
/** Takes the password question of macOS away. It can hold up a change of the key. */
const closeQuestion = () =>
  NodeChildProcess.spawnSync("sudo", ["-n", "pkill", "-x", "SecurityAgent"]);
/** A new key, as macOS would ask about the old one. What was locked with the old one is lost. */
function newKey() {
  const account = keyAccount();
  security("delete-generic-password", "-s", service, keychain);
  const key = NodeCrypto.randomBytes(16).toString("base64");
  security("add-generic-password", "-s", service, "-a", account, "-w", key, "-A", keychain);
}
/** The key as it is, for these signatures and no other, as after "Always Allow" for each of them. */
function allowAlways(apps) {
  const account = keyAccount();
  const allowed = ["apple-tool:", "apple:", ...apps.map((app) => `cdhash:${codeHash(app)}`)];
  security(
    "set-generic-password-partition-list",
    "-s",
    service,
    "-a",
    account,
    "-S",
    allowed.join(","),
    "-k",
    password,
    keychain,
  );
  say("the key now belongs to", account, allowed.join(" "));
}

const signIn = (from) =>
  Promise.race([
    from.evaluate(() => window.desktopBridge.getConnectionCatalog()),
    sleep(20_000).then(() => "no answer in 20 s"),
  ]);
/** The project and a chat are on the screen, and no error page. */
async function works(page) {
  let text = "";
  for (let i = 0; i < 20 && !text.includes("check-chat-1"); i++) {
    text = await page.evaluate(() => document.body.innerText);
    await sleep(1000);
  }
  return (
    ["check-project", "check-chat-1"].every((name) => text.includes(name)) &&
    !text.includes("Something went wrong")
  );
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
  useOwnKeychain();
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
  // No agent is installed here, so each chat keeps its message and an error.
  for (const title of ["check-chat-1", "check-chat-2"]) {
    const model = ["--provider", "claudeAgent", "--model", "claude-opus-5"];
    const chat = cli("thread", "start", project, "Keep this message.", "--title", title, ...model);
    say(title, (chat.stdout || chat.stderr || String(chat.error)).trim().slice(-200));
  }
  const unfinished = `select status from orchestration_v2_projection_runs
    where status in ('preparing', 'starting', 'running', 'waiting')`;
  for (let i = 0; i < 60 && rows(unfinished).length > 0; i++) await sleep(1000);
  const before = chats();
  expect(
    "two chats to keep",
    /^check-chat-1: [1-9]\d*, check-chat-2: [1-9]\d*$/.test(before),
    before,
  );
  fill();
  say("database:", gigabytes(NodeFS.statSync(database).size));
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
    const swap = NodeChildProcess.spawn(
      "/usr/bin/python3",
      [NodePath.join(here, "tx_switch.py"), "go"],
      {
        env: { ...process.env, TX_SWITCH_CONFIG: config, ...extra },
        stdio: "inherit",
      },
    );
    const swapped = new Promise((resolve) => swap.on("exit", resolve));
    const free = freeDisk();
    let least = free;
    const disk = setInterval(() => {
      least = Math.min(least, freeDisk());
    }, 100);
    const watch = setInterval(() => {
      if (dialogOpen()) {
        say("a macOS password dialog is open during", name);
        screen(`dialog-${name}`);
        clearInterval(watch);
      }
    }, 1000);
    const code = await swapped;
    clearInterval(watch);
    clearInterval(disk);
    // As room() in tx_switch.py counts it: the program, a quarter of the chats, the reserve. Then its margin.
    const needs = 1.2e9 + NodeFS.statSync(database).size / 4;
    expect(
      `${name} fits in the room it asks for`,
      free - least < needs + 2.8e9,
      `${gigabytes(free - least)} at the most, ${gigabytes(needs)} without the margin; ${gigabytes(free - freeDisk())} after it`,
    );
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
  expect("the way back says what to click", log.includes("click Deny: TX closes anyway"));
  expect(
    "the old app is back in its place",
    NodeFS.existsSync(oldApp) && !NodeFS.existsSync(newApp),
  );
  ({ browser, page } = await connect("back"));
  await look(page, "back");
  const kept = await signIn(page);
  expect("saved sign-in opens in the old app again", holds(kept), String(kept).slice(0, 80));
  expect("the old app has its chats", chats() === before, chats());
  expect(
    "the old app is the same version",
    plist(oldApp, "CFBundleShortVersionString") === oldVersion,
  );
  await browser.close();

  // From here somebody has typed the password and chosen "Always Allow".
  quit("com.t3tools.t3code");
  await sleep(6000);
  const unpacked = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tx-check-"));
  const zip = `TX-${first}-${process.env.ARCH ?? "arm64"}.zip`;
  const packed = NodePath.join(builds, `app-${first}`, zip);
  NodeChildProcess.execFileSync("ditto", ["-x", "-k", packed, unpacked]);
  closeQuestion();
  newKey();
  allowAlways([oldApp, NodePath.join(unpacked, "TX.app")]);
  NodeFS.rmSync(unpacked, { recursive: true });
  NodeFS.rmSync(NodePath.join(home, ".t3/userdata/connection-catalog.json"), { force: true });
  NodeChildProcess.execFileSync("open", [oldApp, ...debug]);
  ({ browser, page } = await connect("old-allowed"));
  await sleep(4000);
  await page.evaluate((text) => window.desktopBridge.setConnectionCatalog(text), savedMachines);
  await page.reload();
  await look(page, "old-allowed");
  const allowed = await signIn(page);
  expect(
    "the old app saves a sign-in with the new key",
    holds(allowed),
    String(allowed).slice(0, 80),
  );
  await browser.close();

  const code = await runSwitch("switch");
  expect("switch script", code === 0, `exit ${code}`);

  ({ browser, page } = await connect("tx"));
  await look(page, "tx");
  expect("window title", (await page.title()).includes("TX"), await page.title());
  expect("the TX window shows the project and a chat", await works(page));
  const read = await signIn(page);
  expect("saved sign-in opens in TX", holds(read), String(read).slice(0, 80));
  expect("TX has the chats", chats() === before, chats());
  expect("TX answers with its version", (await answering()) === first, await answering());
  const tx = NodePath.join(home, ".local/bin/tx");
  expect(
    "tx command",
    NodeFS.existsSync(tx),
    NodeFS.existsSync(tx) ? NodeFS.readlinkSync(tx) : "missing",
  );

  // On GitHub's machines the builds point at the releases of this repository. This start points at the feed.
  await browser.close();
  quit(plist(newApp, "CFBundleIdentifier"));
  for (let i = 0; i < 20 && running(newApp); i++) await sleep(1000);
  NodeChildProcess.spawnSync("pkill", ["-9", "-f", `${newApp}/Contents/`]); // a question of macOS can hold it
  await sleep(6000);
  const feed = NodePath.join(builds, `app-${second}`);
  const server = NodeHttp.createServer((request, response) => {
    const file = NodePath.join(feed, NodePath.basename(new URL(request.url, "http://x").pathname));
    const range = request.headers.range ?? "";
    say("feed", request.method, NodePath.basename(file), range);
    if (!NodeFS.existsSync(file)) return response.writeHead(404).end();
    const { size } = NodeFS.statSync(file);
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range) ?? [];
    const start = Number(from ?? 0);
    const end = to ? Math.min(Number(to), size - 1) : size - 1;
    response.writeHead(from ? 206 : 200, {
      "content-length": end - start + 1,
      ...(from ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
    });
    if (request.method === "HEAD") return response.end();
    NodeFS.createReadStream(file, { start, end }).pipe(response);
  }).listen(3000);
  const local = ["MOCK_UPDATES=true", "MOCK_UPDATE_SERVER_PORT=3000"];
  NodeChildProcess.execFileSync("open", [
    ...local.flatMap((entry) => ["--env", `T3CODE_DESKTOP_${entry}`]),
    newApp,
    ...debug,
  ]);
  ({ browser, page } = await connect("update"));
  const state = () => page.evaluate(() => window.desktopBridge.getUpdateState());
  await page.evaluate(() => window.desktopBridge.checkForUpdate());
  let now;
  for (let i = 0; i < 180; i++) {
    now = await state();
    if (now.status === "available")
      await page.evaluate(() => window.desktopBridge.downloadUpdate());
    if (now.status === "downloaded" || now.status === "error") break;
    await sleep(1000);
  }
  say("update state", JSON.stringify(now).slice(0, 500));
  expect("update downloads", now.status === "downloaded");
  await look(page, "update-ready");
  const earlier = processes(newApp);
  await page.evaluate((v) => void window.desktopBridge.installUpdate(v), second).catch(() => {});
  await browser.close().catch(() => {});
  const installed = () => {
    try {
      return plist(newApp, "CFBundleShortVersionString");
    } catch {
      return "none"; // between the old app and the new one
    }
  };
  for (let i = 0; i < 60 && installed() !== second; i++) await sleep(1000);
  expect("update installs", installed() === second, installed());
  // The new version answers, or at least a new process waits for the password.
  const again = () => dialogOpen() && processes(newApp).some((id) => !earlier.includes(id));
  let answer = "";
  for (let i = 0; i < 90 && answer !== second; i++) {
    answer = await answering();
    await sleep(1000);
  }
  const relaunched = installed() === second && (answer === second || again());
  expect("app starts again by itself", relaunched, answer);
  await sleep(10_000);
  screen("after-update");
  // The update has a signature that macOS does not know yet, so it may ask again. This is the answer.
  say("macOS asks for the password after the update:", dialogOpen() ? "yes" : "no");
  NodeChildProcess.spawnSync("pkill", ["-9", "-f", `${newApp}/Contents/`]);
  closeQuestion();
  allowAlways([newApp]);
  await sleep(6000);
  NodeChildProcess.execFileSync("open", [newApp, ...debug]);
  ({ browser, page } = await connect("updated"));
  await look(page, "updated");
  const still = await signIn(page);
  expect("saved sign-in opens after the update", holds(still), String(still).slice(0, 80));
  expect("the new version runs", (await answering()) === second, await answering());
  expect("the chats are there after the update", chats() === before, chats());
  expect("the updated window shows the project and a chat", await works(page));
  await browser.close();
  server.close();
} catch (error) {
  screen("error");
  expect("run", false, String(error?.stack ?? error).slice(0, 800));
}
finish();
