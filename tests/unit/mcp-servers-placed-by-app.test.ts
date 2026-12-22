import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Backend } from '../../apps/desktop/backend/backend';

/** The app puts MCP servers without a collection into "MCP servers" and tells the window, so the sidebar shows them there. */
type Server = { id: string; collectionId?: string; folderId?: string; folder?: string };
const open: Backend[] = [];
afterEach(async () => {
  for (const be of open.splice(0)) await be.dispose();
});

function fresh() {
  const events: Array<{ channel: string; payload: { kinds?: string[] } }> = [];
  const be = new Backend({ appDir: mkdtempSync(join(tmpdir(), 'tp-mcp-placed-')), emit: (channel, payload) => events.push({ channel, payload: payload as { kinds?: string[] } }), noMonitors: true });
  open.push(be);
  const root = (be as unknown as { store: { root: string } }).store.root;
  const call = <T>(m: string, p: unknown = {}) => be.invoke(m, p) as Promise<T>;
  return { root, call, events };
}
const OLD = { schemaVersion: '1.0', servers: [{ id: 'a', name: 'A', transport: 'streamable-http', url: 'https://a.example.test/mcp', folder: 'Docs' }, { id: 'b', name: 'B', transport: 'streamable-http', url: 'https://b.example.test/mcp' }] };

describe('MCP servers without a collection, in the app', () => {
  it('are placed when the list is read, and the window hears that collections changed', async () => {
    const { root, call, events } = fresh();
    writeFileSync(join(root, 'mcp-servers.json'), JSON.stringify(OLD));
    const servers = await call<Server[]>('mcp.servers');
    expect(servers.map((s) => [s.id, s.collectionId, s.folderId])).toEqual([
      ['a', 'mcp-servers', 'mcp-fld-docs'],
      ['b', 'mcp-servers', undefined],
    ]);
    expect((await call<Array<{ id: string }>>('col.tree')).map((c) => c.id)).toContain('mcp-servers');
    expect(events.some((e) => e.channel === 'data.changed' && e.payload.kinds?.includes('collections'))).toBe(true);
    // a second look writes nothing
    const before = readFileSync(join(root, 'mcp-servers.json'), 'utf8');
    await call('mcp.servers');
    expect(readFileSync(join(root, 'mcp-servers.json'), 'utf8')).toBe(before);
  });

  it('a server saved without a place comes back with one', async () => {
    const { call } = fresh();
    const saved = await call<Server[]>('mcp.saveServers', { servers: [{ id: 'n', name: 'New', transport: 'streamable-http', url: 'https://n.example.test/mcp' }] });
    expect(saved).toMatchObject([{ id: 'n', collectionId: 'mcp-servers' }]);
  });

  it('deleting the collection takes its servers, restoring it brings them back', async () => {
    const { root, call } = fresh();
    writeFileSync(join(root, 'mcp-servers.json'), JSON.stringify(OLD));
    await call('mcp.servers');
    await call('col.delete', { id: 'mcp-servers' });
    expect(await call('mcp.servers')).toEqual([]);
    const [entry] = await call<Array<{ id: string; kind: string }>>('trash.list');
    await call('trash.restore', { id: entry!.id });
    expect((await call<Server[]>('mcp.servers')).map((s) => [s.id, s.folderId])).toEqual([
      ['a', 'mcp-fld-docs'],
      ['b', undefined],
    ]);
  });
});
