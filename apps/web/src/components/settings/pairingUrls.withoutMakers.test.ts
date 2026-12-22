import { expect, it } from "vite-plus/test";

import { resolveHostedPairingUrl } from "./pairingUrls";

it("pairs with this machine directly when there is no hosted app", () => {
  expect(resolveHostedPairingUrl("https://host.example.com", "PAIRCODE", false)).toBeNull();
});
