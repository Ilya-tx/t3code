// oxlint-disable effecttsgo/node-builtin-import -- Runs macOS tools and a detached helper that outlives the app.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

/**
 * Certificate in the login keychain that locally installed builds are signed with. macOS ties
 * permissions such as the microphone and screen recording to the signature, so signing every
 * update with one certificate keeps them. Without it, updates install with their ad-hoc signature.
 */
const LOCAL_SIGNING_IDENTITY = "TX Local Signing";

/** Waits for the app to exit, swaps the bundles, keeps the old one, and opens the app again. */
const SWAP_SCRIPT = `
pid=$1 app=$2 staged=$3 previous=$4 work=$5
mkdir -p "$(dirname "$previous")"
exec >>"$previous.log" 2>&1
i=0
while kill -0 "$pid" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -gt 600 ]; then echo "The app did not exit; nothing was changed."; rm -rf "$work"; exit 1; fi
  sleep 0.2
done
rm -rf "$previous"
if ! mv "$app" "$previous"; then echo "Could not move the old app."; rm -rf "$work"; open "$app"; exit 1; fi
if ! mv "$staged" "$app"; then echo "Could not place the new app; restoring."; mv "$previous" "$app"; fi
rm -rf "$work"
open "$app"
`;

/** `/Applications/TX.app` for an executable inside it, or undefined outside a bundle. */
export function bundlePathOf(execPath: string): string | undefined {
  const match = /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath);
  return match?.[1];
}

/**
 * Squirrel only replaces an app whose signature satisfies the running app's requirement. Apple
 * signs builds that name a team; an ad-hoc or self-signed build has none and never satisfies it.
 */
export async function needsBundleInstaller(bundlePath: string): Promise<boolean> {
  try {
    const { stderr } = await execFile("/usr/bin/codesign", ["-dv", bundlePath]);
    return !/^TeamIdentifier=(?!not set)/m.test(stderr);
  } catch {
    return true; // Unsigned.
  }
}

async function readInfo(bundlePath: string, key: string): Promise<string> {
  const { stdout } = await execFile("/usr/bin/plutil", [
    "-extract",
    key,
    "raw",
    NodePath.join(bundlePath, "Contents/Info.plist"),
  ]);
  return stdout.trim();
}

async function signLocally(bundlePath: string): Promise<boolean> {
  try {
    await execFile("/usr/bin/codesign", [
      "--force",
      "--deep",
      "--preserve-metadata=entitlements,flags",
      "--sign",
      LOCAL_SIGNING_IDENTITY,
      bundlePath,
    ]);
    return true;
  } catch {
    return false;
  }
}

export interface StagedBundle {
  readonly bundlePath: string;
  readonly stagedPath: string;
  readonly workDirectory: string;
  readonly signed: boolean;
}

const WORK_PREFIX = ".tx-update-";

/** Unpacks a downloaded, checksum-verified update beside the app, so the swap is two renames. */
export async function stageBundle(input: {
  readonly bundlePath: string;
  readonly zipPath: string;
  readonly version: string;
}): Promise<StagedBundle> {
  const directory = NodePath.dirname(input.bundlePath);
  // An update that was unpacked but never installed is a whole app nobody uses.
  for (const name of await NodeFSP.readdir(directory)) {
    if (!name.startsWith(WORK_PREFIX)) continue;
    await NodeFSP.rm(NodePath.join(directory, name), { recursive: true, force: true });
  }
  const workDirectory = await NodeFSP.mkdtemp(NodePath.join(directory, WORK_PREFIX));
  try {
    await execFile("/usr/bin/ditto", ["-x", "-k", input.zipPath, workDirectory]);
    const bundles = (await NodeFSP.readdir(workDirectory)).filter((name) => name.endsWith(".app"));
    if (bundles.length !== 1) throw new Error("The update does not contain exactly one app.");
    const stagedPath = NodePath.join(workDirectory, bundles[0]!);
    const [current, next] = await Promise.all([
      readInfo(input.bundlePath, "CFBundleIdentifier"),
      readInfo(stagedPath, "CFBundleIdentifier"),
    ]);
    if (current !== next) throw new Error(`The update is a different app (${next}).`);
    const version = await readInfo(stagedPath, "CFBundleShortVersionString");
    if (version !== input.version) {
      throw new Error(`The update holds version ${version}, not ${input.version}.`);
    }
    await execFile("/usr/bin/xattr", ["-dr", "com.apple.quarantine", stagedPath]).catch(() => {});
    const signed = await signLocally(stagedPath);
    await execFile("/usr/bin/codesign", ["--verify", "--deep", stagedPath]);
    return { bundlePath: input.bundlePath, stagedPath, workDirectory, signed };
  } catch (cause) {
    await NodeFSP.rm(workDirectory, { recursive: true, force: true });
    throw cause;
  }
}

/** Starts the helper that swaps the app once `pid` exits. The old app stays at `previousPath`. */
export function swapAfterExit(input: {
  readonly staged: StagedBundle;
  readonly pid: number;
  readonly previousPath: string;
}): void {
  const child = NodeChildProcess.spawn(
    "/bin/sh",
    [
      "-c",
      SWAP_SCRIPT,
      "tx-update",
      String(input.pid),
      input.staged.bundlePath,
      input.staged.stagedPath,
      input.previousPath,
      input.staged.workDirectory,
    ],
    {
      detached: true,
      stdio: "ignore",
      cwd: "/",
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME },
    },
  );
  child.unref();
}
