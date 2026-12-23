import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { chooseAudioDestination } from "~/speech/voiceConsent";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Its own file: the app's shell subscription outlives a test, and it must list this thread.
it("puts the live voice button beside the composer microphone, with or without one", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const thread = threadWithHistory("thread-read-aloud", 1);
  const other = threadWithHistory("thread-read-aloud-silent", 1);
  using _environment = installFakeEnvironment([thread, other], { voiceTranscription: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-read-aloud.")).toBeVisible();

  const liveVoice = page.getByRole("button", {
    name: "Live voice: talk hands-free and hear replies",
  });
  const microphone = page.getByRole("button", { name: "Start voice input" });
  await expect.element(microphone).toBeVisible();
  await expect.element(liveVoice).toHaveAttribute("aria-pressed", "false");
  expect(liveVoice.element().nextElementSibling).toBe(microphone.element());
  expect(liveVoice.element().closest("[data-chat-composer-footer]")).not.toBeNull();
  const middle = (element: Element) => {
    const { top, height } = element.getBoundingClientRect();
    return top + height / 2;
  };
  expect(middle(liveVoice.element())).toBe(middle(microphone.element()));

  // A browser that cannot record has no microphone button.
  using _devices = vi.spyOn(navigator, "mediaDevices", "get").mockReturnValue(undefined as never);
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText("Answer 0 for thread-read-aloud-silent.")).toBeVisible();
  await expect.element(microphone).not.toBeInTheDocument();
  await expect.element(liveVoice).toBeVisible();
});

const READY_SPEECH_STATUS = {
  supported: true,
  state: "ready",
  modelId: "tiny",
  model: "Tiny",
  size: 1,
  supportsStreaming: false,
  supportsTranslation: false,
  acceleration: "cpu",
  benchmarkTier: "cpu",
  modelUnloadTimeout: "min_5",
  modelLoadState: "loaded",
  gpuDevices: [],
};

const AUDIO_CAPABLE_CODEX = {
  ...CODEX_PROVIDER,
  models: CODEX_PROVIDER.models.map((model) => ({ ...model, supportsAudioInput: true })),
};

function makeWavAttachment(id: string) {
  const bytes = new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0, 87, 65, 86, 69]);
  const file = new File([bytes], "existing-recording.wav", { type: "audio/wav" });
  return {
    type: "file" as const,
    id,
    name: file.name,
    mimeType: "audio/wav",
    sizeBytes: file.size,
    file,
    upload: { status: "ready" as const, attachmentId: `att-${id}`, environmentId: ENVIRONMENT_ID },
  };
}

function createSimulatedMicrophone() {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  const destination = context.createMediaStreamDestination();
  oscillator.frequency.value = 440;
  gain.gain.value = 0;
  oscillator.connect(gain);
  gain.connect(destination);
  oscillator.start();
  return {
    stream: destination.stream,
    speak: async () => {
      await context.resume();
      gain.gain.setValueAtTime(0.6, context.currentTime);
    },
    silence: () => {
      gain.gain.setValueAtTime(0, context.currentTime);
    },
    [Symbol.dispose]: () => {
      oscillator.stop();
      void context.close();
    },
  };
}

it("holds hands-free when a draft has a file-only WAV attachment and rechecks attachments before dispatch", async () => {
  const wavThread = threadWithHistory("thread-hf-wav", 1);
  const lateWavThread = threadWithHistory("thread-hf-late-wav", 1);
  using _environment = installFakeEnvironment([wavThread, lateWavThread], {
    providers: [AUDIO_CAPABLE_CODEX],
    voiceTranscription: true,
    acceptCommands: true,
  });
  using _assetsVerify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-wav", expiresAt: 0 }),
  );
  let transcribeCount = 0;
  let onTranscribeStarted: (() => void) | null = null;
  let gatePromise: Promise<void> | null = null;
  const envFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.pathname === "/api/voice/status") {
      return new Response(JSON.stringify(READY_SPEECH_STATUS), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/api/voice/transcribe") {
      transcribeCount++;
      onTranscribeStarted?.();
      if (gatePromise) await gatePromise;
      return new Response(JSON.stringify({ text: "dictated" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return envFetch(input, init);
  };
  using _restoreFetch = {
    [Symbol.dispose]: () => {
      globalThis.fetch = envFetch;
    },
  };

  using mic = createSimulatedMicrophone();
  using getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockResolvedValue(mic.stream);

  const wavRef = scopeThreadRef(ENVIRONMENT_ID, wavThread.id);
  const lateRef = scopeThreadRef(ENVIRONMENT_ID, lateWavThread.id);
  // File-only draft with a WAV and no text marker (empty prompt).
  useComposerDraftStore
    .getState()
    .addFiles(wavRef, [makeWavAttachment("wav-preexisting")], { appendReference: false });

  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    readAloudEnabled: true,
    readAloudHandsFree: true,
    readAloudHandsFreeSilenceMs: 400,
  });
  chooseAudioDestination({ kind: "environment", environmentId: ENVIRONMENT_ID });

  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${wavThread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("Answer 0 for thread-hf-wav.")).toBeVisible();

  const liveStatus = () => document.querySelector("[data-live-voice-bar] [role='status']");
  // Case 1: WAV-only draft with empty prompt stays held and never opens the mic or sends.
  const startButton = page.getByRole("button", { name: "Start listening" });
  await expect.element(startButton).toBeVisible();
  await userEvent.click(startButton);
  await vi.waitFor(() => expect(liveStatus()?.textContent).toBe("Paused while the draft has text"));
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(transcribeCount).toBe(0);
  expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toEqual([]);

  // Case 2: Empty draft starts listening, then a WAV lands mid-transcription before dispatch.
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${lateWavThread.id}` });
  await expect.element(page.getByText("Answer 0 for thread-hf-late-wav.")).toBeVisible();
  let unblockTranscribe!: () => void;
  const transcribeStarted = new Promise<void>((resolve) => {
    onTranscribeStarted = resolve;
  });
  gatePromise = new Promise<void>((resolve) => {
    unblockTranscribe = resolve;
  });

  await expect.element(page.getByRole("button", { name: "Start listening" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Start listening" }));
  await vi.waitFor(() => expect(liveStatus()?.textContent).toBe("Listening"));
  await mic.speak();
  await vi.waitFor(() => expect(liveStatus()?.textContent).toBe("Hearing you"));
  mic.silence();
  await transcribeStarted;

  await act(() => {
    useComposerDraftStore
      .getState()
      .addFiles(lateRef, [makeWavAttachment("wav-late")], { appendReference: false });
  });
  unblockTranscribe();
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(lateRef)?.prompt).toContain(
      "dictated",
    ),
  );
  await vi.waitFor(() => expect(liveStatus()?.textContent).toBe("Paused while the draft has text"));

  expect(transcribeCount).toBe(1);
  expect(dispatchedCommands().filter((cmd) => cmd.type === "message.dispatch")).toEqual([]);
});
