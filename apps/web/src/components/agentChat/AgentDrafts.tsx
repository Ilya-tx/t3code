import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { createContext, type ReactNode, useContext, useState } from "react";
import { createStore, useStore } from "zustand";

import type { ComposerDeliveryMode } from "./types";

interface Draft {
  readonly text?: string;
  readonly mode?: ComposerDeliveryMode;
  readonly answers?: Record<string, PendingUserInputDraftAnswer>;
  readonly busy?: boolean;
}

const blank: Draft = {};
const makeDrafts = () => createStore<ReadonlyMap<string, Draft>>(() => new Map());
const Drafts = createContext<ReturnType<typeof makeDrafts> | null>(null);

// Unsent answers live only until this page closes. The feed and worker view edit the same request.
export function AgentDrafts({ children }: { readonly children: ReactNode }) {
  const [store] = useState(makeDrafts);
  return <Drafts.Provider value={store}>{children}</Drafts.Provider>;
}

export function useAgentDraft(target: {
  readonly environmentId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly requestId?: string | undefined;
}) {
  const page = useContext(Drafts);
  const [store] = useState(() => page ?? makeDrafts());
  const key = JSON.stringify([target.environmentId, target.threadId, target.requestId]);
  const draft = useStore(store, (state) => state.get(key) ?? blank);
  const update = (patch: Draft | null) => {
    store.setState((current) => {
      const next = new Map(current);
      if (patch === null) next.delete(key);
      else next.set(key, { ...current.get(key), ...patch });
      return next;
    }, true);
  };
  return [draft, update] as const;
}
