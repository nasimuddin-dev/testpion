import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { runCli, tempDir } from '../helpers.js';
import { checkReferences, fetchReferences } from '../../packages/core/src/index.js';

// The data of a dataset kept out of git (x.csv.ref) downloaded from its source: only what matches the checksum stays.
const DATA = 'id,name\n1,Ana\n2,Bo\n';
let server: Server;
let base = '';
let answer = DATA;
let ws = '';
let tmp: ReturnType<typeof tempDir> | undefined;
const ref = (o: Record<string, unknown> = {}) =>
  writeFileSync(
    join(ws, 'datasets', 'big.csv.ref'),
    JSON.stringify({ schemaVersion: '1.0', name: 'big.csv', bytes: Buffer.byteLength(DATA), sha256: createHash('sha256').update(DATA).digest('hex'), source: `${base}/big.csv`, ...o }),
  );

beforeAll(async () => {
  server = createServer((q, r) => {
    if (q.url === '/moved.csv') return void r.writeHead(302, { location: '/big.csv' }).end();
    if (q.url === '/big.csv') return void r.end(answer);
    r.writeHead(404).end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  tmp?.cleanup();
  return new Promise((ok) => server.close(ok));
});
beforeEach(() => {
  answer = DATA;
  tmp?.cleanup();
  tmp = tempDir('tp-ref-');
  ws = tmp.dir;
  mkdirSync(join(ws, 'datasets'), { recursive: true });
  writeFileSync(join(ws, 'workspace.json'), JSON.stringify({ schemaVersion: '1.0', id: 'w', name: 'W' }));
  ref();
});
const files = () => readdirSync(join(ws, 'datasets')).sort();
const data = () => join(ws, 'datasets', 'big.csv');

describe('testpion git large --fetch', () => {
  it('downloads what is missing (also after a redirect, also from a folder address), and does not again', async () => {
    expect(await checkReferences(ws, { quick: true })).toMatchObject([{ state: 'missing' }]);
    for (const source of [`${base}/big.csv`, `${base}/moved.csv`, `${base}/`]) {
      ref({ source });
      expect(await fetchReferences(ws, { replace: true })).toMatchObject([{ file: 'datasets/big.csv', state: source === `${base}/big.csv` ? 'downloaded' : 'have' }]);
    }
    expect(readFileSync(data(), 'utf8')).toBe(DATA);
    expect(await checkReferences(ws, { quick: true })).toMatchObject([{ state: 'ok' }]);
    expect(files()).toEqual(['big.csv', 'big.csv.ref']);
  });

  it('follows a redirect and completes a folder address', async () => {
    ref({ source: `${base}/moved.csv` });
    expect((await fetchReferences(ws))[0]!.state).toBe('downloaded');
    writeFileSync(data(), 'mine');
    ref({ source: `${base}/` });
    expect((await fetchReferences(ws, { replace: true }))[0]!.state).toBe('downloaded');
  });

  it('keeps nothing that is not the data: another checksum, too long, too short, an error', async () => {
    for (const [body, why] of [
      [DATA.replace('Ana', 'Eve'), /another checksum/],
      [`${DATA}more`, /larger than the reference/],
      ['id', /has 2 bytes/],
    ] as const) {
      answer = body;
      const [r] = await fetchReferences(ws);
      expect(r).toMatchObject({ state: 'failed', message: expect.stringMatching(why) });
      expect(files()).toEqual(['big.csv.ref']);
    }
    // refused at the first bytes, while the file is still being opened: it must not appear afterwards
    answer = `${DATA}more`;
    for (let i = 0; i < 40; i++) await fetchReferences(ws);
    await new Promise((r) => setTimeout(r, 100));
    expect(files()).toEqual(['big.csv.ref']);
    ref({ source: `${base}/none.csv` });
    expect((await fetchReferences(ws))[0]!.message).toMatch(/HTTP 404/);
  });

  it('leaves other data that is there, unless told to replace it', async () => {
    writeFileSync(data(), 'mine');
    expect(await fetchReferences(ws)).toMatchObject([{ state: 'kept' }]);
    expect(readFileSync(data(), 'utf8')).toBe('mine');
    expect(await fetchReferences(ws, { replace: true })).toMatchObject([{ state: 'downloaded' }]);
  });

  it('says what it cannot get: a bucket, no source, no such reference', async () => {
    ref({ source: 's3://team/big.csv' });
    expect((await fetchReferences(ws))[0]).toMatchObject({ state: 'failed', message: expect.stringMatching(/s3:\/\/team\/big.csv, which is not a web address/) });
    ref({ source: undefined });
    expect((await fetchReferences(ws))[0]!.message).toMatch(/does not say where/);
    await expect(fetchReferences(ws, { file: 'datasets/other.csv' })).rejects.toThrow(/not a reference file/);
  });

  it('on the command line, with a dry run', async () => {
    const dry = await runCli(['git', 'large', '--fetch', '--dry-run', '--json', '-w', ws], {});
    expect(JSON.parse(dry.out).data).toMatchObject([{ state: 'would' }]);
    expect(existsSync(data())).toBe(false);
    const r = await runCli(['git', 'large', '--fetch', 'datasets/big.csv', '-w', ws], {});
    expect(r.out).toMatch(/downloaded +datasets\/big.csv was downloaded and matches/);
    expect(r.status).toBe(0);
  });
});
