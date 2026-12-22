import { describe, expect, it } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Redactor, recordingToCollection, startRecorder, type SavedHttpRequest } from '../../packages/core/src/index.js';

/** Review 2026-12-17, finding 11: the recorder passes an answer on as it arrives, and never saves the stand-in for a body it did not keep. */

async function withTarget<T>(handler: (url: string, res: ServerResponse, body: Buffer) => void, run: (target: string) => Promise<T>): Promise<T> {
  const api: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req.url ?? '/', res, Buffer.concat(chunks)));
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  try {
    return await run(`http://127.0.0.1:${(api.address() as AddressInfo).port}`);
  } finally {
    api.closeAllConnections();
    await new Promise<void>((r) => api.close(() => r()));
  }
}

describe('recorder (review 2026-12-17 #11)', () => {
  it('an event stream reaches the client while the target is still sending', { timeout: 10000 }, async () => {
    let finish: () => void = () => undefined;
    await withTarget(
      (_url, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: first\n\n');
        // the second event only after the client has seen the first
        finish = () => res.end('data: second\n\n');
      },
      async (target) => {
        const rec = await startRecorder({ target });
        try {
          const res = await fetch(`${rec.url}/events`);
          expect(res.status).toBe(200);
          const reader = res.body!.getReader();
          const first = await Promise.race([reader.read(), new Promise<never>((_, no) => setTimeout(() => no(new Error('the first event did not arrive while the stream was open')), 4000))]);
          expect(Buffer.from(first.value!).toString()).toBe('data: first\n\n');
          expect(rec.exchanges).toHaveLength(0); // still going on
          finish();
          let rest = '';
          for (;;) {
            const c = await reader.read();
            if (c.done) break;
            rest += Buffer.from(c.value).toString();
          }
          expect(rest).toBe('data: second\n\n');
          await expect.poll(() => rec.exchanges.length, { timeout: 2000 }).toBe(1);
          expect(rec.exchanges[0]!.responseBody).toBe('data: first\n\ndata: second\n\n');
        } finally {
          await rec.close();
        }
      },
    );
  });

  it('a long answer is passed on whole; only the first part is kept', { timeout: 10000 }, async () => {
    const big = 'x'.repeat(300_000);
    await withTarget(
      (_url, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end(big),
      async (target) => {
        const rec = await startRecorder({ target, maxBodyBytes: 1000 });
        try {
          const res = await fetch(`${rec.url}/big`);
          expect((await res.text()).length).toBe(300_000);
          await expect.poll(() => rec.exchanges.length, { timeout: 2000 }).toBe(1);
          expect(rec.exchanges[0]!.responseBody).toHaveLength(1000);
          expect(rec.exchanges[0]!.truncated).toBe(true);
          // HEAD: no body, and it ends
          expect((await fetch(`${rec.url}/big`, { method: 'HEAD' })).status).toBe(200);
        } finally {
          await rec.close();
        }
      },
    );
  });

  it('an upload and a picture are not saved as the line that stands for them', { timeout: 10000 }, async () => {
    await withTarget(
      (url, res) =>
        url === '/logo'
          ? res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]))
          : res.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}'),
      async (target) => {
        const rec = await startRecorder({ target });
        try {
          const form = new FormData();
          form.append('title', 'Report');
          form.append('doc', new Blob([new Uint8Array([1, 2, 3])], { type: 'application/pdf' }), 'r.pdf');
          expect((await fetch(`${rec.url}/upload`, { method: 'POST', body: form })).status).toBe(201);
          const logo = await fetch(`${rec.url}/logo`);
          expect(Buffer.from(await logo.arrayBuffer())).toEqual(Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]));
          await expect.poll(() => rec.exchanges.length, { timeout: 2000 }).toBe(2);
          const r = recordingToCollection(rec.exchanges, { name: 'Rec', target, redactor: new Redactor() });
          const items = r.collection.items as SavedHttpRequest[];
          const upload = items.find((i) => i.name === 'POST /upload')!;
          expect(upload.request.body).toBeUndefined();
          expect(upload.request.headers.some((h) => /multipart/i.test(h.value))).toBe(false);
          expect(JSON.stringify(r.collection)).not.toMatch(/bytes of (multipart|image)/);
          expect(r.notes.join('\n')).toMatch(/POST \/upload: the body \(\d+ bytes of multipart\/form-data[^)]*\) was not recorded/);
          expect(items.find((i) => i.name === 'GET /logo')!.examples![0]!.body).toBe('');
        } finally {
          await rec.close();
        }
      },
    );
  });
});
