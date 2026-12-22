import { useEffect, useRef } from 'react';
import type { ItemRef } from '@testpion/shared';
import { promptText } from '../store';
import type { MenuItem } from '../components/ui';
import { openItemMenu } from './item-menu';
import type { NodeMenuCtx } from './node-menu';

/**
 * The ⋯ of an open request (its breadcrumb) is the menu of its row in the Collections tree. What a row can do (move,
 * duplicate, delete with Undo …) lives with the tree, so the tree offers its rows' menus here and the editors ask for
 * theirs. With the sidebar hidden there is no tree: the menu then has what works without one (open in a new tab, rename,
 * copy link, git, save as test).
 */
type Find = (ref: ItemRef) => NodeMenuCtx | undefined;
const sources = new Set<Find>();

/** Offer the menus of a tree's rows while it is on screen. */
export function useRowMenus(find: Find): void {
  const latest = useRef(find);
  latest.current = find;
  useEffect(() => {
    const ask: Find = (ref) => latest.current(ref);
    sources.add(ask);
    return () => void sources.delete(ask);
  }, []);
}

/** The menu of a saved request open in an editor; `rename` and `saveAsTest` act on what the editor shows. */
export function openRequestMenu(kind: 'request' | 'grpc-call' | 'ws-connection', ref: ItemRef, o: { name: string; rename(name: string): unknown; saveAsTest?(): void }): MenuItem[] {
  let row: NodeMenuCtx | undefined;
  for (const find of sources) if ((row = find(ref))) break;
  return openItemMenu(kind, {
    ...row,
    ref,
    name: o.name,
    on: {
      ...row?.on,
      ...(o.saveAsTest ? { testFile: o.saveAsTest } : {}),
      rename: async () => {
        const name = (await promptText('Rename', { message: 'Name', value: o.name, okLabel: 'Rename' }))?.trim();
        if (name && name !== o.name) await o.rename(name);
      },
    },
  });
}
