import { checkSpeech, speechCases } from "../../../../packages/shared/test/speechCases.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_READ_ALOUD_CLEANUP_PROMPT,
  ProviderInstanceId,
  type ReadAloudPrepareRequest,
  TextGenerationError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ReadAloudCleanup from "./readAloudCleanup.ts";

const REPLY =
  "## Result\n\n- All **12** tests passed in `apps/server`.\n- See https://example.com.";
const DETERMINISTIC = "Result\n\nAll 12 tests passed in.\n\nSee.";

const request = (
  text: string,
  prompt: ReadAloudPrepareRequest["options"]["readAloudCleanupPrompt"] = {
    mode: "default",
    customInstructions: "",
  },
): ReadAloudPrepareRequest => ({ text, options: { readAloudCleanupPrompt: prompt } });

const makeTextGeneration = (
  generate: TextGeneration.TextGeneration["Service"]["generateTranscriptionPostProcessing"],
) =>
  Layer.succeed(
    TextGeneration.TextGeneration,
    TextGeneration.TextGeneration.of({
      generateCommitMessage: () => Effect.die("not used"),
      generatePrContent: () => Effect.die("not used"),
      generateBranchName: () => Effect.die("not used"),
      generateThreadTitle: () => Effect.die("not used"),
      generateReviewGuide: () => Effect.die("not used"),
      generateTranscriptionPostProcessing: generate,
    }),
  );

const cleanupWith = (
  generate: TextGeneration.TextGeneration["Service"]["generateTranscriptionPostProcessing"],
) =>
  ReadAloudCleanup.layer.pipe(
    Layer.provide(makeTextGeneration(generate)),
    Layer.provide(ProviderRegistry.layerEmpty),
    Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
    Layer.provide(NodeServices.layer),
  );

const prepare = (input: ReadAloudPrepareRequest) =>
  Effect.flatMap(ReadAloudCleanup.ReadAloudCleanup, (cleanup) => cleanup.prepare(input));

it.effect("rewrites the whole reply with the cleanup model and its default prompt", () =>
  Effect.gen(function* () {
    const prompts = yield* Ref.make<string[]>([]);
    const result = yield* prepare(request(REPLY)).pipe(
      Effect.provide(
        cleanupWith((input) =>
          Ref.update(prompts, (all) => [...all, input.prompt]).pipe(
            Effect.as({ transcription: "  All twelve tests passed.  " }),
          ),
        ),
      ),
    );
    assert.deepStrictEqual(result, { text: "All twelve tests passed.", cleaned: true });
    const [prompt] = yield* Ref.get(prompts);
    assert.isTrue(prompt?.startsWith(DEFAULT_READ_ALOUD_CLEANUP_PROMPT));
    assert.isTrue(prompt?.includes(`<reply>\n${REPLY}\n</reply>`));
    assert.isTrue(prompt?.includes(`"transcription"`));
  }),
);

it.effect("uses custom instructions, and the default when they are blank", () =>
  Effect.gen(function* () {
    const prompts = yield* Ref.make<string[]>([]);
    const layer = cleanupWith((input) =>
      Ref.update(prompts, (all) => [...all, input.prompt]).pipe(
        Effect.as({ transcription: "Okay." }),
      ),
    );
    yield* prepare(request(REPLY, { mode: "custom", customInstructions: "Be brief." })).pipe(
      Effect.provide(layer),
    );
    yield* prepare(request(REPLY, { mode: "custom", customInstructions: "   " })).pipe(
      Effect.provide(layer),
    );
    const [custom, blank] = yield* Ref.get(prompts);
    assert.isTrue(custom?.startsWith("Be brief.\n\n<reply>"));
    assert.isTrue(blank?.startsWith(DEFAULT_READ_ALOUD_CLEANUP_PROMPT));
  }),
);

it.effect("falls back to the deterministic text when the model fails", () =>
  Effect.gen(function* () {
    const result = yield* prepare(request(REPLY)).pipe(
      Effect.provide(
        cleanupWith(() =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateTranscriptionPostProcessing",
              detail: "No provider.",
            }),
          ),
        ),
      ),
    );
    assert.deepStrictEqual(result, { text: DETERMINISTIC, cleaned: false });
  }),
);

it.effect("falls back when the model dies or returns nothing", () =>
  Effect.gen(function* () {
    const died = yield* prepare(request(REPLY)).pipe(
      Effect.provide(cleanupWith(() => Effect.die("boom"))),
    );
    assert.deepStrictEqual(died, { text: DETERMINISTIC, cleaned: false });
    const empty = yield* prepare(request(REPLY)).pipe(
      Effect.provide(cleanupWith(() => Effect.succeed({ transcription: "  \n " }))),
    );
    assert.deepStrictEqual(empty, { text: DETERMINISTIC, cleaned: false });
  }),
);

it.effect("falls back when the model is slower than the timeout", () =>
  Effect.gen(function* () {
    const fiber = yield* prepare(request(REPLY)).pipe(
      Effect.provide(cleanupWith(() => Effect.never)),
      Effect.forkChild,
    );
    yield* TestClock.adjust(ReadAloudCleanup.READ_ALOUD_CLEANUP_TIMEOUT);
    assert.deepStrictEqual(yield* Fiber.join(fiber), { text: DETERMINISTIC, cleaned: false });
  }),
);

it.effect("skips the model for a blank reply", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const result = yield* prepare(request("  \n")).pipe(
      Effect.provide(
        cleanupWith(() => Ref.update(calls, (n) => n + 1).pipe(Effect.as({ transcription: "x" }))),
      ),
    );
    assert.deepStrictEqual(result, { text: "", cleaned: false });
    assert.strictEqual(yield* Ref.get(calls), 0);
  }),
);

it.effect("uses the configured cleanup model", () =>
  Effect.gen(function* () {
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "fast" };
    const used = yield* Ref.make<unknown>(null);
    yield* prepare(request(REPLY)).pipe(
      Effect.provide(
        ReadAloudCleanup.layer.pipe(
          Layer.provide(
            makeTextGeneration((input) =>
              Ref.set(used, input.modelSelection).pipe(Effect.as({ transcription: "Done." })),
            ),
          ),
          Layer.provide(ProviderRegistry.layerEmpty),
          Layer.provide(
            ServerSettings.ServerSettingsService.layerTest({
              textGenerationModelSelection: selection,
            }),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
    const chosen = (yield* Ref.get(used)) as { instanceId: string; model: string } | null;
    assert.deepStrictEqual(
      { instanceId: chosen?.instanceId, model: chosen?.model },
      { instanceId: "codex", model: "fast" },
    );
  }),
);

it.effect("never sends fenced code to the cleanup model", () =>
  Effect.gen(function* () {
    const prompts = yield* Ref.make<string[]>([]);
    yield* prepare(
      request("Set the key:\n\n```sh\nexport API_KEY=sk-secret-value\n```\n\nAll checks passed."),
    ).pipe(
      Effect.provide(
        cleanupWith((input) =>
          Ref.update(prompts, (all) => [...all, input.prompt]).pipe(
            Effect.as({ transcription: "All checks passed." }),
          ),
        ),
      ),
    );
    const [prompt] = yield* Ref.get(prompts);
    assert.isFalse(prompt?.includes("sk-secret-value"));
    assert.isTrue(prompt?.includes("[code snippet omitted]"));
    assert.isTrue(prompt?.includes("All checks passed."));
  }),
);

it.effect(
  "never sends fenced code opened on dash or numbered list items to the cleanup model and keeps the verdict",
  () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<string[]>([]);
      yield* prepare(
        request(
          [
            "- ```sh",
            "  export TOKEN=dash-list-secret",
            "  ```",
            "1. ```ts",
            "   const key = 'numbered-list-secret';",
            "   ```",
            "All checks passed.",
          ].join("\n"),
        ),
      ).pipe(
        Effect.provide(
          cleanupWith((input) =>
            Ref.update(prompts, (all) => [...all, input.prompt]).pipe(
              Effect.as({ transcription: "All checks passed." }),
            ),
          ),
        ),
      );
      const [prompt] = yield* Ref.get(prompts);
      assert.isFalse(prompt?.includes("dash-list-secret"));
      assert.isFalse(prompt?.includes("numbered-list-secret"));
      assert.isTrue(prompt?.includes("[code snippet omitted]"));
      assert.isTrue(prompt?.includes("All checks passed."));
    }),
);

it.effect(
  "omits code inside indented-backtick, nested-list, and quoted-nested-list fences and preserves task-item strikethrough prose",
  () =>
    Effect.gen(function* () {
      const cases = [
        ["```js", "    ```", "CANARY.", "```", "", "Verdict."].join("\n"),
        ["- - ```js", "    CANARY.", "    ```", "", "Verdict."].join("\n"),
        ["- -  > ```js", "     > CANARY.", "     > ```", "", "Verdict."].join("\n"),
        ["123. > ```js", "     > CANARY.", "     > ```", "", "Verdict."].join("\n"),
      ];
      for (const reply of cases) {
        const prompts = yield* Ref.make<string[]>([]);
        yield* prepare(request(reply)).pipe(
          Effect.provide(
            cleanupWith((input) =>
              Ref.update(prompts, (all) => [...all, input.prompt]).pipe(
                Effect.as({ transcription: "Verdict." }),
              ),
            ),
          ),
        );
        const [prompt] = yield* Ref.get(prompts);
        assert.isFalse(prompt?.includes("CANARY"));
        assert.isTrue(prompt?.includes("[code snippet omitted]"));
        assert.isTrue(prompt?.includes("Verdict."));
      }

      const taskPrompts = yield* Ref.make<string[]>([]);
      const taskReply = "- [ ] ~~~sale~~~ ends today.\n\nVerdict.";
      yield* prepare(request(taskReply)).pipe(
        Effect.provide(
          cleanupWith((input) =>
            Ref.update(taskPrompts, (all) => [...all, input.prompt]).pipe(
              Effect.as({ transcription: "Sale ends today. Verdict." }),
            ),
          ),
        ),
      );
      const [taskPrompt] = yield* Ref.get(taskPrompts);
      assert.isTrue(taskPrompt?.includes("- [ ] ~~~sale~~~ ends today."));
      assert.isTrue(taskPrompt?.includes("Verdict."));
    }),
);

it.effect("P1-1 server excludes HTML code from the final prompt and fallback", () =>
  Effect.gen(function* () {
    const prompts: string[] = [];
    const layer = cleanupWith(({ prompt }) =>
      Effect.sync(() => {
        prompts.push(prompt);
        return { transcription: "" };
      }),
    );
    const failures: string[] = [];
    for (const { name, text } of speechCases) {
      const fallback = yield* prepare(request(text)).pipe(Effect.provide(layer));
      assert.isFalse(fallback.cleaned);
      assert.lengthOf(prompts, 1);
      failures.push(
        ...checkSpeech("prompt " + name, text, prompts.pop()!),
        ...checkSpeech("fallback " + name, text, fallback.text),
      );
    }
    assert.deepStrictEqual(failures, []);
  }),
);
