import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ReadAloudBar } from "../components/chat/ReadAloudBar";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readAloudController } from "../speech/readAloud";
import { readAloudActiveAtom, silenceReadAloud } from "./readAloud";

const SYSTEM_SETTINGS = {
  ...DEFAULT_READ_ALOUD_SETTINGS,
  provider: "system" as const,
};

function stubSpeechSynthesis() {
  let activeUtterance: SpeechSynthesisUtterance | null = null;
  const speak = vi.spyOn(window.speechSynthesis, "speak").mockImplementation((utterance) => {
    activeUtterance = utterance;
  });
  const resume = vi.spyOn(window.speechSynthesis, "resume").mockImplementation(() => {});
  const pause = vi.spyOn(window.speechSynthesis, "pause").mockImplementation(() => {});
  const cancel = vi.spyOn(window.speechSynthesis, "cancel").mockImplementation(() => {
    activeUtterance = null;
  });
  const getVoices = vi.spyOn(window.speechSynthesis, "getVoices").mockReturnValue([]);
  return {
    speak,
    cancel,
    finish() {
      activeUtterance?.onend?.(new Event("end") as SpeechSynthesisEvent);
      activeUtterance = null;
    },
    [Symbol.dispose]() {
      readAloudController.stop();
      speak.mockRestore();
      resume.mockRestore();
      pause.mockRestore();
      cancel.mockRestore();
      getVoices.mockRestore();
    },
  };
}

it("treats manual read-aloud as active playback for hands-free and stops it on silenceReadAloud", async () => {
  using speech = stubSpeechSynthesis();
  expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(false);

  const reading = readAloudController.toggle(
    "msg-1",
    "Hello from manual playback.",
    SYSTEM_SETTINGS,
  );
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(true);

  // Live voice Interrupt/Stop/Escape calls silenceReadAloud(), which must stop manual playback too.
  silenceReadAloud();
  await reading;
  expect(readAloudController.getSnapshot().status).toBe("idle");
  expect(speech.cancel).toHaveBeenCalled();
  expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(false);
});

it("clears active playback when manual read-aloud pauses or stops via ReadAloudBar", async () => {
  using speech = stubSpeechSynthesis();
  const reading = readAloudController.toggle("msg-2", "Second manual reply.", SYSTEM_SETTINGS);
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(true);

  readAloudController.pause();
  expect(readAloudController.getSnapshot().status).toBe("paused");
  expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(false);

  await readAloudController.resume();
  expect(readAloudController.getSnapshot().status).toBe("playing");
  expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(true);

  await using screen = await render(<ReadAloudBar />);
  await userEvent.click(screen.getByRole("button", { name: "Stop reading" }));
  await reading;
  expect(readAloudController.getSnapshot().status).toBe("idle");
  expect(appAtomRegistry.get(readAloudActiveAtom)).toBe(false);
  speech.finish();
});
