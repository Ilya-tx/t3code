import { useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useId, useState } from "react";

import {
  MAX_PROFILE_NAME_LENGTH,
  MAX_PROFILE_INSTRUCTIONS_LENGTH,
  MAX_PROFILE_NOTES_LENGTH,
  useAgentProfileStore,
  type AgentProfile,
  type AgentProfileScope,
} from "../../agentProfileStore";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";

interface PresetDraft {
  readonly id?: string;
  readonly name: string;
  readonly instructions: string;
  readonly notes: string;
}

const EMPTY_DRAFT: PresetDraft = { name: "", instructions: "", notes: "" };

export interface AgentPresetsProps {
  readonly scope: AgentProfileScope;
  readonly disabled: boolean;
  readonly onInsert: (text: string) => void;
}

/** Saved worker instructions for one project on this device. Inserting only hands text back. */
export function AgentPresets(props: AgentPresetsProps) {
  // A different project starts clean instead of carrying a half-edited form across.
  return (
    <AgentPresetsForScope
      key={JSON.stringify([props.scope.environmentId, props.scope.projectId])}
      {...props}
    />
  );
}

function AgentPresetsForScope({ scope, disabled, onInsert }: AgentPresetsProps) {
  const gt = useGT();
  const profiles = useAgentProfileStore((state) => state.getProfiles(scope));
  const saveProfile = useAgentProfileStore((state) => state.saveProfile);
  const removeProfile = useAgentProfileStore((state) => state.removeProfile);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [includeNotes, setIncludeNotes] = useState(false);
  const [draft, setDraft] = useState<PresetDraft | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const selected = profiles.find((profile) => profile.id === selectedId) ?? null;

  const select = (profile: AgentProfile) => {
    const next = profile.id === selectedId ? null : profile.id;
    setSelectedId(next);
    setIncludeNotes(false);
    setConfirmingDelete(false);
  };

  const openForm = (next: PresetDraft) => {
    setDraft(next);
    setSaveFailed(false);
    setConfirmingDelete(false);
  };

  const closeForm = () => {
    setDraft(null);
    setSaveFailed(false);
  };

  const insert = (profile: AgentProfile) => {
    if (disabled) return;
    const notes = includeNotes ? profile.notes : "";
    onInsert(notes.length > 0 ? `${profile.instructions}\n\n${notes}` : profile.instructions);
  };

  const remove = (profile: AgentProfile) => {
    removeProfile(scope, profile.id);
    setConfirmingDelete(false);
    setSelectedId(null);
  };

  const save = (current: PresetDraft) => {
    const saved = saveProfile(scope, current);
    if (saved === null) {
      setSaveFailed(true);
      return;
    }
    closeForm();
    setSelectedId(saved.id);
    setIncludeNotes(false);
  };

  return (
    <div className="flex max-h-[min(65dvh,32rem)] flex-col gap-2 overflow-y-auto overscroll-contain">
      <p className="text-xs text-muted-foreground">
        {gt`Saved on this device for this project. Nothing is sent until you send the draft.`}
      </p>

      {draft ? (
        <PresetForm
          draft={draft}
          saveFailed={saveFailed}
          onChange={(next) => {
            setDraft(next);
            setSaveFailed(false);
          }}
          onCancel={closeForm}
          onSave={save}
        />
      ) : (
        <>
          {profiles.length === 0 ? (
            <p className="text-xs text-muted-foreground">{gt`No presets yet.`}</p>
          ) : (
            <ul className="flex flex-col gap-0.5" aria-label={gt`Presets`}>
              {profiles.map((profile) => (
                <li key={profile.id}>
                  <button
                    type="button"
                    aria-expanded={profile.id === selected?.id}
                    onClick={() => select(profile)}
                    className={cn(
                      "w-full truncate rounded-md px-2 py-1 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                      profile.id === selected?.id && "bg-accent",
                    )}
                  >
                    {profile.name}
                  </button>
                </li>
              ))}
            </ul>
          )}

          {selected ? (
            <div className="flex flex-col gap-2 rounded-md border border-border p-2">
              <p className="max-h-32 overflow-y-auto text-xs whitespace-pre-wrap wrap-anywhere text-foreground">
                {selected.instructions}
              </p>
              {selected.notes.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <Label>
                    <Checkbox
                      checked={includeNotes}
                      onCheckedChange={(checked) => setIncludeNotes(checked)}
                    />
                    {gt`Include project notes`}
                  </Label>
                  <p
                    className={cn(
                      "max-h-24 overflow-y-auto text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground",
                      !includeNotes && "opacity-64",
                    )}
                  >
                    {selected.notes}
                  </p>
                </div>
              ) : null}

              {confirmingDelete ? (
                <div className="flex flex-wrap items-center gap-2" role="group">
                  <span className="min-w-0 flex-1 text-xs wrap-anywhere">
                    {gt`Delete ${{ name: selected.name }}?`}
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    autoFocus
                    onClick={() => setConfirmingDelete(false)}
                  >
                    {gt({ context: "verb, cancel deleting a preset" })`Keep`}
                  </Button>
                  <Button size="xs" variant="destructive" onClick={() => remove(selected)}>
                    {gt`Delete preset`}
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-1">
                  <Button size="xs" disabled={disabled} onClick={() => insert(selected)}>
                    {gt`Insert in draft`}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    className="ml-auto"
                    onClick={() => openForm(selected)}
                  >
                    {gt({ context: "verb, edit a preset" })`Edit`}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost-destructive"
                    onClick={() => setConfirmingDelete(true)}
                  >
                    {gt({ context: "verb, delete a preset" })`Delete`}
                  </Button>
                </div>
              )}
            </div>
          ) : null}

          <Button
            size="xs"
            variant="outline"
            className="self-start"
            onClick={() => openForm(EMPTY_DRAFT)}
          >
            <PlusIcon />
            {gt`New preset`}
          </Button>
        </>
      )}
    </div>
  );
}

function PresetForm({
  draft,
  saveFailed,
  onChange,
  onCancel,
  onSave,
}: {
  readonly draft: PresetDraft;
  readonly saveFailed: boolean;
  readonly onChange: (next: PresetDraft) => void;
  readonly onCancel: () => void;
  readonly onSave: (draft: PresetDraft) => void;
}) {
  const gt = useGT();
  const nameId = useId();
  const instructionsId = useId();
  const notesId = useId();
  const canSave = draft.name.trim().length > 0 && draft.instructions.trim().length > 0;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (canSave) onSave(draft);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      // The form is the innermost thing to close; the drawer stays open.
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (canSave) onSave(draft);
    }
  };

  return (
    <form className="flex flex-col gap-2" onSubmit={submit} onKeyDown={onKeyDown}>
      <div className="flex flex-col gap-1">
        <Label htmlFor={nameId}>{gt`Preset name`}</Label>
        <Input
          id={nameId}
          size="sm"
          autoFocus
          value={draft.name}
          maxLength={MAX_PROFILE_NAME_LENGTH}
          onChange={(event) => onChange({ ...draft, name: event.target.value })}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={instructionsId}>{gt`Instructions`}</Label>
        <Textarea
          id={instructionsId}
          size="sm"
          rows={3}
          value={draft.instructions}
          maxLength={MAX_PROFILE_INSTRUCTIONS_LENGTH}
          onChange={(event) => onChange({ ...draft, instructions: event.target.value })}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={notesId}>{gt`Project notes (optional)`}</Label>
        <Textarea
          id={notesId}
          size="sm"
          rows={2}
          value={draft.notes}
          maxLength={MAX_PROFILE_NOTES_LENGTH}
          aria-describedby={`${notesId}-hint`}
          onChange={(event) => onChange({ ...draft, notes: event.target.value })}
        />
        <p id={`${notesId}-hint`} className="text-xs text-muted-foreground">
          {draft.notes.length > MAX_PROFILE_NOTES_LENGTH * 0.9
            ? gt`${{ used: draft.notes.length }} of ${{ max: MAX_PROFILE_NOTES_LENGTH }} characters. Added to a draft only when you include them.`
            : gt`Added to a draft only when you include them.`}
        </p>
      </div>
      {saveFailed ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {gt`Couldn't save on this device. Your text is still here.`}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-1">
        <Button type="button" size="xs" variant="ghost" onClick={onCancel}>
          {gt`Cancel`}
        </Button>
        <Button type="submit" size="xs" disabled={!canSave}>
          {gt`Save preset`}
        </Button>
      </div>
    </form>
  );
}
