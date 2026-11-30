import { useEffect } from 'react';
import { usePageContextStore, type PageContext } from '@/stores/pageContextStore';

/** Tells Haive what this page has open, while it is open. Pass null when nothing is. */
export function usePageContext(context: PageContext | null): void {
  const setContext = usePageContextStore((s) => s.setContext);
  const clearContext = usePageContextStore((s) => s.clearContext);
  const kind = context?.kind;
  const id = context?.id;
  const label = context?.label;
  useEffect(() => {
    if (!kind || !id) return;
    setContext({ kind, id, ...(label ? { label } : {}) });
    return () => clearContext(id);
  }, [kind, id, label, setContext, clearContext]);
}
