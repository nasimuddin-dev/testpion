import { useCallback, useEffect, useState } from 'react';
import { call, on } from '../api';
import { useApp } from '../store';
import type { LibraryItem } from '../types';
import type { SavedPrompt } from '../views/ai/common';

export type SharedPrompt = LibraryItem<SavedPrompt> & { shared: string };

/** The saved AI prompts other workspaces' folders give (workspace.json `shared`, kind prompts): read again when they change. */
export function useSharedPrompts(): { items: SharedPrompt[]; reload(): Promise<void> } {
  const [items, setItems] = useState<SharedPrompt[]>([]);
  const workspace = useApp((s) => s.workspace?.id);
  const reload = useCallback(() => call<SharedPrompt[]>('ws.sharedPrompts').then(setItems, () => undefined), []);
  useEffect(() => {
    void reload();
    const offs = [on<{ kinds?: string[] }>('data.changed', (e) => void (e?.kinds?.includes('prompts') && reload())), on('workspace.changedOnDisk', () => void reload())];
    return () => offs.forEach((off) => off());
  }, [reload, workspace]);
  return { items, reload };
}
