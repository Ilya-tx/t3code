import { expect, it } from "vite-plus/test";

import { withoutMakersAddresses } from "./makersAddresses.ts";

it("leaves out saved tunnel addresses of the makers and nothing else", () => {
  const own = ["http://127.0.0.1:3774", "https://box.example.com", "https://nott3.codes"];
  expect(withoutMakersAddresses(["https://a1b2.t3coderelay.com", ...own], false)).toEqual(own);
});
