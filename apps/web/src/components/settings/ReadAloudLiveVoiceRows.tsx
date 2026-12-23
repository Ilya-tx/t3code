import { DEFAULT_READ_ALOUD_CLEANUP_PROMPT } from "@t3tools/contracts/liveVoiceReadAloud";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

// How long a hands-free turn waits after the person stops talking.
const HANDS_FREE_PAUSES: ReadonlyArray<{ ms: number; label: string | Msg }> = [
  { ms: 900, label: msg({ context: "pause before a spoken message is sent" })`Short` },
  { ms: 1_400, label: msg({ context: "pause before a spoken message is sent" })`Normal` },
  { ms: 2_200, label: msg({ context: "pause before a spoken message is sent" })`Long` },
  { ms: 3_200, label: msg({ context: "pause before a spoken message is sent" })`Very long` },
];

/** Rewrites each reply as speech before it is read; its instructions show while it is on. */
export function SpeakableRepliesRows() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const enabled = useClientSettings((settings) => settings.readAloudCleanupEnabled);
  const prompt = useClientSettings((settings) => settings.readAloudCleanupPrompt);
  return (
    <>
      <SettingsRow
        {...setting("read-aloud-cleanup")}
        description={gt`Turns Markdown, file paths, and jargon into natural spoken English before a reply is read aloud. Sends each finished reply to the cleanup model.`}
        control={
          <Switch
            aria-label={gt`Make replies speakable`}
            checked={enabled}
            onCheckedChange={(checked) =>
              void updateClientSettings({ readAloudCleanupEnabled: checked })
            }
          />
        }
      />
      {enabled ? (
        <SettingsRow
          title={gt`Instructions`}
          description={
            prompt.mode === "custom"
              ? gt`Your own instructions for spoken replies.`
              : gt`Keep every verdict, number, and question; drop code, paths, and links.`
          }
          control={
            <Select
              value={prompt.mode}
              onValueChange={(value) => {
                if (value === "default" || value === "custom")
                  void updateClientSettings({
                    readAloudCleanupPrompt: {
                      mode: value,
                      customInstructions:
                        value === "custom" && !prompt.customInstructions.trim()
                          ? DEFAULT_READ_ALOUD_CLEANUP_PROMPT
                          : prompt.customInstructions,
                    },
                  });
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Read-aloud cleanup instructions`}>
                <SelectValue>{prompt.mode === "custom" ? gt`Custom` : gt`Built-in`}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="default">
                  <T>Built-in</T>
                </SelectItem>
                <SelectItem value="custom">
                  <T>Custom</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        >
          {prompt.mode === "custom" ? (
            <div className="mt-3 pb-2">
              <Textarea
                aria-label={gt`Custom read-aloud cleanup instructions`}
                maxLength={10_000}
                value={prompt.customInstructions}
                onChange={(event) =>
                  void updateClientSettings({
                    readAloudCleanupPrompt: {
                      mode: "custom",
                      customInstructions: event.target.value,
                    },
                  })
                }
              />
            </div>
          ) : null}
        </SettingsRow>
      ) : null}
    </>
  );
}

/** Live voice listens for the next message once a reply has been read; its pause shows while on. */
export function HandsFreeRows() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const enabled = useClientSettings((settings) => settings.readAloudHandsFree);
  const silenceMs = useClientSettings((settings) => settings.readAloudHandsFreeSilenceMs);
  return (
    <>
      <SettingsRow
        {...setting("read-aloud-hands-free")}
        description={gt`With live voice on, listens for your next message and sends it when you stop talking. The microphone stays off while the agent works and while a reply is read aloud.`}
        control={
          <Switch
            aria-label={gt`Hands-free conversation`}
            checked={enabled}
            onCheckedChange={(checked) =>
              void updateClientSettings({ readAloudHandsFree: checked })
            }
          />
        }
      />
      {enabled ? (
        <SettingsRow
          title={gt`Pause before sending`}
          description={gt`How long you can stop talking before what you said is sent.`}
          control={
            <Select
              value={String(silenceMs)}
              onValueChange={(value) => {
                const next = Number(value);
                if (HANDS_FREE_PAUSES.some((pause) => pause.ms === next))
                  void updateClientSettings({ readAloudHandsFreeSilenceMs: next });
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Pause before sending`}>
                <SelectValue>
                  {messages(
                    (
                      HANDS_FREE_PAUSES.find((pause) => pause.ms === silenceMs) ??
                      HANDS_FREE_PAUSES[1]!
                    ).label,
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {HANDS_FREE_PAUSES.map((pause) => (
                  <SelectItem key={pause.ms} value={String(pause.ms)}>
                    {messages(pause.label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
    </>
  );
}
