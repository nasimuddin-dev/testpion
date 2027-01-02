import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTestsFromFile, recordBrowser, runTests } from '../../packages/core/src/index.js';
import { findBrowser } from '../../packages/core/src/samplers/browser-host.js';
import { BrowserSessions } from '../../packages/core/src/samplers/browser.js';
import { fakeServices, tempDir } from '../helpers.js';

// `upload:` of a browser step, and the recorder writing it: a field the page hides behind a button of its own, several
// files, and only files of the workspace.
type TestResult = import('../../packages/core/src/index.js').TestResult;

const PAGE = `<!doctype html><title>Send</title>
  <label for="one">Report</label><input id="one" type="file" style="display:none">
  <label>Photos <input id="many" type="file" multiple></label>
  <p id="said"></p>
  <script>for (const i of document.querySelectorAll('input')) i.onchange = () => said.textContent += i.id + ':' + [...i.files].map((f) => f.name).join('+') + ' ';</script>`;

const temp = tempDir('tp-upload-');
let server: Server;
let base = '';
beforeAll(async () => {
  mkdirSync(join(temp.dir, 'ws', 'files'), { recursive: true });
  for (const f of ['report.pdf', 'a.png', 'b.png']) writeFileSync(join(temp.dir, 'ws', 'files', f), f);
  writeFileSync(join(temp.dir, 'private.txt'), 'not of the workspace');
  server = createServer((_q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  temp.cleanup();
});

async function run(text: string): Promise<string[]> {
  const file = join(temp.dir, 'flow.yaml');
  writeFileSync(file, text);
  const tests = [];
  for await (const t of loadTestsFromFile(file)) tests.push(t);
  const results: TestResult[] = [];
  const browsers = new BrowserSessions();
  try {
    await runTests({
      name: 't',
      tests,
      services: { ...fakeServices({ timeoutMs: 30_000 }), workspaceRoot: join(temp.dir, 'ws'), browsers },
      traceMode: 'none',
      onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)),
    });
  } finally {
    await browsers.close();
  }
  return results.map((r) => r.error?.message ?? r.checks.find((c) => !c.passed)?.message ?? '');
}
const flow = (actions: string, check = 'Send') => `name: u\ntests:\n  - name: send\n    type: browser\n    url: ${base}\n    do:\n${actions}\n    read: { said: { from: "#said" } }\n    assertions: [{ type: contains, path: $.read.said, expected: "${check}" }]\n`;

describe.skipIf(!findBrowser())('upload in a browser step', () => {
  it('gives the fields their files, a hidden one too', { timeout: 120_000 }, async () => {
    const text = flow('      - upload: { Report: files/report.pdf }\n      - upload: { Photos: [files/a.png, files/b.png] }', 'one:report.pdf many:a.png+b.png');
    expect(await run(text)).toEqual(['']);
  });

  it('refuses a file that is not of the workspace, and says when there is none', { timeout: 120_000 }, async () => {
    for (const [file, why] of [['../private.txt', /not a file of the workspace/], [join(temp.dir, 'private.txt').replace(/\\/g, '/'), /not a file of the workspace/], ['files/none.pdf', /no file/]] as const) {
      expect((await run(flow(`      - upload: { Report: "${file}" }`)))[0], file).toMatch(why);
    }
  });

  it('is what the recorder writes when a file is chosen', { timeout: 120_000 }, async () => {
    const rec = await recordBrowser({ url: base, headless: true });
    let out;
    try {
      let id: string | undefined;
      for (const end = Date.now() + 20_000; !id && Date.now() < end; await new Promise((r) => setTimeout(r, 50)))
        id = ((await rec.send('Runtime.evaluate', { expression: `document.querySelector('#many')` })) as { result: { objectId?: string } }).result.objectId;
      await rec.send('DOM.setFileInputFiles', { objectId: id, files: ['a.png', 'b.png'].map((f) => join(temp.dir, 'ws', 'files', f)) });
      for (const end = Date.now() + 20_000; !rec.lines().length && Date.now() < end; await new Promise((r) => setTimeout(r, 50)));
    } finally {
      out = await rec.stop();
    }
    expect(out.actions).toEqual(['upload "Photos" = ["files/a.png","files/b.png"]']);
    expect(out.notes.join(' ')).toMatch(/Put files\/a\.png, files\/b\.png into the workspace/);
    expect(await run(out.text)).toEqual(['']);
  });
});
