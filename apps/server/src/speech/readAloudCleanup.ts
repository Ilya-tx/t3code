import {
  DEFAULT_READ_ALOUD_CLEANUP_PROMPT,
  type ReadAloudPrepareRequest,
  type ReadAloudPrepareResult,
} from "@t3tools/contracts/liveVoiceReadAloud";
import { omitCodeBlocks, prepareReadAloudText } from "@t3tools/shared/readAloud";
import { resolveSpeechPostProcessingModelSelection } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { buildReadAloudCleanupPrompt } from "../textGeneration/ReadAloudCleanup.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";

/** Speech waits on this rewrite, so a slow model is skipped rather than awaited. */
export const READ_ALOUD_CLEANUP_TIMEOUT = Duration.seconds(8);

export class ReadAloudCleanup extends Context.Service<
  ReadAloudCleanup,
  {
    /** Speakable text of a finished reply. Never fails: the deterministic text is the fallback. */
    readonly prepare: (input: ReadAloudPrepareRequest) => Effect.Effect<ReadAloudPrepareResult>;
  }
>()("t3/speech/readAloudCleanup") {}

export const make = Effect.fnUntraced(function* (
  generate: TextGeneration.TextGeneration["Service"]["generateTranscriptionPostProcessing"],
) {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;

  const rewrite = Effect.fn("ReadAloudCleanup.rewrite")(function* (input: ReadAloudPrepareRequest) {
    const settings = yield* settingsService.getSettings;
    const providers = yield* providerRegistry.getProviders;
    const { mode, customInstructions } = input.options.readAloudCleanupPrompt;
    const instructions =
      (mode === "custom" ? customInstructions.trim() : "") || DEFAULT_READ_ALOUD_CLEANUP_PROMPT;
    // Providers run in a working directory; cleanup must not read a checkout.
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-read-aloud-" });
    const generated = yield* generate({
      cwd,
      // Code never reaches the model, whichever client sent the reply.
      prompt: buildReadAloudCleanupPrompt(instructions, omitCodeBlocks(input.text)),
      modelSelection: resolveSpeechPostProcessingModelSelection(settings, providers),
    });
    return generated.transcription.trim();
  }, Effect.scoped);

  const skipped = (cause: unknown) =>
    Effect.logWarning("Read-aloud cleanup failed; reading the reply as written.", cause).pipe(
      Effect.as(""),
    );

  return ReadAloudCleanup.of({
    prepare: Effect.fn("ReadAloudCleanup.prepare")(function* (input) {
      const fallback = { text: prepareReadAloudText(input.text), cleaned: false };
      if (input.text.trim().length === 0) return fallback;
      const text = yield* rewrite(input).pipe(
        Effect.timeoutOrElse({
          duration: READ_ALOUD_CLEANUP_TIMEOUT,
          orElse: () =>
            Effect.logWarning("Read-aloud cleanup timed out; reading the reply as written.").pipe(
              Effect.as(""),
            ),
        }),
        Effect.catch((error) => skipped(error)),
        Effect.catchDefect((defect) => skipped(defect)),
      );
      return text.length > 0 ? { text, cleaned: true } : fallback;
    }),
  });
});

export const layer = Layer.effect(
  ReadAloudCleanup,
  Effect.flatMap(TextGeneration.TextGeneration, (service) =>
    make(service.generateTranscriptionPostProcessing),
  ),
);
