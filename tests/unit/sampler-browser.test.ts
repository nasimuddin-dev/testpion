import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getNetworkPolicy, loadTestsFromFile, productionStep, runTests, samplerOf, setNetworkPolicy, VariableScope } from '../../packages/core/src/index.js';
import { findBrowser } from '../../packages/core/src/samplers/browser-host.js';
import { BrowserSessions, keyOf } from '../../packages/core/src/samplers/browser.js';
import { fakeServices, tempDir } from '../helpers.js';

type TestResult = import('../../packages/core/src/index.js').TestResult;

const PAGES: Record<string, string> = {
  '/login': `<title>Sign in</title><h1>Clinic</h1>
    <form onsubmit="event.preventDefault(); fetch('/session', { method: 'POST', body: JSON.stringify([email.value, pw.value, role.value, day.value, keep.checked]) }).then(() => location.href = '/home')">
    <label for="email">Email address</label><input id="email" value="old@example.com"><input id="pw" type="password" placeholder="Password">
    <label>Role <select id="role"><option value="v">Vet</option><option value="o">Office</option></select></label>
    <label>Day <input id="day" type="date"></label>
    <style>#keep { position: absolute; opacity: 0; width: 0; height: 0 }</style><input id="keep" type="checkbox"><label for="keep">Stay signed in</label>
    <button>Sign in</button></form>`,
  '/home': `<title>Home</title><h1 id="hi">Loading</h1><ul></ul><a href="/other" target="_blank">Open the report</a><button disabled id="late">Export</button><p id="out"></p>
    <script>setTimeout(() => { hi.textContent = 'Welcome, Ada'; for (const n of ['Rex', 'Mia', 'Tom']) document.querySelector('ul').insertAdjacentHTML('beforeend', '<li class="pet" data-id="' + n[0] + '">' + n + '</li>'); }, 300);
    setTimeout(() => { late.disabled = false; late.onclick = (e) => { out.textContent = 'Exported ' + e.isTrusted; }; }, 500); console.error('no icon'); setTimeout(() => { throw new Error('broken widget'); }, 10);</script>`,
  '/other': '<title>Report</title><p>Twelve visits</p>',
  '/parts': `<title>Parts</title><my-box></my-box><div style="position:relative"><button id="under">Pay</button><div id="cover" style="position:absolute;inset:0;background:#fff">Please wait</div></div><button onclick="if (confirm('Delete it?')) gone.remove()">Delete</button><p id="gone">Invoice 7</p>
    <input aria-label="Search" onkeydown="if (event.key === 'Enter') found.textContent = 'Results for ' + this.value"><p id="found"></p><input aria-label="Fixed" value="1" readonly><input aria-label="Total" onchange="sum.textContent = 'Sum ' + this.value"><p id="sum"></p>
    <script>customElements.define('my-box', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<label>Code <input></label><button>Check</button><output></output>'; const r = this.shadowRoot; r.querySelector('button').onclick = () => r.querySelector('output').textContent = 'Code is ' + r.querySelector('input').value; } });</script>`,
};
const temp = tempDir('tp-browser-');
const posted: string[] = [];
let server: Server;
let base = '';
const browsers = new BrowserSessions();
beforeAll(async () => {
  server = createServer((q, r) => {
    if (q.method === 'POST') {
      let body = '';
      q.on('data', (d) => (body += d)).on('end', () => (posted.push(body), r.setHeader('set-cookie', 'sid=1; path=/'), r.end('{}')));
      return;
    }
    if (q.url === '/me') return void r.end(q.headers.cookie ?? 'nobody');
    const page = PAGES[q.url!];
    r.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'x-page': q.url! }).end(page ? `<!doctype html>${page}` : '<title>Gone</title>Not here');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // the first start of a browser on a computer can take longer than a whole step
  if (findBrowser()) await browsers.get();
}, 120_000);
afterAll(async () => {
  await browsers.close();
  server.closeAllConnections();
  server.close();
  temp.cleanup();
});

const load = async (yaml: string) => {
  const file = join(temp.dir, `t${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, yaml);
  const tests = [];
  for await (const t of loadTestsFromFile(file)) tests.push(t);
  return tests;
};
const run = async (yaml: string) => {
  const results: TestResult[] = [];
  await runTests({
    name: 't',
    tests: await load(yaml),
    services: { ...fakeServices({ timeoutMs: 30_000, vars: { base, password: 's3cret-pass' } }), workspaceRoot: temp.dir, browsers },
    traceMode: 'none',
    onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)),
  });
  return Object.fromEntries(results.map((r) => [r.name, r]));
};
const why = (r: TestResult | undefined) => r?.error?.message ?? r?.checks.find((c) => !c.passed)?.message ?? '';

/** A computer without a browser (a slim container) runs the rest of this file. */
describe.skipIf(!findBrowser())('the browser step, in the installed browser', () => {
  it('fills in a form by its labels, waits for what comes later, reads the page and goes on in the same window', { timeout: 120_000 }, async () => {
    const r = await run(`
tests:
  - name: Sign in
    id: in
    type: browser
    session: ada
    url: "{{base}}/login"
    do:
      - fill: { Email address: ada@example.com, Password: "{{password}}", Day: 2026-12-24 }
      - select: { Role: Office }
      - check: Stay signed in
      - click: Sign in
      - waitForUrl: /home
      - waitFor: Welcome, Ada
      - click: Export
    read:
      hello: "#hi"
      pets: { from: .pet, what: all }
      ids: { from: .pet, what: all, attribute: data-id }
      count: { from: .pet, what: count }
      out: { from: "#out" }
    assertions:
      - { type: status, expected: 200 }
      - { type: equals, path: $.read.hello, expected: "Welcome, Ada" }
      - { type: equals, path: $.read.count, expected: 3 }
      - { type: equals, path: "$.read.pets[1]", expected: Mia }
      - { type: equals, path: "$.read.ids[2]", expected: T }
      - { type: equals, path: $.read.out, expected: Exported true }
      - { type: contains, expected: Welcome }
    extract: { hello: $.read.hello }
  - name: Still signed in
    id: still
    dependsOn: [in]
    type: browser
    session: ada
    url: "{{base}}/me"
    assertions: [{ type: contains, expected: sid=1 }]
  - name: A window of its own
    type: browser
    url: "{{base}}/me"
    assertions: [{ type: contains, expected: nobody }]
  - name: The new tab
    dependsOn: [still]
    type: browser
    session: ada
    url: "{{base}}/home"
    do: [{ click: Open the report }, { waitFor: Twelve visits }]
    assertions: [{ type: equals, path: $.title, expected: Report }]
`);
    for (const x of Object.values(r)) expect(why(x), x.name).toBe('');
    expect(posted).toEqual(['["ada@example.com","s3cret-pass","o","2026-12-24",true]']);
    // the page's own errors are said; what was typed is in no result
    expect(JSON.stringify(r['Sign in'])).not.toContain('s3cret-pass');
    expect(r['Sign in']!.metadata?.pageErrors).toBe(2);
  });

  it('reaches into web components, answers dialogs and presses keys', { timeout: 120_000 }, async () => {
    const r = await run(`
tests:
  - name: Parts
    type: browser
    url: "{{base}}/parts"
    do:
      - fill: { Code: "77" }
      - click: Check
      - waitFor: Code is 77
      - fill: { Search: rex }
      - press: Enter
      - click: Delete
      - waitForGone: "#gone"
    read: { found: "#found" }
    assertions: [{ type: equals, path: $.read.found, expected: Results for rex }, { type: equals, path: "$.dialogs[0]", expected: "Delete it?" }]
  - name: Kept
    type: browser
    url: "{{base}}/parts"
    dialogs: dismiss
    do: [{ click: Delete }]
    assertions: [{ type: contains, expected: Invoice 7 }]
  - name: The last field
    type: browser
    url: "{{base}}/parts"
    do: [{ fill: { Total: "12" } }]
    read: { sum: "#sum" }
    assertions: [{ type: equals, path: $.read.sum, expected: Sum 12 }]
  - name: Back
    type: browser
    url: "{{base}}/login"
    do: [{ goto: /other }, back]
    assertions: [{ type: equals, path: $.title, expected: Sign in }]
`);
    for (const x of Object.values(r)) expect(why(x), x.name).toBe('');
  });

  it('says what was missing, with what the page offers and a picture of it', { timeout: 120_000 }, async () => {
    const step = (name: string, rest: string) => `  - name: ${name}\n    type: browser\n    url: "{{base}}${rest.split('|')[0]}"\n    timeoutMs: 6000\n    do: ${rest.split('|')[1]}\n`;
    const r = await run(
      `tests:\n${step('none', '/login|[{ click: Log on }]')}${step('covered', '/parts|[{ click: Pay }]')}${step('fixed', '/parts|[{ fill: { Fixed: "2" } }]')}${step('choice', '/login|[{ select: { Role: Boss } }]')}${step('selector', '/login|[{ click: "#a[" }]')}${step('address', '/login|[{ goto: "file:///c:/x.txt" }]')}`,
    );
    expect(why(r.none)).toBe('Action 1: click "Log on": nothing on the page matches');
    expect(r.none!.error?.suggestions?.join(' ')).toMatch(/Buttons and links on the page: .*Sign in/);
    const shot = /reports\/browser\/\S+\.png/.exec(r.none!.error?.suggestions?.join(' ') ?? '')?.[0];
    expect(shot && readFileSync(join(temp.dir, shot)).subarray(1, 4).toString()).toBe('PNG');
    expect(why(r.covered)).toMatch(/covered by <div> "Please wait"/);
    expect(why(r.fixed)).toMatch(/fill "Fixed": it is read-only/);
    expect(why(r.choice)).toMatch(/its choices are Vet, Office/);
    expect(why(r.selector)).toMatch(/not a valid selector/);
    expect(why(r.address)).toMatch(/opens http and https pages, not file:/);
    const down = await run(
      'tests:\n  - { name: down, type: browser, url: "http://127.0.0.1:9/" }\n  - { name: gone, type: browser, url: "{{base}}/nothing", assertions: [{ type: status, expected: 404 }] }\n  - { name: nobody, type: browser, session: other, do: [{ click: x }] }',
    );
    expect(why(down.down)).toMatch(/could not open http:\/\/127\.0\.0\.1:9\/: ERR_/);
    expect(why(down.gone)).toBe('');
    expect(why(down.nobody)).toMatch(/No step of this run opened the browser session "other"/);
  });

  it('closes the browser and removes its profile', { timeout: 30_000 }, async () => {
    const own = new BrowserSessions();
    const b = await own.get();
    const profile = (b as unknown as { profile: string }).profile;
    expect(existsSync(profile)).toBe(true);
    await own.close();
    expect(existsSync(profile)).toBe(false);
    expect(b.ended).toBeDefined();
  });
});

describe('the browser step as it is written', () => {
  it('refuses what it cannot do, naming it', async () => {
    const bad = async (rest: string) =>
      load(`tests:\n  - { name: x, type: browser, ${rest} }`).then(
        () => 'read',
        (e: Error) => e.message,
      );
    expect(await bad('do: [{ click: x }]')).toMatch(/needs url:.*or session:/);
    expect(await bad('url: http://x, do: [{ tap: x }]')).toMatch(/one action in each entry \(goto, click/);
    expect(await bad('url: http://x, do: [{ click: a, fill: { b: c } }]')).toMatch(/one action in each entry/);
    expect(await bad('url: http://x, do: [{ fill: Email }]')).toMatch(/map of fields and values/);
    expect(await bad('url: http://x, do: [{ press: Entr }]')).toMatch(/no key "Entr"/);
    expect(await bad('url: http://x, read: { a: { from: b, what: some } }')).toMatch(/text, all or count/);
    expect(await bad('url: http://x, viewport: big')).toMatch(/1280x800/);
    expect(await bad('url: http://x, do: [back, { goto: /y }], viewport: 390x844')).toBe('read');
  });

  it('knows keys, production changes and where it sends', async () => {
    expect(keyOf('Enter')).toMatchObject({ key: 'Enter', vk: 13, text: '\r' });
    expect(keyOf('Control+Shift+A')).toMatchObject({ modifiers: 10, code: 'KeyA', vk: 65 });
    expect(keyOf('Control+A')!.text).toBeUndefined();
    expect(keyOf('+')).toMatchObject({ key: '+', text: '+' });
    expect(keyOf('Super+A')).toBeUndefined();
    const [look, act] = await load(
      'tests:\n  - { name: look, type: browser, url: "{{base}}/a", do: [{ waitFor: x }] }\n  - { name: act, type: browser, url: "{{base}}/a", do: [{ click: x }, { goto: "http://other.example/" }] }',
    );
    const vars = new VariableScope();
    expect(productionStep(look!, vars).changesData).toBe(false);
    expect(productionStep(act!, vars).changesData).toBe(true);
    expect(samplerOf('browser')!.targets!(act as never, (t) => t.replace('{{base}}', base))).toEqual([`${base}/a`, 'http://other.example/']);
  });

  it('does not run on a shared server', async () => {
    const before = getNetworkPolicy();
    try {
      setNetworkPolicy({ allowLocalFiles: false });
      expect(why((await run('tests:\n  - { name: x, type: browser, url: "{{base}}/login" }')).x)).toMatch(/do not run on this server/);
    } finally {
      setNetworkPolicy({ ...before, allowLocalFiles: before.allowLocalFiles });
    }
    expect(readdirSync(temp.dir).length).toBeGreaterThan(0);
  });
});
