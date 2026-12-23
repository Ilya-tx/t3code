import type { AtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as Atom from "effect/reactivity/Atom";

/** The slice of an environment RPC command a slot calls; tests pass plain fakes. */
export interface Phase2Command<Input, Success> extends AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: Input },
  Success,
  unknown
> {
  readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
}
