import { useEffect, useState } from 'react';
import { call } from '../api';
import type { AuthConfig, Collection, CollectionNode, KeyValue } from '../types';
import { useCollectionTree } from './collections-store';

/** The auth a request gets from its folders and its collection, and where it comes from. */
export interface InheritedAuth {
  auth: AuthConfig;
  /** `folder "Admin"` or `collection "Pets API"`. */
  from: string;
}

const own = (a: AuthConfig | undefined): a is AuthConfig => !!a && a.type !== 'inherit';

type Folder = Extract<CollectionNode, { kind: 'folder' }>;

/** The folders around a request, the outermost first. */
function foldersAround(c: Collection, requestId: string): Folder[] {
  const chain: Folder[] = [];
  const walk = (nodes: CollectionNode[], trail: typeof chain): boolean => {
    for (const n of nodes) {
      if (n.kind === 'folder') {
        if (walk(n.items, [...trail, n])) return true;
      } else if (n.id === requestId) {
        chain.push(...trail);
        return true;
      }
    }
    return false;
  };
  walk(c.items, []);
  return chain;
}

/** The nearest folder (from the request's own up) or the collection that has an auth of its own. */
export function inheritedAuthOf(c: Collection, requestId: string): InheritedAuth | undefined {
  for (const f of foldersAround(c, requestId).reverse()) if (own(f.auth)) return { auth: f.auth, from: `folder "${f.name}"` };
  if (own(c.auth)) return { auth: c.auth, from: `collection "${c.name}"` };
  return undefined;
}

/**
 * What a request with "Inherit" really gets: its folders' and its collection's auth, read from the saved collection and
 * kept current when it changes. Undefined for a request outside a collection, or when nothing up the chain has one.
 */
export function useInheritedAuth(collectionId: string | undefined, requestId: string | undefined, enabled = true): InheritedAuth | undefined {
  return useInherited(collectionId, requestId, enabled, inheritedAuthOf);
}

/** What a request's folders and collection say about its automatic headers: the headers they send, and which they leave out. */
export interface InheritedHeaderChoices {
  headers: KeyValue[];
  omitHeaders?: string[];
}

/** (as core's runner/folder-defaults.ts: a disabled header of an inner level switches an outer one off; the nearest list of left-out names is the one that counts) */
export function inheritedHeaderChoicesOf(c: Collection, requestId: string): InheritedHeaderChoices {
  const levels = [c, ...foldersAround(c, requestId)];
  const headers = new Map<string, KeyValue>();
  for (const h of levels.flatMap((l) => l.headers ?? [])) {
    if (!h.key) continue;
    if (h.enabled === false) headers.delete(h.key.toLowerCase());
    else headers.set(h.key.toLowerCase(), h);
  }
  return { headers: [...headers.values()], omitHeaders: levels.map((l) => l.settings?.omitHeaders).findLast((o) => o !== undefined) };
}

export const useInheritedHeaderChoices = (collectionId: string | undefined, requestId: string | undefined, enabled = true): InheritedHeaderChoices | undefined => useInherited(collectionId, requestId, enabled, inheritedHeaderChoicesOf);

/** Read something of the saved collection for a request in it, again whenever the collection is saved. `read` must be a constant. */
function useInherited<T>(collectionId: string | undefined, requestId: string | undefined, enabled: boolean, read: (c: Collection, requestId: string) => T | undefined): T | undefined {
  // the outline changes whenever the collection is saved: read it again then
  const outline = useCollectionTree().find((c) => c.id === collectionId);
  const [found, setFound] = useState<T>();
  useEffect(() => {
    if (!enabled || !collectionId || !requestId || !outline) return setFound(undefined);
    let live = true;
    void call<Collection>('col.get', { id: collectionId }).then(
      (c) => live && setFound(read(c, requestId)),
      () => live && setFound(undefined),
    );
    return () => void (live = false);
  }, [enabled, collectionId, requestId, outline, read]);
  return found;
}
