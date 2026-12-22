import type { AtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

/** The slice of an environment RPC command a slot calls; tests pass plain fakes. */
export interface Phase2Command<Input, Success> extends AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: Input },
  Success,
  unknown
> {
  readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
}
