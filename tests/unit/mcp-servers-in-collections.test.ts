import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listTrash, placeLooseServers, purgeTrash, removeItem, restoreFromTrash, WorkspaceStore, type McpServerConfig } from '../../packages/core/src/index.js';
import { tempDir } from '../helpers.js';

// An MCP server belongs to a collection, like every other saved request: one that names none (an older version, a file
// edited by hand) is placed in the collection "MCP servers", in a folder named after the folder it had.
const tmp = tempDir('tp-mcp-home-');
const stores: WorkspaceStore[] = [];
afterAll(() => {
  for (const s of stores)
    try {
      s.close();
    } catch {
      /* closed by the test */
    }
  tmp.cleanup();
});
const fresh = (name: string) => {
  const s = WorkspaceStore.create(join(tmp.dir, name), name);
  stores.push(s);
  return s;
};
const server = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), transport: 'mock', mockFile: `mocks/${id}.yaml`, ...extra }) as McpServerConfig;
const collection = (id: string, name: string, items: unknown[] = []) => ({ schemaVersion: '1.0', id, name, version: 0, variables: [], updatedAt: '', items }) as never;
const at = (s: WorkspaceStore, id: string) => s.getMcpServers().find((x) => x.id === id)!;

describe('placeLooseServers', () => {
  it('puts servers without a collection into "MCP servers", their folders as its folders', () => {
    const s = fresh('group');
    s.saveCollection(collection('pay', 'Payments'));
    s.saveMcpServers([server('a', { folder: 'Mocks' }), server('b'), server('c', { folder: 'Docs & search' }), server('d', { collectionId: 'pay' }), server('e', { folder: 'Mocks' })]);
    expect(placeLooseServers(s)).toEqual({ moved: 4, collection: { id: 'mcp-servers', name: 'MCP servers', created: true } });
    const home = s.getCollection('mcp-servers');
    expect(home.items.map((n) => [n.kind, n.id, n.name])).toEqual([
      ['folder', 'mcp-fld-mocks', 'Mocks'],
      ['folder', 'mcp-fld-docs-search', 'Docs & search'],
    ]);
    expect(at(s, 'a')).toEqual(server('a', { collectionId: 'mcp-servers', folderId: 'mcp-fld-mocks' }));
    expect(at(s, 'b')).toEqual(server('b', { collectionId: 'mcp-servers' }));
    expect(at(s, 'e')).toMatchObject({ folderId: 'mcp-fld-mocks' });
    // one that is in a collection stays there, and the list keeps its order
    expect(at(s, 'd')).toEqual(server('d', { collectionId: 'pay' }));
    expect(s.getMcpServers().map((x) => x.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('writes nothing the second time, and two people get the same files', () => {
    const list = [server('a', { folder: 'Mocks' }), server('b')];
    const [x, y] = [fresh('one'), fresh('two')];
    for (const s of [x, y]) (s.saveMcpServers(list), placeLooseServers(s));
    const file = (s: WorkspaceStore, rel: string) => readFileSync(join(s.root, rel), 'utf8');
    expect(file(x, 'mcp-servers.json')).toBe(file(y, 'mcp-servers.json'));
    expect(x.getCollection('mcp-servers').items).toEqual(y.getCollection('mcp-servers').items);
    const before = file(x, 'collections/mcp-servers.json') + file(x, 'mcp-servers.json');
    expect(placeLooseServers(x, { gone: true })).toEqual({ moved: 0 });
    expect(file(x, 'collections/mcp-servers.json') + file(x, 'mcp-servers.json')).toBe(before);
  });

  it('uses the collection and the folder that are there, and never takes over another collection', () => {
    const s = fresh('reuse');
    s.saveCollection(collection('tools', 'MCP servers', [{ kind: 'folder', id: 'mine', name: 'Mocks', items: [] }]));
    s.saveMcpServers([server('a', { folder: 'Mocks' })]);
    expect(placeLooseServers(s).collection).toEqual({ id: 'tools', name: 'MCP servers', created: false });
    expect(at(s, 'a')).toMatchObject({ collectionId: 'tools', folderId: 'mine' });
    expect(s.getCollection('tools').items).toHaveLength(1);
  });

  it('a server whose collection is not there moves only when asked (a pull may still be writing it)', () => {
    const s = fresh('gone');
    s.saveMcpServers([server('a', { collectionId: 'arriving', folderId: 'f', after: 'r' })]);
    expect(placeLooseServers(s)).toEqual({ moved: 0 });
    expect(placeLooseServers(s, { gone: true }).moved).toBe(1);
    expect(at(s, 'a')).toEqual(server('a', { collectionId: 'mcp-servers' }));
  });
});

describe('a collection and its MCP servers', () => {
  it('are deleted together and come back together', () => {
    const s = fresh('trash');
    s.saveCollection(collection('api', 'API'));
    s.saveMcpServers([server('a', { collectionId: 'api', folderId: 'f' }), server('b', { collectionId: 'other' })]);
    s.deleteCollection('api');
    expect(s.getMcpServers().map((x) => x.id)).toEqual(['b']);
    const entry = listTrash(s).find((t) => t.itemId === 'api')!;
    expect(entry.size).toBe(1);
    // the id is taken again meanwhile: the restored one gets its own, and both stay
    s.saveMcpServers([...s.getMcpServers(), server('a', { collectionId: 'other' })]);
    restoreFromTrash(s, entry.id);
    expect(s.getMcpServers()).toHaveLength(3);
    const back = s.getMcpServers().find((x) => x.collectionId === 'api')!;
    expect(back).toMatchObject({ folderId: 'f', name: 'A (restored)' });
    expect(back.id).not.toBe('a');
    expect((s.getCollection('api') as unknown as Record<string, unknown>).trashedServers).toBeUndefined();
    s.deleteCollection('api');
    purgeTrash(s);
    expect(s.getMcpServers().map((x) => x.id)).toEqual(['b', 'a']);
  });

  it('a server restored after its collection is gone is placed again, not lost from the sidebar', () => {
    const s = fresh('orphan');
    s.saveCollection(collection('api', 'API'));
    s.saveMcpServers([server('a', { collectionId: 'api' })]);
    const { trashId } = removeItem(s, { kind: 'mcp-server', serverId: 'a' });
    s.deleteCollection('api');
    restoreFromTrash(s, trashId);
    expect(at(s, 'a')).toEqual(server('a'));
    placeLooseServers(s);
    expect(at(s, 'a').collectionId).toBe('mcp-servers');
  });
});
