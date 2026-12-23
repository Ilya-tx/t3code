import { CloudSpeechApiKey } from "@t3tools/contracts/speech";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";

/** The macOS Keychain item a Mac keeps its own ElevenLabs key in, outside T3 Code's settings. */
const ELEVENLABS_KEYCHAIN_SERVICE = "elevenlabs-api-key";
const ELEVENLABS_KEY_VARIABLE = "ELEVENLABS_API_KEY";

const isApiKey = Schema.is(CloudSpeechApiKey);
const usableKey = (value: string) => {
  const key = value.trim();
  return isApiKey(key) ? Option.some(Redacted.make(key)) : Option.none();
};

/**
 * This machine's own ElevenLabs key, used when T3 Code's settings hold none. Kept in memory only:
 * never written to settings, logged or sent to clients.
 */
export class MachineSpeechKey extends Context.Service<
  MachineSpeechKey,
  {
    /** The Keychain item on macOS, else `ELEVENLABS_API_KEY`. Only a Keychain key is remembered. */
    readonly elevenlabs: Effect.Effect<Option.Option<Redacted.Redacted<string>>>;
    /** Drops a key ElevenLabs refused, so the next request reads the replacement. */
    readonly forgetElevenLabs: Effect.Effect<void>;
  }
>()("t3/speech/machineSpeechKey") {}

export const layer = Layer.effect(
  MachineSpeechKey,
  Effect.gen(function* () {
    const processes = yield* ProcessRunner.ProcessRunner;
    const platform = yield* HostProcess.Platform;
    const cached = yield* Ref.make(Option.none<Redacted.Redacted<string>>());
    const retryAfter = yield* Ref.make(0);
    const deferPrompt = Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => Ref.set(retryAfter, now + 30_000)),
      Effect.as(Option.none<Redacted.Redacted<string>>()),
    );
    // One lookup at a time, so macOS never shows two Keychain prompts.
    const lookup = yield* Semaphore.make(1);

    const fromKeychain =
      platform !== "darwin"
        ? Effect.succeedNone
        : processes
            .run({
              command: "/usr/bin/security",
              args: ["find-generic-password", "-s", ELEVENLABS_KEYCHAIN_SERVICE, "-w"],
              // Long enough to answer a Keychain permission prompt.
              timeout: "30 seconds",
              maxOutputBytes: 4_096,
            })
            .pipe(
              Effect.flatMap((result) => {
                if (result.code === 0) return Effect.succeed(usableKey(result.stdout));
                // A missing item can be added at any time. A denied prompt needs a cooldown.
                return result.code === 44 ? Effect.succeedNone : deferPrompt;
              }),
              Effect.catch(() => deferPrompt),
            );
    const fromEnvironment = Effect.gen(function* () {
      return usableKey(yield* Config.String(ELEVENLABS_KEY_VARIABLE));
    }).pipe(Effect.orElseSucceed(() => Option.none()));

    // Only a Keychain key is kept. The environment key is read again each time, after the
    // Keychain, so a Keychain item added or unlocked later takes over without a restart.
    const elevenlabs = lookup.withPermits(1)(
      Effect.gen(function* () {
        const known = yield* Ref.get(cached);
        if (Option.isSome(known)) return known;
        if ((yield* Clock.currentTimeMillis) < (yield* Ref.get(retryAfter))) {
          return yield* fromEnvironment;
        }
        const keychain = yield* fromKeychain;
        if (Option.isSome(keychain)) {
          yield* Ref.set(cached, keychain);
          return keychain;
        }
        return yield* fromEnvironment;
      }),
    );

    return MachineSpeechKey.of({
      elevenlabs,
      forgetElevenLabs: Ref.set(cached, Option.none()),
    });
  }),
);

/** No machine key: only keys saved in settings are used. */
export const noMachineSpeechKey = MachineSpeechKey.of({
  elevenlabs: Effect.succeedNone,
  forgetElevenLabs: Effect.void,
});
