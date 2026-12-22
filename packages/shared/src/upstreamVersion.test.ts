import { expect, it } from "vite-plus/test";

import serverPackage from "../../../apps/server/package.json" with { type: "json" };
import { UPSTREAM_VERSION } from "./upstreamVersion.ts";

// Releases stamp their own number into the manifests only while building, so the source keeps the
// official one. When a merge raises it, raise the constant too.
it("matches the official version in the source", () => {
  expect(UPSTREAM_VERSION).toBe(serverPackage.version);
});
