import * as NodeUtil from "node:util";
import { makeLocalFileTracer } from "@t3tools/shared/observability";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts/speech";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Inspectable from "effect/Inspectable";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as MachineSpeechKey from "./machineSpeechKey.ts";

// ElevenLabs takes its key in its own header; the others take a bearer token.
const sentKey = (init: RequestInit | undefined) => {
  const headers = new Headers(init?.headers);
  return headers.get("xi-api-key") ?? headers.get("authorization")?.replace(/^Bearer /, "");
};

it.effect.each(["openai", "xai", "elevenlabs"] as const)(
  "sends only to %s using its own saved key",
  (provider) =>
    Effect.gen(function* () {
      const reference = {
        provider: SecretProviderId.make("work"),
        reference: "op://Work/Voice/key",
      };
      let resolved: string | undefined;
      let cached: string | undefined;
      const read = vi.fn(() => Effect.sync(() => [(cached ??= resolved)]));
      const upstream = vi.fn<typeof fetch>(async () => Response.json({ text: "hello" }));
      const service = yield* CloudSpeech.CloudSpeech.pipe(
        Effect.provide(
          CloudSpeech.layer.pipe(
            Layer.provide(NodeServices.layer),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
            Layer.provide(
              Layer.succeed(
                SecretResolver.SecretResolver,
                SecretResolver.SecretResolver.of({
                  read,
                  label: () => Effect.succeed("private-vault-label"),
                  invalidate: () =>
                    Effect.sync(() => {
                      cached = undefined;
                    }),
                }),
              ),
            ),
          ),
        ),
      );
      // A full dictionary plus a hint still stays within xAI's 100-term limit.
      const words = Array.from({ length: 99 }, (_, index) => `word${index}`);
      // OpenAI and ElevenLabs reject this hint, so it must not take one of their 100 slots.
      const rejected = "<one two three four five six>";
      const transcribe = (pcm = new Uint8Array(new Float32Array([0, 0.5]).buffer)) =>
        service
          .transcribe(provider, pcm, {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: "en",
            speechCustomWords: ["T3 Code", ...words].map((term) => ({ term, aliases: [] })),
            speechHints: ["Server", "T3 Code", rejected],
          })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
      yield* service.setKey(provider === "openai" ? "xai" : "openai", Redacted.make("other"));
      expect((yield* Effect.flip(transcribe()))._tag).toBe("CloudSpeechError");
      yield* service.setKey(provider, Redacted.make("chosen"));
      expect(yield* service.configured()).toEqual({
        openai: true,
        xai: provider !== "elevenlabs",
        openrouter: false,
        elevenlabs: provider === "elevenlabs",
        elevenlabsKey: { saved: provider === "elevenlabs", machine: false },
      });
      yield* Effect.flip(transcribe(new Uint8Array(3)));
      expect(upstream).not.toHaveBeenCalled();
      expect(yield* transcribe()).toBe("hello");
      const [url, init] = upstream.mock.calls[0]!;
      expect(String(url)).toBe(
        {
          openai: "https://api.openai.com/v1/audio/transcriptions",
          xai: "https://api.x.ai/v1/stt",
          elevenlabs: "https://api.elevenlabs.io/v1/speech-to-text",
        }[provider],
      );
      expect(init?.redirect).toBe("error");
      expect(sentKey(init)).toBe("chosen");
      if (provider === "elevenlabs")
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
      const form = init?.body as FormData;
      const fields = {
        openai: { model: "model", keyterms: "keywords[]", language: "languages[]" },
        xai: { model: "model", keyterms: "keyterm", language: "language" },
        elevenlabs: { model: "model_id", keyterms: "keyterms", language: "language_code" },
      }[provider];
      expect(form.get(fields.model)).toBe(
        { openai: "gpt-transcribe", xai: "grok-voice-transcribe-2.0", elevenlabs: "scribe_v3" }[
          provider
        ],
      );
      expect(form.getAll(fields.keyterms)).toEqual(
        provider === "xai"
          ? ["Server", "T3 Code", rejected, ...words.slice(0, 97)]
          : ["Server", "T3 Code", ...words.slice(0, 98)],
      );
      expect(form.get(fields.language)).toBe("en");
      expect([...form.keys()].at(-1)).toBe("file");
      const wav = new DataView(
        yield* Effect.promise(() => (form.get("file") as Blob).arrayBuffer()),
      );
      expect(wav.getUint32(24, true)).toBe(16_000);
      expect(wav.getInt16(46, true)).toBe(16384);
      upstream.mockResolvedValueOnce(
        new Response("sensitive upstream diagnostic", { status: 401 }),
      );
      expect(yield* Effect.flip(transcribe())).toMatchObject({ provider, reason: "rejected-key" });
      yield* service.setKey(provider, null);
      expect((yield* service.configured())[provider]).toBe(false);
      yield* Effect.flip(transcribe());
      expect(upstream).toHaveBeenCalledTimes(2);
      yield* service.setKey(provider, reference);
      expect((yield* service.configured())[provider]).toBe(true);
      expect(read).not.toHaveBeenCalled();
      resolved = "resolved-fixture";
      expect(yield* transcribe()).toBe("hello");
      expect(read).toHaveBeenCalledWith([reference]);
      expect(sentKey(upstream.mock.calls[2]?.[1])).toBe("resolved-fixture");
      resolved = undefined;
      const unreadable = yield* Effect.flip(transcribe());
      expect(unreadable).toMatchObject({ provider, reason: "unreadable-key" });
      expect(NodeUtil.inspect(unreadable, { depth: null, customInspect: false })).not.toContain(
        "private-vault-label",
      );
      expect(upstream).toHaveBeenCalledTimes(3);
      yield* service.setKey(provider, Redacted.make("chosen"));
      const original = new TextEncoder().encode("....ftypM4A ...");
      yield* service
        .transcribe(provider, original, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, undefined, "m4a")
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
      const file = (upstream.mock.calls.at(-1)![1]!.body as FormData).get("file") as File;
      expect(file.name).toBe("dictation.m4a");
      expect(file.type).toBe("audio/mp4");
      expect(new Uint8Array(yield* Effect.promise(() => file.arrayBuffer()))).toEqual(original);
    }),
);

it.effect.each([
  {
    provider: "xai",
    window: "between pieces",
    text: "Read this sentence aloud. ".repeat(200),
    model: "",
    uploads: 1,
  },
  // An empty voice makes OpenRouter's request builder fetch the catalog for a default.
  {
    provider: "openrouter",
    window: "while the request is built",
    text: "Read this reply.",
    model: "acme/voice",
    uploads: 0,
  },
] as const)(
  "stops a reply when its vault-backed key locks $window",
  ({ provider, text, model, uploads }) =>
    Effect.gen(function* () {
      const reference = {
        provider: SecretProviderId.make("work"),
        reference: "op://Work/Voice/key",
      };
      let secret: string | undefined = "vault-key";
      const upstream = vi.fn<typeof fetch>(async (input) => {
        secret = undefined;
        return new URL(String(input)).pathname.endsWith("/models")
          ? Response.json({ data: [{ id: "acme/voice", supported_voices: ["reader"] }] })
          : new Response(Uint8Array.of(0xff, 0xfb), { headers: { "content-type": "audio/mpeg" } });
      });
      const service = yield* CloudSpeech.CloudSpeech.pipe(
        Effect.provide(
          CloudSpeech.layer.pipe(
            Layer.provide(NodeServices.layer),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
            Layer.provide(
              Layer.succeed(
                SecretResolver.SecretResolver,
                SecretResolver.SecretResolver.of({
                  read: () => Effect.sync(() => [secret]),
                  label: () => Effect.succeed("Work"),
                  invalidate: () => Effect.void,
                }),
              ),
            ),
          ),
        ),
      );
      yield* service.setKey(provider, reference);
      const failure = yield* service
        .stream(provider, { text, model, voice: "", speed: 1, language: "en" })
        .pipe(Stream.runDrain, Effect.flip, Effect.provideService(FetchHttpClient.Fetch, upstream));
      expect(failure).toMatchObject({ reason: "unreadable-key" });
      expect(
        upstream.mock.calls.filter(([url]) => !new URL(String(url)).pathname.endsWith("/models")),
      ).toHaveLength(uploads);
    }),
);

it.effect("splits CJK replies into pieces of at most 1,000 characters", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(
      async () =>
        new Response(Uint8Array.of(0xff, 0xfb), { headers: { "content-type": "audio/mpeg" } }),
    );
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );
    yield* service.setKey("xai", Redacted.make("speech-key"));
    yield* service
      .stream("xai", {
        text: "読み上げのテストです。".repeat(250),
        model: "grok-tts",
        voice: "",
        speed: 1,
        language: "ja",
      })
      .pipe(Stream.runDrain, Effect.provideService(FetchHttpClient.Fetch, upstream));
    const inputs = upstream.mock.calls.map(
      ([, init]) => (JSON.parse(String(init?.body)) as { text: string }).text,
    );
    expect(inputs.length).toBeGreaterThan(1);
    expect(inputs.every((input) => input.length <= 1000)).toBe(true);
  }),
);

it.effect("uploads to OpenRouter only for a listed exact model, as zero-retention JSON WAV", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname.endsWith("/models")
        ? Response.json({ data: [{ id: "acme/transcribe-1" }, { id: "acme/transcribe-2" }] })
        : Response.json({ text: "hello" }),
    );
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );
    const uploads = () =>
      upstream.mock.calls.filter(([url]) => String(url).endsWith("/audio/transcriptions"));
    const transcribe = (model: string | undefined) =>
      service
        .transcribe(
          "openrouter",
          new Uint8Array(new Float32Array([0, 0.5]).buffer),
          { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "en" },
          model,
        )
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* service.setKey("openrouter", Redacted.make("router-key"));
    expect(yield* Effect.flip(transcribe(undefined))).toMatchObject({ provider: "openrouter" });
    upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(yield* Effect.flip(transcribe("acme/transcribe-2"))).toMatchObject({
      reason: "unavailable",
    });
    expect(yield* Effect.flip(transcribe("acme/delisted"))).toMatchObject({
      provider: "openrouter",
    });
    expect(uploads()).toEqual([]);
    expect(yield* transcribe("acme/transcribe-2")).toBe("hello");
    const [[url, init]] = uploads() as [[URL, RequestInit]];
    expect(new URL(String(upstream.mock.calls[0]![0])).searchParams.get("zdr")).toBe("true");
    expect(String(url)).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer router-key");
    expect(headers.get("content-type")).toContain("application/json");
    const body = JSON.parse(yield* Effect.promise(() => new Response(init.body).text())) as {
      model: string;
      models?: unknown;
      provider: { zdr: boolean };
      input_audio: { format: string; data: string };
    };
    expect(body).toMatchObject({
      model: "acme/transcribe-2",
      provider: { zdr: true },
      input_audio: { format: "wav" },
    });
    expect(body.models).toBeUndefined();
    const wav = Buffer.from(body.input_audio.data, "base64");
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readInt16LE(46)).toBe(16384);
  }),
);

const MACHINE_KEY = "sk_fake_machine_0123456789";
const STORED_SECRET_MARKER = "•".repeat(6);
const MARK = "UgBBYS2sOqTuMpoF3BR0";

/** CloudSpeech whose machine key is `machine.key`, with ElevenLabs faked by `upstream`. */
const withMachineKey = (machine: { key: string | undefined }) => {
  const forget = vi.fn();
  const upstream = vi.fn<typeof fetch>(async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/v1/models")
      return Response.json([{ model_id: "eleven_multilingual_v2", name: "Multilingual v2" }]);
    if (pathname === "/v2/voices")
      return Response.json({ voices: [{ voice_id: MARK, name: "Mark" }] });
    return Response.json({ text: "hello" });
  });
  const service = CloudSpeech.CloudSpeech.pipe(
    Effect.provide(
      CloudSpeech.layer.pipe(
        Layer.provide(SecretResolverLayer.layer),
        Layer.provide(NodeCrypto.layerSecureRandom),
        Layer.provide(NodeServices.layer),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provide(
          Layer.succeed(
            MachineSpeechKey.MachineSpeechKey,
            MachineSpeechKey.MachineSpeechKey.of({
              elevenlabs: Effect.sync(() =>
                machine.key === undefined ? Option.none() : Option.some(Redacted.make(machine.key)),
              ),
              forgetElevenLabs: Effect.sync(forget),
            }),
          ),
        ),
      ),
    ),
  );
  return { service, upstream, forget };
};

it.effect("uses this machine's ElevenLabs key until a key is saved in settings", () =>
  Effect.gen(function* () {
    const fake = withMachineKey({ key: MACHINE_KEY });
    const service = yield* fake.service;
    const catalog = () =>
      service
        .synthesisModels("elevenlabs")
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fake.upstream));
    const lastKeys = (count: number) =>
      fake.upstream.mock.calls.slice(-count).map(([, init]) => sentKey(init));

    expect((yield* service.configured()).elevenlabs).toBe(true);
    const ready = yield* catalog();
    expect(ready.error).toBeUndefined();
    expect(ready.defaultModel).toBe("eleven_multilingual_v2");
    // An empty voice setting reads with the provider's default; Mark is offered by name.
    expect(ready.models[0]?.voiceNames?.[MARK]).toBe("Mark");
    expect(lastKeys(2)).toEqual([MACHINE_KEY, MACHINE_KEY]);

    // A key typed in settings wins over the machine's.
    yield* service.setKey("elevenlabs", Redacted.make("sk_fake_saved_key"));
    yield* catalog();
    expect(lastKeys(2)).toEqual(["sk_fake_saved_key", "sk_fake_saved_key"]);

    // Removing it goes back to the machine's key.
    yield* service.setKey("elevenlabs", null);
    expect((yield* service.configured()).elevenlabs).toBe(true);
    yield* catalog();
    expect(lastKeys(2)).toEqual([MACHINE_KEY, MACHINE_KEY]);
    // Other providers never use it.
    expect((yield* service.configured()).xai).toBe(false);
  }),
);

it.effect("reads the machine key again after ElevenLabs refuses it", () =>
  Effect.gen(function* () {
    const fake = withMachineKey({ key: MACHINE_KEY });
    const service = yield* fake.service;
    fake.upstream.mockResolvedValue(new Response("refused", { status: 401 }));
    const catalog = yield* service
      .synthesisModels("elevenlabs")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fake.upstream));
    expect(catalog.models).toEqual([]);
    expect(catalog.error).toContain("rejected the API key");
    expect(fake.forget).toHaveBeenCalled();
  }),
);

it.effect("never sends the stored-secret marker as a key", () =>
  Effect.gen(function* () {
    const machine = { key: undefined as string | undefined };
    const fake = withMachineKey(machine);
    const service = yield* fake.service;
    // A settings value still holding the marker never reached the secret store.
    yield* service.setKey("elevenlabs", Redacted.make(STORED_SECRET_MARKER));
    expect((yield* service.configured()).elevenlabs).toBe(false);
    for (const provider of ["openai", "xai", "openrouter"] as const) {
      yield* service.setKey(provider, Redacted.make(STORED_SECRET_MARKER));
      expect((yield* service.configured())[provider]).toBe(false);
    }
    const catalog = yield* service
      .synthesisModels("elevenlabs")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fake.upstream));
    expect(catalog.error).toContain("Add your ElevenLabs API key");
    const spoken = yield* service
      .stream("elevenlabs", { text: "Hello.", model: "", voice: "", speed: 1, language: "en" })
      .pipe(
        Stream.runDrain,
        Effect.flip,
        Effect.provideService(FetchHttpClient.Fetch, fake.upstream),
      );
    expect(spoken).toMatchObject({ provider: "elevenlabs", reason: "missing-key" });
    const transcribed = yield* service
      .transcribe(
        "elevenlabs",
        new Uint8Array(new Float32Array([0, 0.5]).buffer),
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      )
      .pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, fake.upstream));
    expect(transcribed).toMatchObject({ provider: "elevenlabs", reason: "missing-key" });
    expect(fake.upstream).not.toHaveBeenCalled();

    // With a machine key, that key is sent instead, never the marker.
    machine.key = MACHINE_KEY;
    expect((yield* service.configured()).elevenlabs).toBe(true);
    yield* service
      .synthesisModels("elevenlabs")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fake.upstream));
    const sent = fake.upstream.mock.calls.map(([, init]) => sentKey(init));
    expect(sent).toEqual([MACHINE_KEY, MACHINE_KEY]);
  }),
);

/** ElevenLabs faked at its catalog, voices and timed speech; `speech` answers the reading. */
const fakeElevenLabs = (speech: () => Response | Promise<Response>) =>
  vi.fn<typeof fetch>(async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/v1/models")
      return Response.json([{ model_id: "eleven_multilingual_v2", name: "Multilingual v2" }]);
    if (pathname === "/v2/voices")
      return Response.json({ voices: [{ voice_id: MARK, name: "Mark" }] });
    return speech();
  });

const timedSpeech = () =>
  new Response(
    `${JSON.stringify({ audio_base64: Buffer.from([73, 68, 51, 1]).toString("base64"), alignment: null })}\n`,
    { headers: { "content-type": "application/json" } },
  );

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

/**
 * CloudSpeech on a Mac whose Keychain holds `MACHINE_KEY`, read through the real machine-key
 * service; `keychain` counts the lookups and `lookup` is how long each one takes.
 */
const onMacWithKeychain = (lookup: Effect.Effect<void> = Effect.void) => {
  const keychain = vi.fn(() => keychainResult(0, `${MACHINE_KEY}\n`));
  const run = vi.fn((_input: ProcessRunner.ProcessRunInput) =>
    lookup.pipe(Effect.andThen(Effect.sync(keychain))),
  );
  const layer = CloudSpeech.layer.pipe(
    Layer.provide(SecretResolverLayer.layer),
    Layer.provide(NodeCrypto.layerSecureRandom),
    Layer.provide(NodeServices.layer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
    Layer.provide(
      MachineSpeechKey.layer.pipe(
        Layer.provide(
          Layer.succeed(ProcessRunner.ProcessRunner, ProcessRunner.ProcessRunner.of({ run })),
        ),
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
      ),
    ),
  );
  return { keychain, service: CloudSpeech.CloudSpeech.pipe(Effect.provide(layer)) };
};

const READING = { text: "Hello there.", model: "", voice: "", speed: 1, language: "en" };

it.effect("reads ElevenLabs with Mark when no voice is picked", () =>
  Effect.gen(function* () {
    const upstream = fakeElevenLabs(timedSpeech);
    const service = yield* onMacWithKeychain().service;
    yield* service
      .stream("elevenlabs", READING)
      .pipe(Stream.runDrain, Effect.provideService(FetchHttpClient.Fetch, upstream));
    const [url] = upstream.mock.calls.at(-1)!;
    expect(String(url)).toContain(`/v1/text-to-speech/${MARK}/stream/with-timestamps`);
  }),
);

it.effect("waits for a Keychain prompt beyond the catalog's network deadline", () =>
  Effect.gen(function* () {
    // The person takes 20 seconds to answer the macOS Keychain prompt.
    const fake = onMacWithKeychain(Effect.sleep("20 seconds"));
    const upstream = fakeElevenLabs(timedSpeech);
    const service = yield* fake.service;
    // A presence check holds the one lookup while the catalog waits for it.
    const presence = yield* Effect.forkChild(service.configured());
    const catalog = yield* service
      .synthesisModels("elevenlabs")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.forkChild);
    yield* TestClock.adjust("25 seconds");
    expect((yield* Fiber.join(presence)).elevenlabs).toBe(true);
    const ready = yield* Fiber.join(catalog);
    expect(ready.error).toBeUndefined();
    expect(ready.models.map((model) => model.id)).toEqual(["eleven_multilingual_v2"]);
    expect(fake.keychain).toHaveBeenCalledTimes(1);
  }),
);

it.effect("says where the ElevenLabs key comes from", () =>
  Effect.gen(function* () {
    const machine = { key: MACHINE_KEY as string | undefined };
    const service = yield* withMachineKey(machine).service;
    expect(yield* service.configured()).toMatchObject({
      elevenlabs: true,
      elevenlabsKey: { saved: false, machine: true },
    });
    yield* service.setKey("elevenlabs", Redacted.make("sk_fake_saved_key"));
    expect(yield* service.configured()).toMatchObject({
      elevenlabs: true,
      elevenlabsKey: { saved: true, machine: true },
    });
    machine.key = undefined;
    expect(yield* service.configured()).toMatchObject({
      elevenlabs: true,
      elevenlabsKey: { saved: true, machine: false },
    });
    yield* service.setKey("elevenlabs", null);
    expect(yield* service.configured()).toMatchObject({
      elevenlabs: false,
      elevenlabsKey: { saved: false, machine: false },
    });
  }),
);

it.effect.each([
  [401, "rejected-key"],
  [403, "rejected-key"],
  [429, "rate-limit"],
  [500, "unavailable"],
] as const)(
  "maps an ElevenLabs %i reading to %s without its body or the machine key",
  ([status, reason]) =>
    Effect.gen(function* () {
      const fake = onMacWithKeychain();
      const upstream = fakeElevenLabs(
        () => new Response(`upstream detail ${MACHINE_KEY}`, { status }),
      );
      const service = yield* fake.service;
      const read = service
        .stream("elevenlabs", READING)
        .pipe(Stream.runDrain, Effect.provideService(FetchHttpClient.Fetch, upstream));
      const cause = yield* read.pipe(Effect.sandbox, Effect.flip);
      expect(Cause.squash(cause)).toMatchObject({ provider: "elevenlabs", reason });
      expect(Cause.pretty(cause) + Inspectable.toStringUnknown(cause)).not.toMatch(
        /sk_fake|upstream detail/,
      );
      // A refused key is read from the Keychain again; any other failure keeps it.
      yield* Effect.flip(read);
      expect(fake.keychain).toHaveBeenCalledTimes(reason === "rejected-key" ? 2 : 1);
    }),
);

it.effect("keeps the machine key out of traces and network errors", () => {
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  let fail = false;
  const upstream = fakeElevenLabs(() => {
    if (fail) throw new TypeError(`connect failed for ${MACHINE_KEY}`);
    return timedSpeech();
  });
  return Effect.gen(function* () {
    const service = yield* onMacWithKeychain().service;
    const read = service
      .stream("elevenlabs", READING)
      .pipe(Stream.runDrain, Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* read;
    fail = true;
    const cause = yield* read.pipe(Effect.sandbox, Effect.flip);
    expect(Cause.squash(cause)).toMatchObject({ provider: "elevenlabs", reason: "unavailable" });
    // The key went out in its header, so the spans saw requests that carried it.
    expect(upstream.mock.calls.map(([, init]) => sentKey(init))).toContain(MACHINE_KEY);
    expect(spans.length).toBeGreaterThan(0);
    const recorded = spans.map((span) =>
      Inspectable.toStringUnknown([
        [...span.attributes],
        span.events,
        span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
          ? Cause.pretty(span.status.exit.cause)
          : "",
      ]),
    );
    expect(recorded.join() + Cause.pretty(cause)).not.toContain("sk_fake");
  }).pipe(Effect.provideService(Tracer.Tracer, tracer));
});

it.effect("P1-5 body errors keep the credential out of the cause and serialized trace", () =>
  Effect.gen(function* () {
    const records: string[] = [];
    const tracer = yield* makeLocalFileTracer({
      filePath: "unused",
      maxBytes: 1024,
      maxFiles: 1,
      batchWindowMs: 1000,
      sink: {
        filePath: "unused",
        push: (record) => records.push(JSON.stringify(record)),
        flush: Effect.void,
        flushSync: () => {},
        close: () => Effect.void,
      },
    });
    const upstream = fakeElevenLabs(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error("body interrupted: " + MACHINE_KEY));
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    const service = yield* onMacWithKeychain().service;
    const cause = yield* service
      .stream("elevenlabs", READING)
      .pipe(
        Stream.runDrain,
        Effect.provideService(FetchHttpClient.Fetch, upstream),
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.sandbox,
        Effect.flip,
      );
    expect(sentKey(upstream.mock.calls[0]?.[1]) === MACHINE_KEY).toBe(true);
    expect(Cause.squash(cause)).toMatchObject({ provider: "elevenlabs" });
    expect(records.some((line) => JSON.parse(line).name === "CloudSpeech.stream")).toBe(true);
    expect({
      causeLeaks: (Cause.pretty(cause) + Inspectable.toStringUnknown(cause)).includes(MACHINE_KEY),
      traceLeaks: records.some((line) => line.includes(MACHINE_KEY)),
    }).toEqual({ causeLeaks: false, traceLeaks: false });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps what the provider said on a failed transcription, for the server trace", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );
    yield* service.setKey("openai", Redacted.make("openai-key"));
    const failure = Effect.flip(
      service
        .transcribe("openai", new Uint8Array(new Float32Array([0, 0.5]).buffer), {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "en",
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    upstream.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect((yield* failure).cause).toBeDefined();
    upstream.mockResolvedValueOnce(new Response("upstream overloaded", { status: 500 }));
    expect((yield* failure).cause).toBeDefined();
    upstream.mockResolvedValueOnce(Response.json({ transcript: "hello" }));
    expect((yield* failure).cause).toBeDefined();
  }),
);

it.effect("keeps the status-specific reason when the provider's error body stalls", () =>
  Effect.gen(function* () {
    let bodyRead!: () => void;
    const reading = new Promise<void>((resolve) => (bodyRead = resolve));
    let sent!: () => void;
    const sending = new Promise<void>((resolve) => (sent = resolve));
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const upstream = vi.fn<typeof fetch>(async () => {
      sent();
      await answered;
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new TextEncoder().encode('{"error":')),
        pull: () => bodyRead(),
      });
      return new Response(body, { status: 429 });
    });
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );
    yield* service.setKey("openai", Redacted.make("openai-key"));
    const fiber = yield* service
      .transcribe("openai", new Uint8Array(new Float32Array([0, 0.5]).buffer), {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechLanguage: "en",
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip, Effect.forkChild);
    // Headers arrive just before the transcription deadline, then the body stalls.
    yield* Effect.promise(() => sending);
    yield* TestClock.adjust("119 seconds");
    answer();
    yield* Effect.promise(() => reading);
    yield* TestClock.adjust("2 minutes");
    const error = yield* Fiber.join(fiber);
    expect(error).toMatchObject({ _tag: "CloudSpeechError", reason: "rate-limit" });
    expect(error.cause).toBeDefined();
  }),
);

it.effect(
  "keeps credentials and raw authorization headers out of transcribe causes and traces",
  () =>
    Effect.gen(function* () {
      const savedKey = "sk_fake_saved_0123456789/+=secret";
      const encodedSavedKey = encodeURIComponent(savedKey);
      const records: string[] = [];
      const tracer = yield* makeLocalFileTracer({
        filePath: "unused",
        maxBytes: 64 * 1024,
        maxFiles: 1,
        batchWindowMs: 1000,
        sink: {
          filePath: "unused",
          push: (record) => records.push(JSON.stringify(record)),
          flush: Effect.void,
          flushSync: () => {},
          close: () => Effect.void,
        },
      });
      const pcm = new Uint8Array(new Float32Array([0, 0.5]).buffer);
      const upstream = vi.fn<typeof fetch>();
      const service = yield* CloudSpeech.CloudSpeech.pipe(
        Effect.provide(
          CloudSpeech.layer.pipe(
            Layer.provide(SecretResolverLayer.layer),
            Layer.provide(NodeCrypto.layerSecureRandom),
            Layer.provide(NodeServices.layer),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          ),
        ),
      );
      yield* service.setKey("openai", Redacted.make(savedKey));
      const runOpenAi = () =>
        service
          .transcribe("openai", pcm, {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: "en",
          })
          .pipe(
            Effect.provideService(FetchHttpClient.Fetch, upstream),
            Effect.provideService(Tracer.Tracer, tracer),
            Effect.sandbox,
            Effect.flip,
          );

      const assertNoLeak = (cause: Cause.Cause<unknown>, patterns: ReadonlyArray<string>) => {
        const rendered = `${Cause.pretty(cause)}\n${Inspectable.toStringUnknown(cause)}\n${NodeUtil.inspect(cause, { depth: null, customInspect: false })}\n${records.join("\n")}`;
        for (const pattern of patterns) {
          expect(rendered).not.toContain(pattern);
        }
      };

      // 1. Plain transport error still carries the HttpClientRequest with Authorization header.
      upstream.mockRejectedValueOnce(new TypeError("fetch failed"));
      const plainTransport = yield* runOpenAi();
      const plainError = Cause.squash(plainTransport) as { reason?: string; cause?: unknown };
      expect(plainError).toMatchObject({ _tag: "CloudSpeechError", reason: "unavailable" });
      expect(plainError.cause).toBeDefined();
      assertNoLeak(plainTransport, [savedKey, encodedSavedKey, "sk_fake_saved"]);

      // 2. Transport error quoting the key, URL-encoded key, and raw Authorization header.
      upstream.mockRejectedValueOnce(
        new TypeError(
          `connect failed: Authorization: Bearer ${savedKey} ${encodedSavedKey} Bearer raw_transport_tok`,
        ),
      );
      const quotingTransport = yield* runOpenAi();
      expect((Cause.squash(quotingTransport) as { cause?: unknown }).cause).toBeDefined();
      assertNoLeak(quotingTransport, [
        savedKey,
        encodedSavedKey,
        "sk_fake_saved",
        "raw_transport_tok",
      ]);

      // 3. Non-2xx body with key straddling the 2000-char boundary and raw authorization header.
      const prefix = "upstream overloaded ";
      const boundaryPadding = "x".repeat(1995 - prefix.length);
      upstream.mockResolvedValueOnce(
        new Response(`${prefix}${boundaryPadding}${savedKey} Authorization: Bearer raw_body_tok`, {
          status: 500,
        }),
      );
      const boundaryReject = yield* runOpenAi();
      const boundaryError = Cause.squash(boundaryReject) as { reason?: string; cause?: unknown };
      expect(boundaryError).toMatchObject({ _tag: "CloudSpeechError", reason: "unavailable" });
      expect(boundaryError.cause).toBeInstanceOf(Error);
      expect((boundaryError.cause as Error).message).toContain("HTTP 500: upstream overloaded");
      assertNoLeak(boundaryReject, [savedKey, "sk_fake", "raw_body_tok"]);

      // 4. Non-2xx JSON body echoing raw authorization and xi-api-key headers.
      upstream.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: "unauthorized",
            headers: {
              authorization: "Bearer echoed_bearer_secret",
              "xi-api-key": "echoed_xi_secret",
            },
          }),
          { status: 401 },
        ),
      );
      const headerReject = yield* runOpenAi();
      const headerError = Cause.squash(headerReject) as { reason?: string; cause?: unknown };
      expect(headerError).toMatchObject({ _tag: "CloudSpeechError", reason: "rejected-key" });
      expect((headerError.cause as Error).message).toContain("HTTP 401:");
      assertNoLeak(headerReject, ["echoed_bearer_secret", "echoed_xi_secret"]);

      // 5. 200 response failing schema decode while echoing credential and auth header.
      upstream.mockResolvedValueOnce(
        Response.json({
          error: `bad ${savedKey}`,
          authorization: "Bearer echoed_schema_secret",
        }),
      );
      const decodeFail = yield* runOpenAi();
      expect((Cause.squash(decodeFail) as { cause?: unknown }).cause).toBeDefined();
      assertNoLeak(decodeFail, [savedKey, "sk_fake", "echoed_schema_secret"]);

      // 6. ElevenLabs machine key rejection evicts cached key and leaks neither key nor key source.
      const fake = onMacWithKeychain();
      const elevenUpstream = vi.fn<typeof fetch>(
        async () =>
          new Response(`denied xi-api-key: ${MACHINE_KEY} Authorization: Bearer eleven_raw_tok`, {
            status: 401,
          }),
      );
      const elevenService = yield* fake.service;
      const runEleven = () =>
        elevenService
          .transcribe("elevenlabs", pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
          .pipe(
            Effect.provideService(FetchHttpClient.Fetch, elevenUpstream),
            Effect.provideService(Tracer.Tracer, tracer),
            Effect.sandbox,
            Effect.flip,
          );
      const elevenReject = yield* runEleven();
      const elevenError = Cause.squash(elevenReject) as { reason?: string; cause?: unknown };
      expect(elevenError).toMatchObject({
        _tag: "CloudSpeechError",
        provider: "elevenlabs",
        reason: "rejected-key",
      });
      expect((elevenError.cause as Error).message).toContain("HTTP 401:");
      assertNoLeak(elevenReject, [
        MACHINE_KEY,
        "sk_fake",
        "eleven_raw_tok",
        "keychain",
        "ELEVENLABS_API_KEY",
        "machine",
      ]);
      yield* runEleven();
      expect(fake.keychain).toHaveBeenCalledTimes(2);
      expect(records.some((line) => JSON.parse(line).name === "CloudSpeech.transcribe")).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "prewarms the OpenRouter catalog on an OpenRouter key check without weakening the ZDR guard",
  () => {
    const catalogRequested = Promise.withResolvers<void>();
    const catalog = Promise.withResolvers<Response>();
    let catalogRequests = 0;
    const upstream = vi.fn<typeof fetch>(async (input) => {
      if (!new URL(String(input)).pathname.endsWith("/models"))
        return Response.json({ text: "hello" });
      catalogRequests += 1;
      catalogRequested.resolve();
      return await catalog.promise;
    });
    const cloudLayer = CloudSpeech.layer.pipe(
      Layer.provide(SecretResolverLayer.layer),
      Layer.provide(NodeCrypto.layerSecureRandom),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
    );
    return Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      const pcm = new Uint8Array(new Float32Array([0, 0.5]).buffer);
      const transcribe = (model: string) =>
        service.transcribe(
          "openrouter",
          pcm,
          { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "en" },
          model,
        );

      expect(yield* service.configured("openrouter")).toMatchObject({ openrouter: false });
      yield* service.setKey("openrouter", Redacted.make("router-key"));
      expect(yield* service.configured()).toMatchObject({ openrouter: true });
      expect(yield* service.configured("openai")).toMatchObject({ openrouter: true });
      expect(catalogRequests).toBe(0);

      // The key check answers while the catalog fetch is still pending.
      expect(yield* service.configured("openrouter")).toMatchObject({ openrouter: true });
      yield* Effect.promise(() => catalogRequested.promise);
      const pending = yield* transcribe("acme/transcribe-1").pipe(Effect.forkChild);
      catalog.resolve(Response.json({ data: [{ id: "acme/transcribe-1" }] }));
      expect(yield* Fiber.join(pending)).toBe("hello");

      expect(yield* Effect.flip(transcribe("acme/delisted"))).toMatchObject({
        provider: "openrouter",
        reason: "model-unavailable",
      });
      expect(catalogRequests).toBe(1);
    }).pipe(Effect.provide(cloudLayer), Effect.provideService(FetchHttpClient.Fetch, upstream));
  },
);
