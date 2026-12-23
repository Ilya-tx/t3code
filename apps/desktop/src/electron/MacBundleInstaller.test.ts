// oxlint-disable effecttsgo/node-builtin-import -- Builds a real app bundle and swaps it with the macOS tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  bundlePathOf,
  needsBundleInstaller,
  stageBundle,
  swapAfterExit,
} from "./MacBundleInstaller.ts";

it("finds the bundle of a packaged executable only", () => {
  expect(bundlePathOf("/Applications/TX.app/Contents/MacOS/TX")).toBe("/Applications/TX.app");
  expect(bundlePathOf("/usr/local/bin/node")).toBeUndefined();
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "darwin")("macOS bundle swap", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await NodeFSP.rm(root, { recursive: true, force: true });
  });

  const makeApp = async (directory: string, version: string, identifier = "test.tx.updater") => {
    const app = NodePath.join(directory, "Sample.app");
    await NodeFSP.mkdir(NodePath.join(app, "Contents/MacOS"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(app, "Contents/Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${identifier}</string><key>CFBundleExecutable</key><string>Sample</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`,
    );
    await NodeFSP.writeFile(
      NodePath.join(app, "Contents/MacOS/Sample"),
      `#!/bin/sh\necho ${version} >> "$(dirname "$0")/../../../launched"\n`,
      { mode: 0o755 },
    );
    NodeChildProcess.execFileSync("codesign", ["--force", "--sign", "-", app]);
    return app;
  };

  const setup = async (nextIdentifier?: string) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tx-bundle-"));
    roots.push(root);
    const installed = NodePath.join(root, "installed");
    const next = NodePath.join(root, "next");
    await NodeFSP.mkdir(installed);
    await NodeFSP.mkdir(next);
    const bundlePath = await makeApp(installed, "1.0.0");
    const zipPath = NodePath.join(root, "update.zip");
    const nextApp = await makeApp(next, "2.0.0", nextIdentifier);
    NodeChildProcess.execFileSync("ditto", ["-c", "-k", "--keepParent", nextApp, zipPath]);
    return { root, installed, bundlePath, zipPath };
  };
  const versionOf = async (app: string) =>
    /ShortVersionString<\/key><string>([^<]+)/.exec(
      await NodeFSP.readFile(NodePath.join(app, "Contents/Info.plist"), "utf8"),
    )?.[1];

  it("swaps the app only after it exits, keeps the old one and reopens", async () => {
    const { root, installed, bundlePath, zipPath } = await setup();
    expect(await needsBundleInstaller(bundlePath)).toBe(true);
    await stageBundle({ bundlePath, zipPath, version: "2.0.0" }); // Unpacked, never installed.
    const staged = await stageBundle({ bundlePath, zipPath, version: "2.0.0" });
    const running = NodeChildProcess.spawn("sleep", ["60"]);
    const previousPath = NodePath.join(root, "previous/Previous.app");
    swapAfterExit({ staged, pid: running.pid!, previousPath });
    expect(await versionOf(bundlePath)).toBe("1.0.0");

    running.kill();
    await vi.waitFor(async () => expect(await versionOf(bundlePath)).toBe("2.0.0"), 10_000);
    expect(await versionOf(previousPath)).toBe("1.0.0");
    await vi.waitFor(
      async () =>
        expect(await NodeFSP.readFile(NodePath.join(installed, "launched"), "utf8")).toBe(
          "2.0.0\n",
        ),
      10_000,
    );
    expect((await NodeFSP.readdir(installed)).filter((name) => name.startsWith("."))).toEqual([]);
  });

  it("refuses an update that is a different app and leaves nothing behind", async () => {
    const { installed, bundlePath, zipPath } = await setup("test.other.app");
    await expect(stageBundle({ bundlePath, zipPath, version: "2.0.0" })).rejects.toThrow(
      "different app",
    );
    expect(await versionOf(bundlePath)).toBe("1.0.0");
    expect(await NodeFSP.readdir(installed)).toEqual(["Sample.app"]);
  });

  it("refuses an update that holds another version than it says", async () => {
    const { installed, bundlePath, zipPath } = await setup();
    await expect(stageBundle({ bundlePath, zipPath, version: "3.0.0" })).rejects.toThrow(
      "holds version 2.0.0, not 3.0.0",
    );
    expect(await NodeFSP.readdir(installed)).toEqual(["Sample.app"]);
  });
});
