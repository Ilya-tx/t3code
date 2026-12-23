import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

import type { Phase2Command } from "./phase2UiState";

const permitted = Atom.make(true);

/** A stand-in environment command that records each call and answers with `respond`. */
export function fakeCommand<Input, Success, E>(
  respond: (input: Input) => Effect.Effect<Success, E>,
  permission: Atom.Atom<boolean> = permitted,
) {
  const calls: Array<{ readonly environmentId: EnvironmentId; readonly input: Input }> = [];
  const completed = { count: 0 };
  const command: Phase2Command<Input, Success> = {
    label: "phase2:fake-command",
    run: (_registry, target) =>
      Effect.suspend(() => {
        calls.push(target);
        return respond(target.input);
      }).pipe(Effect.ensuring(Effect.sync(() => completed.count++))),
    permissionAtom: () => permission,
  };
  return { command, calls, completed };
}
