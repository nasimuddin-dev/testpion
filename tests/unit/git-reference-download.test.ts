import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { tempDir } from '../helpers.js';

// What can go wrong around a download of data kept out of git: a busy file, a compressed one, a reference that was renamed
// or is odd, other references on the computer, and a download that is stopped (git/reference-fetch.ts, the app's git.largeFetch).
const refuse = vi.hoisted(() => ({ times: 0, seen: 0 }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  const rename: typeof real.rename = async (from, to) => {
    if (refuse.times > 0 && String(to).endsWith('.csv')) {
      refuse.times--;
      refuse.seen++;
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    }
    return real.rename(from, to);
  };
  return { ...real, rename, default: { ...real, rename } };
});
const { checkReferences, fetchReferences } = await import('../../packages/core/src/index.js');
const { Backend } = await import('../../apps/desktop/backend/backend.js');

const DATA = 'id,name\n1,Ana\n2,Bo\n';
let server: Server;
let base = '';
let ws = '';
let asked: string[] = [];
let slow: ServerResponse | undefined;
let answer: (path: string, res: ServerResponse) => void;
let tmp: ReturnType<typeof tempDir> | undefined;
const ref = (name: string, data: string | Buffer, o: Record<string, unknown> = {}) =>
  writeFileSync(
    join(ws, 'datasets', `${name}.ref`),
    JSON.stringify({ schemaVersion: '1.0', name, bytes: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex'), source: `${base}/${name}`, ...o }),
  );
const files = () => readdirSync(join(ws, 'datasets')).sort();
const at = (name: string) => join(ws, 'datasets', name);

beforeAll(async () => {
  server = createServer((q, r) => {
    asked.push(q.url!);
    answer(q.url!, r);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  tmp?.cleanup();
  server.closeAllConnections();
  return new Promise((ok) => server.close(ok));
});
beforeEach(() => {
  tmp?.cleanup();
  tmp = tempDir('tp-refdl-');
  ws = join(tmp.dir, 'ws');
  mkdirSync(join(ws, 'datasets'), { recursive: true });
  writeFileSync(join(ws, 'workspace.json'), JSON.stringify({ schemaVersion: '1.0', id: 'w', name: 'W' }));
  asked = [];
  refuse.times = refuse.seen = 0;
  slow = undefined;
  answer = (_p, r) => void r.end(DATA);
});
/** Sends the first half and leaves the rest open. */
const half = (_p: string, r: ServerResponse) => {
  slow = r;
  r.writeHead(200, { 'content-length': Buffer.byteLength(DATA) });
  r.write(DATA.slice(0, 8));
};

describe('downloading data kept out of git', () => {
  it('a finished file that another program holds for a moment is kept, not thrown away', async () => {
    ref('big.csv', DATA);
    refuse.times = 3;
    expect(await fetchReferences(ws)).toMatchObject([{ state: 'downloaded' }]);
    expect(refuse.seen).toBe(3);
    expect(readFileSync(at('big.csv'), 'utf8')).toBe(DATA);
    expect(files()).toEqual(['big.csv', 'big.csv.ref']);
  });

  it('a compressed file comes as it is, also when the server labels it; a plain file kept compressed is unpacked', async () => {
    const packed = gzipSync(DATA.repeat(40));
    for (const coding of ['gzip', 'x-gzip']) {
      ref('a.csv.gz', packed);
      answer = (_p, r) => void r.writeHead(200, { 'content-encoding': coding }).end(packed);
      expect(await fetchReferences(ws, { file: 'datasets/a.csv.gz', replace: true })).toMatchObject([{ state: coding === 'gzip' ? 'downloaded' : 'have' }]);
      expect(readFileSync(at('a.csv.gz')).equals(packed)).toBe(true);
    }
    ref('b.csv.gz', packed);
    expect(await fetchReferences(ws, { file: 'datasets/b.csv.gz' })).toMatchObject([{ state: 'downloaded' }]);
    ref('plain.csv', DATA.repeat(40));
    expect(await fetchReferences(ws, { file: 'datasets/plain.csv' })).toMatchObject([{ state: 'downloaded' }]);
    expect(readFileSync(at('plain.csv'), 'utf8')).toBe(DATA.repeat(40));
  });

  it('a reference that was renamed asks a folder address for the name it was made with', async () => {
    ref('patients.csv', DATA, { name: 'big.csv', source: `${base}/sets/` });
    expect(await fetchReferences(ws)).toMatchObject([{ file: 'datasets/patients.csv', state: 'downloaded' }]);
    expect(asked).toEqual(['/sets/big.csv']);
  });

  it('a source that is no text is left out: nothing passes an object on to the window', async () => {
    ref('odd.csv', DATA, { source: { url: 'https://x.test' }, name: 7 });
    const [c] = await checkReferences(ws, { quick: true });
    expect(c).toMatchObject({ state: 'missing', message: 'datasets/odd.csv is not on this computer' });
    expect(c!.expected).toEqual({ bytes: Buffer.byteLength(DATA), sha256: expect.any(String) });
    expect((await fetchReferences(ws))[0]!.message).toMatch(/does not say where/);
  });

  it('asks only about the file it was given', async () => {
    ref('one.csv', DATA);
    ref('two.csv', DATA);
    writeFileSync(at('two.csv'), DATA);
    expect((await checkReferences(ws, { file: 'datasets/one.csv' })).map((c) => c.file)).toEqual(['datasets/one.csv']);
    expect((await fetchReferences(ws, { file: 'datasets/one.csv.ref' })).map((r) => r.file)).toEqual(['datasets/one.csv']);
  });

  it('while it comes, the file has the name of an unfinished write; stopping it leaves nothing', async () => {
    ref('big.csv', DATA);
    answer = half;
    const ctrl = new AbortController();
    const seen: number[] = [];
    const going = fetchReferences(ws, { signal: ctrl.signal, onProgress: (_f, n) => seen.push(n) });
    const stopped = expect(going).rejects.toMatchObject({ kind: 'CancelledError' });
    await vi.waitFor(() => expect(files().find((f) => f.includes('.tmp-'))).toMatch(new RegExp(`^big\\.csv\\.tmp-${process.pid}-[0-9a-f]+$`)));
    await vi.waitFor(() => expect(seen).toEqual([8]));
    ctrl.abort();
    await stopped;
    expect(files()).toEqual(['big.csv.ref']);
  });
});

describe('the download in the app', () => {
  it('is listed among what runs, is stopped there or with its call, and does not outlive its workspace', async () => {
    const events: Array<[string, unknown]> = [];
    const be = new Backend({ appDir: join(tmp!.dir, 'app'), emit: (c: string, p: unknown) => void events.push([c, p]) });
    try {
      be.openStore(ws);
      ref('big.csv', DATA);
      answer = half;
      type Item = { kind: string; id: string; label: string; detail?: string };
      const stops: Array<(item: Item) => unknown> = [
        (i) => be.invoke('app.stopRunning', { kind: i.kind, id: i.id }),
        () => be.invoke('rpc.cancel', { id: 'mine' }),
        () => {
          const other = join(tmp!.dir, 'other');
          mkdirSync(other);
          writeFileSync(join(other, 'workspace.json'), JSON.stringify({ schemaVersion: '1.0', id: 'o', name: 'O' }));
          be.openStore(other);
        },
      ];
      for (const stop of stops) {
        slow = undefined;
        const stopped = expect(be.invoke('git.largeFetch', { file: 'datasets/big.csv' }, { requestId: 'mine' })).rejects.toMatchObject({ kind: 'CancelledError' });
        await vi.waitFor(() => expect(slow).toBeDefined());
        const item = ((await be.invoke('app.running', {})) as Item[]).find((i) => i.label === 'Data file download')!;
        expect(item).toMatchObject({ kind: 'call', detail: 'datasets/big.csv' });
        await expect(be.invoke('git.largeFetch', { file: 'datasets/big.csv' })).rejects.toThrow(/being downloaded already/);
        await stop(item);
        await stopped;
        await vi.waitFor(() => expect(files()).toEqual(['big.csv.ref']));
        await vi.waitFor(() => expect(be.controllers.size).toBe(0));
      }
      expect(events).toContainEqual(['git.download', { file: 'datasets/big.csv', bytes: 8 }]);
      expect(existsSync(at('big.csv'))).toBe(false);
    } finally {
      await be.dispose();
    }
  });
});
