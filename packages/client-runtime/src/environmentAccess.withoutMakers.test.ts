import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { expect, it } from "vite-plus/test";

import { resolveHostedPairingUrl } from "./environmentAccess.ts";

it("pairs with this machine directly when there is no hosted app", () => {
  const pair = (hostedAppUrl: string) =>
    resolveHostedPairingUrl("https://host.example.com", "PAIRCODE", hostedAppUrl, false);
  expect(pair(DEFAULT_HOSTED_APP_URL)).toBeNull();
  expect(pair("https://app.example.com")).toContain("https://app.example.com/pair");
});
