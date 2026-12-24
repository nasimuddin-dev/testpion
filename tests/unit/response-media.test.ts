import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { bulkText, rowsOfBulk } from '../../apps/desktop/src/lib/bulk-edit.js';
import { hexDumpOf } from '../../apps/desktop/src/lib/hex-dump.js';
import type { KeyValue } from '../../apps/desktop/src/types.js';
import { tempDir } from '../helpers.js';

const tmp = tempDir('tp-media-');
let picked: string | undefined;
const appDir = join(tmp.dir, 'app');
mkdirSync(appDir);
const be = new Backend({ appDir, emit: () => undefined, noMonitors: true, openDialog: async () => picked });
afterAll(async () => {
  await be.dispose();
  tmp.cleanup();
});
const run = <T>(m: string, p: unknown = {}) => Promise.resolve(be.handlers[m]!(p as never)) as Promise<T>;
const kept = (name: string, bytes: Uint8Array) => {
  mkdirSync(be.ws.path('payloads'), { recursive: true });
  const f = be.ws.path('payloads', name);
  writeFileSync(f, bytes);
  return f;
};

describe('the bytes of a kept response body', () => {
  it('answers a part, says the whole size, and stops at the end', async () => {
    const f = kept(
      'a.bin',
      Uint8Array.from({ length: 100 }, (_, i) => i),
    );
    const part = await run<{ base64: string; size: number }>('http.bodyBytes', { payloadPath: f, offset: 90, length: 50 });
    expect([...Buffer.from(part.base64, 'base64')]).toEqual([90, 91, 92, 93, 94, 95, 96, 97, 98, 99]);
    expect(part.size).toBe(100);
    expect((await run<{ base64: string }>('http.bodyBytes', { payloadPath: f, offset: 500 })).base64).toBe('');
  });
  it('reads nothing outside payloads, and says when a body is gone', async () => {
    const outside = join(tmp.dir, 'secret.txt');
    writeFileSync(outside, 'x');
    for (const m of ['http.bodyBytes', 'http.pdfPage']) {
      await expect((async () => run(m, { payloadPath: outside }))()).rejects.toThrow('Unknown payload');
      await expect((async () => run(m, { payloadPath: be.ws.path('payloads', '..', '..', 'secret.txt') }))()).rejects.toThrow('Unknown payload');
    }
    await expect(run('http.bodyBytes', { payloadPath: be.ws.path('payloads', 'gone.bin') })).rejects.toThrow('not kept any more');
  });
  it('a PDF is served by a random id only', async () => {
    const { id } = await run<{ id: string }>('http.pdfPage', { payloadPath: kept('p.pdf', Buffer.from('%PDF-1.4')) });
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect((await be.vizPages.pdf(id))?.toString()).toBe('%PDF-1.4');
    expect(await be.vizPages.pdf('0'.repeat(32))).toBeUndefined();
    expect(be.visualizationPage(id)).toBeUndefined();
  });
});

describe('choosing the file of a body', () => {
  it('a file of the workspace is written with {{workspaceDir}}; another one as it is; none when cancelled', async () => {
    picked = be.ws.path('files', 'photo.png');
    expect(await run('http.pickBodyFile')).toEqual({ path: '{{workspaceDir}}/files/photo.png' });
    picked = join(tmp.dir, 'other.png');
    expect(await run('http.pickBodyFile')).toEqual({ path: picked });
    picked = undefined;
    expect(await run('http.pickBodyFile')).toEqual({});
  });
});

it('a hex dump counts its offset from where the page starts', () => {
  expect(hexDumpOf(new TextEncoder().encode('Hello, wide world\n'), 0x4000)).toBe(`00004000  48 65 6c 6c 6f 2c 20 77 69 64 65 20 77 6f 72 6c  Hello, wide worl\n00004010  64 0a${' '.repeat(42)}  d.`);
});

describe('bulk edit', () => {
  const rows = [
    { key: 'a', value: '1', enabled: true, description: 'first' },
    { key: 'a', value: '2', enabled: false, description: 'second' },
    { key: 'token', value: 's3cret', secret: true, enabled: true },
    { key: 'pem', value: 'line 1\nline 2', enabled: true },
  ] as KeyValue[];
  it('never shows a secret, and says how many rows it leaves out', () => {
    expect(bulkText(rows)).toEqual({ text: 'a:1\n//a:2', kept: 2 });
  });
  it('unchanged text gives the same rows; the same name twice keeps both descriptions', () => {
    expect(rowsOfBulk('a:1\n//a:2', rows)).toEqual(rows);
  });
  it('removing every line keeps the rows that were left out', () => {
    expect(rowsOfBulk('', rows).map((r) => r.key)).toEqual(['token', 'pem']);
  });
  it('a value may hold colons; where rows cannot be off, // is part of the name', () => {
    expect(rowsOfBulk('url: http://x:1/', [])).toEqual([{ key: 'url', value: 'http://x:1/', enabled: true }]);
    expect(rowsOfBulk('//x:1', [], true)).toEqual([{ key: '//x', value: '1', enabled: true }]);
  });
});
