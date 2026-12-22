import { existsSync } from 'node:fs';
import type { Collection, CollectionFolder, McpServerConfig } from '../model/types.js';
import { SCHEMA_VERSION } from '../model/types.js';
import { slugify } from '../util/ids.js';
import type { WorkspaceStore } from './workspace.js';

/**
 * An MCP server belongs to a collection, like every other saved request: the sidebar shows it there and nowhere else.
 * Servers are kept in `mcp-servers.json` and point at their collection with `collectionId` (and `folderId`, `after`).
 * One saved by an older version, by hand or by another tool may name none: it goes into the collection "MCP servers",
 * in a folder named after the folder it had in the old list.
 */
export const MCP_HOME = { id: 'mcp-servers', name: 'MCP servers' } as const;

export interface PlacedServers {
  moved: number;
  /** The collection the servers went into (undefined when nothing moved). */
  collection?: { id: string; name: string; created: boolean };
}

/** Whether a collection's file is there (readable or not: one that cannot be read still holds its servers). */
export const hasCollectionFile = (store: Pick<WorkspaceStore, 'path'>, id: string): boolean => existsSync(store.path('collections', `${slugify(id)}.json`));

/**
 * Put every MCP server that names no collection into "MCP servers". `gone`: also the ones whose collection is no longer
 * there. That is for opening a workspace, not for a look at an open one: while git is writing a pull, a server's new
 * collection may not be on disk yet.
 * The ids come from the names, not from chance: two people who open the same older workspace write the same files, so
 * git has nothing to merge. Idempotent: a second call writes nothing.
 */
export function placeLooseServers(store: WorkspaceStore, o: { gone?: boolean } = {}): PlacedServers {
  const servers = store.getMcpServers();
  const isLoose = (s: McpServerConfig) => !s.collectionId || (!!o.gone && !hasCollectionFile(store, s.collectionId) && !live().has(s.collectionId));
  let ids: Set<string> | undefined;
  // (listed only when a server's file is not where its id says: a collection file may have another name)
  const live = () => (ids ??= new Set(store.listCollections().map((c) => c.id)));
  const loose = servers.filter(isLoose);
  if (!loose.length) return { moved: 0 };

  const listed = store.listCollections();
  const existing = listed.find((c) => c.id === MCP_HOME.id && !c.problem) ?? listed.find((c) => c.name === MCP_HOME.name && !c.problem);
  let home: Collection;
  if (existing) home = store.getCollection(existing.id);
  else {
    let id: string = MCP_HOME.id;
    for (let n = 2; hasCollectionFile(store, id) || listed.some((c) => c.id === id); n++) id = `${MCP_HOME.id}-${n}`;
    home = { schemaVersion: SCHEMA_VERSION, id, name: MCP_HOME.name, version: 0, variables: [], items: [], updatedAt: new Date().toISOString() };
  }
  const folderIds = new Map<string, string>();
  const items = [...home.items];
  const taken = new Set<string>();
  const walk = (nodes: Collection['items']): void => nodes.forEach((n) => (taken.add(n.id), n.kind === 'folder' && walk(n.items)));
  walk(items);
  for (const name of new Set(loose.map((s) => s.folder?.trim()).filter((x): x is string => !!x))) {
    const there = items.find((n): n is CollectionFolder => n.kind === 'folder' && n.name === name);
    if (there) {
      folderIds.set(name, there.id);
      continue;
    }
    const base = `mcp-fld-${slugify(name) || 'folder'}`;
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    taken.add(id);
    items.push({ kind: 'folder', id, name, items: [] });
    folderIds.set(name, id);
  }
  // the collection first: a failure in between leaves the servers as they were, to be placed the next time
  if (!existing || items.length !== home.items.length) store.saveCollection({ ...home, items });
  const moving = new Set(loose);
  store.saveMcpServers(
    servers.map((s) => {
      if (!moving.has(s)) return s;
      const { folder, folderId: _folderId, after: _after, ...rest } = s;
      const folderId = folder?.trim() ? folderIds.get(folder.trim()) : undefined;
      return { ...rest, collectionId: home.id, ...(folderId ? { folderId } : {}) } as McpServerConfig;
    }),
  );
  return { moved: loose.length, collection: { id: home.id, name: home.name, created: !existing } };
}

/** A server without its place when the collection it names is not there (restored or imported on its own): it is placed again like a new one. */
export function withLivePlace<S extends McpServerConfig>(store: Pick<WorkspaceStore, 'path'>, s: S): S {
  if (!s.collectionId || hasCollectionFile(store, s.collectionId)) return s;
  const { collectionId: _c, folderId: _f, after: _a, ...rest } = s;
  return rest as S;
}
