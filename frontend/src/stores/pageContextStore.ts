import { create } from 'zustand';

// What the person has open right now — a call, one of Haive's findings, a deal,
// a customer — so a question to Haive about "this call" or "the customer" needs
// no explaining. Only the record's kind and id are sent with a chat message; the
// server reads the record itself, and only if the person may open it
// (backend chat/chat-context.service.ts).
export type PageContextKind = 'call' | 'insight' | 'deal' | 'customer';

export interface PageContext {
  kind: PageContextKind;
  id: string;
  label?: string;
}

interface PageContextState {
  context: PageContext | null;
  setContext: (context: PageContext | null) => void;
  /** Clears it only if it is still this record (a newer page may have set its own). */
  clearContext: (id?: string) => void;
}

export const usePageContextStore = create<PageContextState>((set, get) => ({
  context: null,
  setContext: (context) => set({ context }),
  clearContext: (id) => {
    if (!id || get().context?.id === id) set({ context: null });
  },
}));
