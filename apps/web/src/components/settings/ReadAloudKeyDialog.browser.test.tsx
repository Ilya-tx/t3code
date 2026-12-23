import * as Effect from "effect/Effect";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { CloudSpeechKeys } from "@t3tools/contracts/speech";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

const fake = vi.hoisted(() => ({
  prepared: {},
  presence: null as CloudSpeechKeys | null,
  saved: [] as unknown[],
}));

vi.mock(import("./CloudVoiceConfiguration"), async (importOriginal) => ({
  ...(await importOriginal()),
  useCloudRead: (() => [AsyncResult.success(fake.presence), () => {}]) as never,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePreparedConnection: (() => Option.some(fake.prepared)) as never,
  useEnvironmentScope: (() => true) as never,
}));
vi.mock(import("@t3tools/client-runtime/voice-input"), async (importOriginal) => ({
  ...(await importOriginal()),
  getCloudSpeechKeys: (() => Effect.succeed(fake.presence)) as never,
  setCloudSpeechKey: ((_prepared: unknown, _provider: string, value: unknown) => {
    fake.saved.push(value);
    return Promise.resolve();
  }) as never,
}));
vi.mock(import("../../speech/runEnvironmentSpeech"), () => ({
  inEnvironmentSpeechRuntime: ((request: unknown) => request) as never,
  runEnvironmentSpeech: ((request: Promise<unknown>) => request) as never,
}));

import { act, render } from "../../../test/render";
import { CloudVoiceConfiguration } from "./CloudVoiceConfiguration";
import { ReadAloudKeyDialog } from "./ReadAloudKeyDialog";

const ENVIRONMENT = {
  environmentId: EnvironmentId.make("mac"),
  label: "This Mac",
  serverConfig: null,
} as never;

const keys = (elevenlabsKey: { saved: boolean; machine: boolean }): CloudSpeechKeys => ({
  openai: false,
  xai: false,
  openrouter: false,
  elevenlabs: elevenlabsKey.saved || elevenlabsKey.machine,
  elevenlabsKey,
});

const dialog = () => (
  <ReadAloudKeyDialog
    environment={ENVIRONMENT}
    provider="elevenlabs"
    active
    onEnable={() => {}}
    close={() => {}}
  />
);

it("offers no removal for a key that lives on the machine itself", async () => {
  fake.presence = keys({ saved: false, machine: true });
  await using screen = await render(dialog());
  await expect
    .element(
      screen.getByText("Uses the ElevenLabs key stored on This Mac itself.", { exact: false }),
    )
    .toBeInTheDocument();
  expect(document.body.textContent).not.toContain("Remove key");
});

it("says the machine's own key takes over when the saved one is removed", async () => {
  fake.presence = keys({ saved: true, machine: true });
  await using screen = await render(dialog());
  // The dialog's backdrop takes pointer events in this harness, so the press is a DOM click.
  const remove = screen.getByRole("button", { name: "Remove key…" });
  await expect.element(remove).toBeInTheDocument();
  await act(() => (remove.element() as HTMLElement).click());
  await expect
    .element(screen.getByText("will use the ElevenLabs key stored on", { exact: false }))
    .toBeInTheDocument();
  expect(document.body.textContent).not.toContain("will lose access");
});

it("still warns that everyone loses access when no other key is left", async () => {
  fake.presence = keys({ saved: true, machine: false });
  await using screen = await render(dialog());
  // The dialog's backdrop takes pointer events in this harness, so the press is a DOM click.
  const remove = screen.getByRole("button", { name: "Remove key…" });
  await expect.element(remove).toBeInTheDocument();
  await act(() => (remove.element() as HTMLElement).click());
  await expect.element(screen.getByText("will lose access", { exact: false })).toBeInTheDocument();
});

it("P2 inherited web dictation offers no removal for a machine-only key", async () => {
  const dialogFor = (saved: boolean) => {
    fake.presence = keys({ saved, machine: true });
    return (
      <CloudVoiceConfiguration
        key={String(saved)}
        environment={ENVIRONMENT}
        provider="elevenlabs"
        active
        close={() => {}}
      />
    );
  };
  await using screen = await render(dialogFor(true));
  const remove = screen.getByRole("button", { name: "Remove key…" });
  await expect.element(remove).toBeInTheDocument();
  await screen.rerender(dialogFor(false));
  await expect
    .element(screen.getByRole("textbox", { name: "ElevenLabs API key" }))
    .toBeInTheDocument();
  expect(remove.query()).toBeNull();
});
