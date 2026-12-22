import { assert, describe, it } from "@effect/vitest";

import { scrubSecrets } from "./SecretScrubber.ts";

describe("scrubSecrets", () => {
  it("redacts named secrets however they are written", () => {
    for (const text of [
      "DB_PASSWORD=hunter2",
      "password=hunter2",
      "--api-key='hunter2 x'",
      '{"password": "hunter2"}',
      '{\\"clientSecret\\":\\"hunter2\\"}',
      "access_token: 'hunter2'",
      String.raw`{"token":"a\"b hunter2"}`,
      String.raw`TOKEN="a\"b hunter2"`,
    ]) {
      assert.notInclude(scrubSecrets(text), "hunter2", text);
      assert.include(scrubSecrets(text), "[redacted]", text);
    }
  });

  it("leaves talk about secrets alone, and is stable when run twice", () => {
    for (const text of ["the token: a word", "password=$PASSWORD", "tokens: 12000"]) {
      assert.strictEqual(scrubSecrets(text), text);
    }
    const once = scrubSecrets('{"apiKey":"abc"} secret=abc');
    assert.strictEqual(scrubSecrets(once), once);
  });
});
