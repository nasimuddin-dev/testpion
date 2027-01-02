import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTestsFromFile, recordBrowser, runTests } from '../../packages/core/src/index.js';
import { findBrowser } from '../../packages/core/src/samplers/browser-host.js';
import { BrowserSessions } from '../../packages/core/src/samplers/browser.js';
import { fakeServices, tempDir } from '../helpers.js';

// A browser step, and the recorder, reach into the frames of the same site: a field in a frame is filled where it is on
// the screen (a frame with a border and padding, further down the page, and a frame inside a frame).
type TestResult = import('../../packages/core/src/index.js').TestResult;

const PAGES: Record<string, string> = {
  '/': '<title>Shop</title><div style="height:1500px"></div><iframe src="/pay" style="width:500px;height:300px;border:9px solid;padding:13px;margin-left:40px"></iframe>',
  '/pay': '<div style="height:60px"></div><label>Card holder <input id="holder"></label><button onclick="parent.document.title = \'Paid \' + holder.value">Pay now</button><iframe src="/code" style="width:300px;height:120px"></iframe>',
  '/code': '<label>Promo code <input id="promo"></label><button onclick="this.textContent = \'Applied \' + promo.value">Apply</button><p id="said">Inner text</p>',
};

const temp = tempDir('tp-frames-');
let server: Server;
let base = '';
beforeAll(async () => {
  server = createServer((q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>${PAGES[q.url!] ?? ''}`));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  temp.cleanup();
});

async function run(text: string): Promise<string> {
  const file = join(temp.dir, 'flow.yaml');
  writeFileSync(file, text);
  const tests = [];
  for await (const t of loadTestsFromFile(file)) tests.push(t);
  const results: TestResult[] = [];
  const browsers = new BrowserSessions();
  try {
    await runTests({ name: 't', tests, services: { ...fakeServices({ timeoutMs: 30_000 }), workspaceRoot: temp.dir, browsers }, traceMode: 'none', onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)) });
  } finally {
    await browsers.close();
  }
  return results.map((r) => r.error?.message ?? r.checks.find((c) => !c.passed)?.message ?? '').join('');
}

describe.skipIf(!findBrowser())('frames in a browser step', () => {
  it('fills and clicks inside frames of the same site', { timeout: 120_000 }, async () => {
    const text = `name: f\ntests:\n  - name: pay\n    type: browser\n    url: ${base}\n    do:\n      - fill: { Card holder: Ada, Promo code: SPRING }\n      - click: Apply\n      - waitFor: Applied SPRING\n      - click: Pay now\n    read: { inner: "#said" }\n    assertions: [{ type: equals, path: $.title, expected: Paid Ada }, { type: equals, path: $.read.inner, expected: Inner text }, { type: contains, path: $.text, expected: Inner text }]\n`;
    expect(await run(text)).toBe('');
  });

  it('records what is done inside a frame', { timeout: 120_000 }, async () => {
    const rec = await recordBrowser({ url: base, headless: true });
    let out;
    try {
      const value = async <T>(expression: string) => ((await rec.send('Runtime.evaluate', { expression, returnByValue: true })) as { result: { value: T } }).result.value;
      const inner = 'document.querySelector("iframe").contentDocument';
      for (const end = Date.now() + 20_000; Date.now() < end && !(await value<boolean>(`!!(${inner}?.querySelector('#holder'))`).catch(() => false)); await new Promise((r) => setTimeout(r, 50)));
      await value(`${inner}.querySelector('#holder').focus()`);
      await rec.send('Input.insertText', { text: 'Ada' });
      for (const end = Date.now() + 20_000; Date.now() < end && !rec.lines().length; await new Promise((r) => setTimeout(r, 50)));
    } finally {
      out = await rec.stop();
    }
    expect(out.actions).toEqual(['fill "Card holder" = "Ada"']);
  });
});
