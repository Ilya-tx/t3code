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
      'password: "a\\\nhunter2"',
      String.raw`password: "hunter2\"`,
      String.raw`{"command":"TOKEN=\"a hunter2\" run"}`,
      String.raw`{\"token\":\"a\\\"b hunter2\"}`,
      String.raw`{\\\"token\\\":\\\"hunter2\\\"}`,
      "password: hunter2secret",
      "api_key: hunter2secret",
      "X-API-Key: hunter2secret",
      "X-Auth-Token: hunter2secret",
      '{"Authorization": "Basic dXNlcjpodW50ZXIy"}',
      '{"Authorization": "Token hunter2secret"}',
      "API_KEY = hunter2secret",
      "curl --api-key=hunter2secret https://example.com",
      "tool --private-key=hunter2secret",
      "https://api.example.com/v1?api-key=hunter2secret",
      "https://s3.amazonaws.com/b/k?X-Amz-Signature=hunter2secret",
      String.raw`{"url":"https:\/\/admin:hunter2secret@db.internal\/app"}`,
      "1.https://admin:hunter2@db.internal/app",
      "password: hunter2",
      '{"api_key":"hunter2secret_cut_at_4096',
      'API_KEY="hunter2secret_cut_at_4096',
    ]) {
      const scrubbed = scrubSecrets(text);
      assert.notInclude(scrubbed, "hunter2", text);
      assert.notInclude(scrubbed, "dXNlcjpodW50ZXIy", text);
      assert.include(scrubbed, "[redacted]", text);
      assert.strictEqual(scrubSecrets(scrubbed), scrubbed, text);
    }
  });

  it("hides private paths, also behind file://", () => {
    assert.strictEqual(scrubSecrets("cat /home/kim/.ssh/id_rsa"), "cat [redacted]");
    assert.strictEqual(scrubSecrets("ssh -i/home/kim/.ssh/id_rsa x"), "ssh -i[redacted] x");
    assert.strictEqual(scrubSecrets("ssh -i~/.ssh/id_rsa x"), "ssh -i[redacted] x");
    assert.strictEqual(scrubSecrets("file:///home/kim/.ssh/id_rsa"), "file://[redacted]");
    assert.strictEqual(scrubSecrets("file:///home/kim/.aws/credentials"), "file://[redacted]");
  });

  it("stays fast on long text", () => {
    for (const part of ["/a", "a.", "a-", "//", "a:", "token:", "password: a", "https://a"]) {
      assert.isString(scrubSecrets(part.repeat(60_000)));
    }
  });

  it("hides the value only", () => {
    assert.strictEqual(
      scrubSecrets(String.raw`{\"token\":\"abc\",\"user\":\"kim\"}`),
      String.raw`{\"token\":[redacted],\"user\":\"kim\"}`,
    );
  });

  it("leaves talk about secrets alone, and is stable when run twice", () => {
    for (const text of [
      "the token: a word",
      "password=$PASSWORD",
      "tokens: 12000",
      "the password: ask me",
      "token: required",
      "secret: string",
      "token: required.",
      "type T = { token: string, password: boolean, secret: number };",
      "const x = { token: some_var_name, other: 1 };",
      "password: неверный",
    ]) {
      assert.strictEqual(scrubSecrets(text), text);
    }
    const once = scrubSecrets('{"apiKey":"abc"} secret=abc');
    assert.strictEqual(scrubSecrets(once), once);
  });
});
