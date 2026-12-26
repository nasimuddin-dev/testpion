import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addressOf, checkIntegrity, expireSaves, itemHistory, keepSave, listSaves, readSave, repairIntegrity, restoreItemVersion, saveBurst, undoJournal, WorkspaceStore } from '../../packages/core/src/index.js';
import { workspaceAttention } from '../../packages/core/src/storage/attention.js';
import { tempDir } from '../helpers';

/** Earlier saves on this computer (storage/local-saves.ts) and the check and repair of the workspace files (storage/integrity.ts). */
const home = tempDir('tp-local-saves-');
let n = 0;
let store: WorkspaceStore;
const burst = saveBurst.ms;
beforeAll(() => void (saveBurst.ms = 0));
afterAll(() => {
  saveBurst.ms = burst;
  store?.close();
  home.cleanup();
});
beforeEach(() => {
  store?.close();
  store = WorkspaceStore.create(join(home.dir, `ws${++n}`), 'Saves');
});
const req = (id: string, url: string) => ({ kind: 'http', id, name: id, request: { method: 'GET', url, headers: [], query: [] } });
const col = (items: unknown[], id = 'shop') => ({ schemaVersion: '1.0', id, name: 'Shop', version: 0, variables: [], items, updatedAt: '' }) as never;
const file = 'collections/shop.json';
const abs = (f: string) => join(store.root, ...f.split('/'));
const json = (f: string) => JSON.parse(readFileSync(abs(f), 'utf8'));

describe('earlier saves', () => {
  it('keeps the version before each save, and puts one request back without a git repository', async () => {
    store.saveCollection(col([req('a', 'https://x.test/1'), req('b', 'https://x.test/b')]));
    expect(listSaves(store.root, file)).toEqual([]);
    store.saveCollection(col([req('a', 'https://x.test/2'), req('b', 'https://x.test/b')]));
    store.saveCollection(col([req('a', 'https://x.test/2'), req('b', 'https://x.test/b2')]));
    expect(listSaves(store.root, file)).toHaveLength(2);
    const h = await itemHistory(store.root, addressOf(file, 'a'), 30, { saves: true });
    // the second save changed only the other request: it is no version of this one
    expect(h.versions).toHaveLength(1);
    const rev = h.versions[0]!.commit.hash;
    expect(rev).toMatch(/^save:/);
    const plan = await restoreItemVersion(store.root, addressOf(file, 'a'), rev, { dryRun: true });
    expect(plan).toMatchObject({ changed: true, applied: false, action: 'replace-item' });
    const done = await restoreItemVersion(store.root, addressOf(file, 'a'), rev);
    const urls = () => json(file).items.map((i: { request: { url: string } }) => i.request.url);
    expect(urls()).toEqual(['https://x.test/1', 'https://x.test/b2']); // the other request keeps its change
    undoJournal(store.root, done.undoId);
    expect(urls()).toEqual(['https://x.test/2', 'https://x.test/b2']);
  });

  it('test files too, by the asynchronous save; a save that is gone says so', async () => {
    store.writeTestFile('login.yaml', 'name: one\n');
    await store.writeTestFileAsync('login.yaml', 'name: two\n');
    const [s] = listSaves(store.root, 'tests/login.yaml');
    expect(readSave(store.root, 'tests/login.yaml', s!.id)).toBe('name: one\n');
    await expect(restoreItemVersion(store.root, addressOf('tests/login.yaml'), 'save:nothing')).rejects.toThrow(/not in that save/);
    expect(readSave(store.root, 'tests/login.yaml', '../../workspace.json')).toBeUndefined();
  });

  it('a burst keeps the version before it, not each step; old ones expire; results and binaries are not kept', () => {
    saveBurst.ms = 10_000;
    try {
      for (let i = 0; i < 5; i++) store.writeTestFile('t.yaml', `name: ${i}\n`);
      const kept = listSaves(store.root, 'tests/t.yaml');
      expect(kept.map((s) => readSave(store.root, 'tests/t.yaml', s.id))).toEqual(['name: 0\n']);
    } finally {
      saveBurst.ms = 0;
    }
    expect(expireSaves(store.root)).toBe(0);
    expect(expireSaves(store.root, Date.now() + 31 * 86_400_000)).toBe(1);
    expect(listSaves(store.root, 'tests/t.yaml')).toEqual([]);
    for (let i = 0; i < 60; i++) {
      writeFileSync(abs('tests/t.yaml'), `name: n${i}\n`);
      keepSave(store.root, 'tests/t.yaml');
    }
    expect(listSaves(store.root, 'tests/t.yaml')).toHaveLength(50);
  });

  it('goes on when the clock was set back, and for saves within one millisecond', () => {
    const at = Date.now();
    for (const [i, now] of [at, at, at - 3_600_000].entries()) {
      writeFileSync(abs('tests/c.yaml'), `name: c${i}\n`);
      expect(keepSave(store.root, 'tests/c.yaml', { now })).toBeDefined();
    }
    expect(listSaves(store.root, 'tests/c.yaml')).toHaveLength(3);
  });

  it('a burst is still one version after the clock was set back', () => {
    const now = Date.now();
    const write = (text: string, t: number) => {
      writeFileSync(abs('tests/d.yaml'), text);
      return keepSave(store.root, 'tests/d.yaml', { now: t });
    };
    saveBurst.ms = 10_000;
    try {
      // made an hour ahead, before the clock was corrected
      const id = write('name: before\n', now + 3_600_000)!;
      const kept = readdirSync(join(store.root, '.local', 'saves'), { recursive: true }).map(String).find((f) => f.endsWith(id))!;
      utimesSync(join(store.root, '.local', 'saves', kept), new Date(now + 3_600_000), new Date(now + 3_600_000));
      for (let i = 0; i < 20; i++) write(`name: ${i}\n`, now + i);
      expect(listSaves(store.root, 'tests/d.yaml').map((s) => readSave(store.root, 'tests/d.yaml', s.id))).toEqual(['name: 0\n', 'name: before\n']);
      expect(write('name: later\n', now + 60_000)).toBeDefined();
      expect(listSaves(store.root, 'tests/d.yaml')).toHaveLength(3);
    } finally {
      saveBurst.ms = 0;
    }
  });

  it('a variable made secret leaves no copy of its value', () => {
    const env = (value: string, secret: boolean) => ({ id: 'dev', name: 'dev', variables: [{ key: 'token', value, enabled: true, secret }] }) as never;
    store.saveEnvironment(env('hunter2-plain', false));
    store.saveEnvironment(env('hunter3-plain', false));
    expect(listSaves(store.root, 'environments/dev.json')).toHaveLength(1);
    store.saveEnvironment(env('hunter3-plain', true));
    expect(listSaves(store.root, 'environments/dev.json')).toEqual([]);
    const dir = join(store.root, '.local', 'saves');
    const all = existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), 'utf8')).join('') : '';
    expect(all).not.toContain('hunter');
  });
});

describe('the workspace files are whole', () => {
  it('a new workspace has no findings', () => {
    store.saveCollection(col([req('a', 'https://x.test/1')]));
    expect(checkIntegrity(store)).toMatchObject({ ok: true, findings: [] });
    expect(repairIntegrity(store)).toMatchObject({ ok: true, repaired: [] });
  });

  it('finds and repairs ids used twice and folders that are gone; undo takes it back', async () => {
    store.saveCollection(col([req('a', 'https://x.test/1'), req('a', 'https://x.test/2')]));
    writeFileSync(abs('collections/shop - Copy.json'), readFileSync(abs(file)));
    store.saveLibrary('grpc', { folders: [], items: [{ id: 'g', name: 'Add', collectionId: 'shop', folderId: 'gone', data: {} }, { id: 'h', name: 'Lost', collectionId: 'nowhere', data: {} }] as never });
    const before = readFileSync(abs(file), 'utf8');
    const found = checkIntegrity(store).findings;
    expect(found.map((f) => f.code).sort()).toEqual(['duplicate-id', 'duplicate-id', 'duplicate-id', 'missing-collection', 'missing-folder']);
    expect((await workspaceAttention(store)).filter((p) => p.repair)).toHaveLength(4);
    expect(repairIntegrity(store, { dryRun: true }).repaired).toHaveLength(4);
    expect(readFileSync(abs(file), 'utf8')).toBe(before);
    const r = repairIntegrity(store);
    expect(r.repaired).toHaveLength(4);
    // what has no one right answer stays, with what to do
    expect(r.findings).toEqual([expect.objectContaining({ code: 'missing-collection', todo: expect.any(String) })]);
    expect(json('collections/shop - Copy.json').id).toBe('shop-copy');
    expect(json(file).id).toBe('shop');
    expect(new Set(json(file).items.map((i: { id: string }) => i.id)).size).toBe(2);
    expect(json('library/grpc.json').items[0].folderId).toBeUndefined();
    undoJournal(store.root, r.undoId);
    expect(readFileSync(abs(file), 'utf8')).toBe(before);
  });

  it('a file that no longer reads comes back from its earlier save; conflict marks are left to a person', () => {
    store.saveCollection(col([req('a', 'https://x.test/1')]));
    store.saveCollection(col([req('a', 'https://x.test/2')]));
    writeFileSync(abs(file), '{"id": "shop", "items": [');
    expect(checkIntegrity(store).findings).toEqual([expect.objectContaining({ code: 'unreadable', fix: expect.stringMatching(/^put back the save of/) })]);
    expect(repairIntegrity(store)).toMatchObject({ ok: true });
    expect(json(file).items[0].request.url).toBe('https://x.test/1');
    writeFileSync(abs(file), '{\n<<<<<<< HEAD\n"a": 1\n=======\n"a": 2\n>>>>>>> theirs\n}\n');
    const r = repairIntegrity(store);
    expect(r).toMatchObject({ ok: false, repaired: [] });
    expect(r.findings[0]).toMatchObject({ code: 'conflict-marks', todo: expect.stringMatching(/Resolve/) });
  });
});
