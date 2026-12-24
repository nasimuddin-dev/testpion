import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync, writeSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { listTrash, purgeTrash, recoverHistory, restoreFromTrash, setAsideHistories, sweepWorkspace, trashTestFolder, WorkspaceManager, WorkspaceStore } from '../../packages/core/src/index.js';
import { runCli, tempDir } from '../helpers.js';

const temp = tempDir('tp-recover-');
const open: WorkspaceStore[] = [];
afterAll(() => {
  for (const s of open)
    try {
      s.close();
    } catch {
      /* closed by its test */
    }
  temp.cleanup();
});
const manager = new WorkspaceManager(temp.dir);
const make = (name: string) => {
  const s = manager.create(name);
  open.push(s);
  return s;
};
const reopen = (s: WorkspaceStore) => {
  s.close();
  const n = WorkspaceStore.open(s.root);
  open.push(n);
  return n;
};
const at = (n: number) => new Date(Date.UTC(2026, 11, 1) + n * 1000).toISOString();
const add = (s: WorkspaceStore, i: number) => s.meta.addHistory({ id: `h${i}`, timestamp: at(i), kind: 'http', name: `Request ${i}`, method: 'GET', url: `https://api.example.com/${i}`, status: 200, durationMs: 5, request: { url: `https://api.example.com/${i}`, note: 'x'.repeat(300) } } as never);
const summary = (id: string) => ({ schemaVersion: '1.0', runId: id, name: `Run ${id}`, startedAt: at(1), durationMs: 10, total: 2, passed: 2, failed: 0, skipped: 0, errors: 0 });
const addRunFolder = (s: WorkspaceStore, id: string) => {
  mkdirSync(s.path('runs', id), { recursive: true });
  writeFileSync(s.path('runs', id, 'summary.json'), JSON.stringify(summary(id)));
};
/** Overwrite part of a file with rubbish, as a failing disk does. */
const damage = (file: string, from: number, bytes: number) => {
  const fd = openSync(file, 'r+');
  writeSync(fd, Buffer.alloc(bytes, 0xa5), 0, bytes, from);
  closeSync(fd);
};

describe('a damaged history database', () => {
  it('gives back the rows around the damaged pages, and the runs of the run folders', () => {
    let s = make('Partly');
    for (let i = 0; i < 2000; i++) add(s, i);
    addRunFolder(s, 'run-a');
    s.meta.addRun(summary('run-a') as never, s.path('runs', 'run-a'));
    mkdirSync(s.path('payloads'), { recursive: true });
    const body = s.path('payloads', 'old.txt');
    writeFileSync(body, 'the body of an old answer');
    const old = Date.now() / 1000 - 5 * 86_400;
    utimesSync(body, old, old);
    s.close();
    const file = join(s.root, 'database.sqlite');
    const size = statSync(file).size;
    damage(file, Math.floor(size * 0.5 / 4096) * 4096, 4096 * 6);
    // the header says it is no database at first sight: the app sets it aside
    const header = readFileSync(file).subarray(0, 16);
    damage(file, 0, 16);
    s = reopen(s);
    expect(s.meta.problem?.code).toBe('damaged');
    expect(s.meta.listHistory({}).total).toBe(0);
    const [aside] = setAsideHistories(s.root);
    expect(aside?.file).toMatch(/^database\.sqlite\.broken-/);
    // (only its middle is lost: the header is put back, as when the damage is found later)
    const fd = openSync(join(s.root, aside!.file), 'r+');
    writeSync(fd, header, 0, 16, 0);
    closeSync(fd);

    // the next start has a sound, empty database: the bodies the old rows point at still stay
    s = reopen(s);
    expect(s.meta.problem).toBeUndefined();
    expect(sweepWorkspace(s).warnings?.join(' ')).toMatch(/not recovered yet/);
    expect(existsSync(body)).toBe(true);

    add(s, 5000);
    const r = recoverHistory(s);
    expect(r.files).toEqual([{ file: aside!.file, readable: true, damagedParts: true }]);
    expect(r.history).toBeGreaterThan(1500);
    expect(r.history).toBeLessThan(2000);
    expect(r.runs).toBe(1);
    expect(s.meta.getHistory('h0')).toMatchObject({ name: 'Request 0', method: 'GET', status: 200 });
    expect(s.meta.getHistory('h1999')).toBeDefined();
    expect(s.meta.getHistory('h5000')).toBeDefined();
    expect(s.meta.listRuns().items.map((x) => x.id)).toEqual(['run-a']);
    // done: nothing waits any more, the old file is kept under another name, a second time brings nothing
    expect(setAsideHistories(s.root)).toEqual([]);
    expect(readdirSync(s.root).filter((f) => f.startsWith('database.sqlite.recovered-'))).toHaveLength(1);
    expect(readdirSync(s.root).filter((f) => f.includes('.reading'))).toEqual([]);
    expect(recoverHistory(s)).toEqual({ files: [], history: 0, traces: 0, runs: 0, aiCalls: 0 });
  });

  it('a file that is no database at all still brings the runs back, from the command line', async () => {
    let s = make('Rubbish');
    addRunFolder(s, 'run-b');
    s.close();
    writeFileSync(join(s.root, 'database.sqlite'), 'not a database, only text '.repeat(500));
    s = reopen(s);
    expect(s.meta.problem?.message).toMatch(/Recover brings back/);
    s.close();
    const list = await runCli(['history', 'recover', '-w', s.root, '--list', '--json'], { home: temp.dir });
    expect(JSON.parse(list.out).data.files).toHaveLength(1);
    const r = await runCli(['history', 'recover', '-w', s.root, '--json'], { home: temp.dir });
    expect(r.status, r.err).toBe(0);
    expect(JSON.parse(r.out).data).toMatchObject({ history: 0, runs: 1, files: [{ readable: false, damagedParts: true }] });
  });

  it('a set-aside file older than 30 days no longer holds the cleaning back', () => {
    const s = make('Old');
    writeFileSync(join(s.root, 'database.sqlite.broken-2026-01-01T00-00-00-000Z'), 'x');
    writeFileSync(join(s.root, 'database.sqlite.recovered-2026-01-01T00-00-00-000Z'), 'x');
    expect(setAsideHistories(s.root)).toHaveLength(1);
    expect(setAsideHistories(s.root, Date.UTC(2026, 11, 1))).toEqual([]);
    expect(sweepWorkspace(s).warnings).toBeUndefined();
    expect(existsSync(join(s.root, 'database.sqlite.recovered-2026-01-01T00-00-00-000Z'))).toBe(false);
  });
});

describe('a deleted folder of tests', () => {
  it('is one entry, comes back whole, and beside a folder of its name', () => {
    const s = make('Folders');
    for (const f of ['smoke/a.yaml', 'smoke/deep/b.yaml', 'other.yaml']) s.writeTestFile(f, 'name: T\ntype: http\n');
    const id = trashTestFolder(s, 'smoke');
    expect(existsSync(s.path('tests', 'smoke'))).toBe(false);
    expect(listTrash(s)).toMatchObject([{ id, kind: 'test', itemId: 'smoke', name: 'smoke/ (folder, 2 files)', size: 38 }]);
    s.writeTestFile('smoke/new.yaml', 'name: N\ntype: http\n');
    expect(restoreFromTrash(s, id)).toMatchObject({ id: 'smoke-restored' });
    expect(existsSync(s.path('tests', 'smoke-restored', 'deep', 'b.yaml'))).toBe(true);
    expect(existsSync(s.path('tests', 'smoke', 'new.yaml'))).toBe(true);
    const again = trashTestFolder(s, 'smoke-restored');
    expect(purgeTrash(s, again)).toBe(1);
    expect(listTrash(s)).toEqual([]);
    for (const bad of ['', '.', '/', '..', 'nowhere', 'other.yaml']) expect(() => trashTestFolder(s, bad), bad).toThrow();
    expect(existsSync(s.path('tests', 'other.yaml'))).toBe(true);
  });
});
