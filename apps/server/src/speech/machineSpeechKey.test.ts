import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import * as MachineSpeechKey from "./machineSpeechKey.ts";

const KEYCHAIN_KEY = "sk_fake_keychain_0123456789";
const ENVIRONMENT_KEY = "sk_fake_environment_9876543210";

const keychainResult = (code: number, stdout: string): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

/** The machine key on `platform`, with a fake Keychain and environment. */
const setup = (options: {
  readonly platform?: NodeJS.Platform;
  readonly keychain?: () => ProcessRunner.ProcessRunOutput;
  readonly environment?: Record<string, string>;
}) => {
  const keychain = vi.fn(options.keychain ?? (() => keychainResult(44, "")));
  // `run` builds the effect; `keychain` counts the times it actually ran.
  const run = vi.fn((_input: ProcessRunner.ProcessRunInput) => Effect.sync(keychain));
  const service = MachineSpeechKey.MachineSpeechKey.pipe(
    Effect.provide(
      MachineSpeechKey.layer.pipe(
        Layer.provide(
          Layer.succeed(ProcessRunner.ProcessRunner, ProcessRunner.ProcessRunner.of({ run })),
        ),
        Layer.provide(Layer.succeed(HostProcess.Platform, options.platform ?? "darwin")),
      ),
    ),
  );
  const isolated = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: options.environment ?? {} })),
      ),
    );
  return { run, keychain, service, isolated };
};

const value = (key: Option.Option<Redacted.Redacted<string>>) =>
  Option.map(key, Redacted.value).pipe(Option.getOrUndefined);

it.effect("reads the Keychain item once and keeps it in memory", () => {
  const fake = setup({
    keychain: () => keychainResult(0, `${KEYCHAIN_KEY}\n`),
    environment: { ELEVENLABS_API_KEY: ENVIRONMENT_KEY },
  });
  return fake.isolated(
    Effect.gen(function* () {
      const machine = yield* fake.service;
      expect(value(yield* machine.elevenlabs)).toBe(KEYCHAIN_KEY);
      expect(value(yield* machine.elevenlabs)).toBe(KEYCHAIN_KEY);
      expect(fake.keychain).toHaveBeenCalledTimes(1);
      expect(fake.run.mock.calls[0]![0]).toMatchObject({
        command: "/usr/bin/security",
        args: ["find-generic-password", "-s", "elevenlabs-api-key", "-w"],
      });
      // A rejected key is read again.
      yield* machine.forgetElevenLabs;
      yield* machine.elevenlabs;
      expect(fake.keychain).toHaveBeenCalledTimes(2);
    }),
  );
});

it.effect("falls back to the environment variable when the Keychain has no key", () => {
  const fake = setup({ environment: { ELEVENLABS_API_KEY: ENVIRONMENT_KEY } });
  return fake.isolated(
    Effect.gen(function* () {
      expect(value(yield* (yield* fake.service).elevenlabs)).toBe(ENVIRONMENT_KEY);
      expect(fake.keychain).toHaveBeenCalledTimes(1);
    }),
  );
});

it.effect("never calls the Keychain outside macOS", () => {
  const fake = setup({ platform: "linux", environment: { ELEVENLABS_API_KEY: ENVIRONMENT_KEY } });
  return fake.isolated(
    Effect.gen(function* () {
      expect(value(yield* (yield* fake.service).elevenlabs)).toBe(ENVIRONMENT_KEY);
      expect(fake.run).not.toHaveBeenCalled();
    }),
  );
});

it.effect.each([
  ["none anywhere", {}],
  ["a blank one", { ELEVENLABS_API_KEY: "  " }],
  ["one a header cannot carry", { ELEVENLABS_API_KEY: "bad\nkey" }],
  ["the settings marker for a stored secret", { ELEVENLABS_API_KEY: "•".repeat(6) }],
  ["a URL", { ELEVENLABS_API_KEY: "https://example.com/key" }],
] as const)("finds no key with %s", ([, environment]) => {
  const fake = setup({ environment });
  return fake.isolated(
    Effect.gen(function* () {
      expect(Option.isNone(yield* (yield* fake.service).elevenlabs)).toBe(true);
    }),
  );
});

it.effect("does not repeatedly prompt a locked keychain, then notices a later unlock", () => {
  let locked = true;
  const fake = setup({
    keychain: () => (locked ? keychainResult(1, "") : keychainResult(0, KEYCHAIN_KEY)),
    environment: { ELEVENLABS_API_KEY: ENVIRONMENT_KEY },
  });
  return fake.isolated(
    Effect.gen(function* () {
      const machine = yield* fake.service;
      expect(value(yield* machine.elevenlabs)).toBe(ENVIRONMENT_KEY);
      expect(value(yield* machine.elevenlabs)).toBe(ENVIRONMENT_KEY);
      expect(fake.keychain).toHaveBeenCalledTimes(1);
      locked = false;
      yield* TestClock.adjust("1 minute");
      expect(value(yield* machine.elevenlabs)).toBe(KEYCHAIN_KEY);
      expect(fake.keychain).toHaveBeenCalledTimes(2);
    }),
  );
});

it.effect("finds a key added after a first miss", () => {
  let stored = "";
  const fake = setup({ keychain: () => keychainResult(stored ? 0 : 44, stored) });
  return fake.isolated(
    Effect.gen(function* () {
      const machine = yield* fake.service;
      expect(Option.isNone(yield* machine.elevenlabs)).toBe(true);
      stored = KEYCHAIN_KEY;
      expect(value(yield* machine.elevenlabs)).toBe(KEYCHAIN_KEY);
    }),
  );
});

it.effect("prefers a Keychain key that appears while the environment key is in use", () => {
  let stored = "";
  const fake = setup({
    keychain: () => keychainResult(stored ? 0 : 44, stored),
    environment: { ELEVENLABS_API_KEY: ENVIRONMENT_KEY },
  });
  return fake.isolated(
    Effect.gen(function* () {
      const machine = yield* fake.service;
      expect(value(yield* machine.elevenlabs)).toBe(ENVIRONMENT_KEY);
      // The environment key still works, but the Keychain now holds the one to use.
      stored = KEYCHAIN_KEY;
      expect(value(yield* machine.elevenlabs)).toBe(KEYCHAIN_KEY);
      // A Keychain key is kept in memory once found.
      yield* machine.elevenlabs;
      expect(fake.keychain).toHaveBeenCalledTimes(2);
    }),
  );
});
