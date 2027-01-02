import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserActions, loadTestsFromFile, recordBrowser, recordingAddress, Redactor, runTests, type BrowserRecording } from '../../packages/core/src/index.js';
import { findBrowser } from '../../packages/core/src/samplers/browser-host.js';
import { BrowserSessions } from '../../packages/core/src/samplers/browser.js';
import { fakeServices, tempDir } from '../helpers.js';

type TestResult = import('../../packages/core/src/index.js').TestResult;

const PAGES: Record<string, string> = {
  '/login': `<title>Sign in</title><h1>Clinic</h1>
    <form onsubmit="event.preventDefault(); location.href = '/home'">
    <label for="email">Email address</label><input id="email"><input id="pw" type="password" placeholder="Password">
    <label>Role <select id="role"><option value="v">Vet</option><option value="o">Office</option></select></label>
    <label><input id="keep" type="checkbox"> Stay signed in</label><button><span>Sign in</span></button></form>`,
  '/home': `<title>Home</title><h1>Welcome, Ada</h1><a href="/visits">Visits</a><div id="x1234" style="width:80px;height:30px" onclick="this.textContent='done'">  </div>`,
  '/opener': '<title>Shop</title><button id="in" onclick="window.open(\'/popup\')">Sign in with Clinic</button><button id="buy">Buy</button>',
  '/popup': `<title>Popup</title><input id="pw" type="password" aria-label="Kode"><button id="show" onclick="pw.type = 'text'">Show</button><button id="ok" onclick="window.close()">Done</button>`,
  '/visits': '<title>Visits</title><p>Twelve visits</p><my-box></my-box><script>customElements.define("my-box", class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = "<button>Export</button>"; } })</script>',
};

const temp = tempDir('tp-record-');
let server: Server;
let base = '';
beforeAll(async () => {
  server = createServer((q, r) => {
    const page = PAGES[q.url!.split('?')[0]!];
    r.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' }).end(page ? `<!doctype html>${page}` : 'Not here');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  temp.cleanup();
});

const until = async (what: string, ok: () => boolean | Promise<boolean>) => {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) if (await ok()) return;
  throw new Error(`never: ${what}`);
};

/** The person at the window: real mouse and keys, sent to the browser. */
function person(rec: BrowserRecording) {
  const evaluate = async <T>(expression: string) => ((await rec.send('Runtime.evaluate', { expression, returnByValue: true })) as { result: { value: T } }).result.value;
  const there = (css: string) => until(css, () => evaluate<boolean>(`document.readyState === 'complete' && !!(${css})`).catch(() => false));
  const click = async (js: string) => {
    await there(js);
    const { x, y } = await evaluate<{ x: number; y: number }>(`(() => { const r = (${js}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await rec.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  };
  const q = (css: string) => `document.querySelector(${JSON.stringify(css)})`;
  const key = async (k: string, code: string, vk: number, text?: string) => {
    await rec.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) });
    await rec.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
  };
  return { there, click, q, key, type: (text: string) => rec.send('Input.insertText', { text }), evaluate };
}

describe.skipIf(!findBrowser())('recording in the installed browser', () => {
  it('writes what a person did as a browser step that runs, with the password as a variable', { timeout: 180_000 }, async () => {
    const seen: string[][] = [];
    const rec = await recordBrowser({ url: `${base}/login`, name: 'Sign in', headless: true, onChange: (l) => seen.push(l) });
    let flow;
    try {
      const me = person(rec);
      await me.click(me.q('#email'));
      await me.type('ada@');
      await me.type('example.com');
      await me.click(me.q('#pw'));
      await me.type('s3cret-pass');
      // (a list cannot be opened in a window nobody sees: its first letter chooses, as a person may; on macOS an arrow key would open it)
      await me.evaluate(`document.querySelector('#role').focus()`);
      await me.key('o', 'KeyO', 79, 'o');
      await me.click(me.q('#keep'));
      // Enter in a field sends the form: the key is the action, not the click the browser makes of it
      await me.click(me.q('#email'));
      await me.key('Enter', 'Enter', 13, '\r');
      await me.there(`document.title === 'Home'`);
      await me.click(me.q('a'));
      await me.there(`document.title === 'Visits'`);
      await me.click(`document.querySelector('my-box').shadowRoot.querySelector('button')`);
      await until('the last click', () => rec.lines().includes('click "Export"'));
    } finally {
      flow = await rec.stop();
    }
    expect(flow.actions).toEqual([
      'fill "Email address" = "ada@example.com", "Password" = "{{password}}"',
      'select "Role" = "Office"',
      'check "Stay signed in"',
      'press "Enter"',
      'click "Visits"',
      'click "Export"',
      'waitForUrl "/visits"',
    ]);
    expect(flow.secrets).toEqual(['password']);
    expect(flow.text).not.toContain('s3cret');
    expect(JSON.stringify(seen)).not.toContain('s3cret');
    expect(flow.text).toMatch(/type: browser[\s\S]*expected: Visits/);
    expect(flow.notes.join(' ')).toMatch(/Set \{\{password\}\}/);

    // and it runs
    const file = join(temp.dir, 'recorded.yaml');
    writeFileSync(file, flow.text);
    const tests = [];
    for await (const t of loadTestsFromFile(file)) tests.push(t);
    const results: TestResult[] = [];
    const browsers = new BrowserSessions();
    try {
      await runTests({
        name: 't',
        tests,
        services: { ...fakeServices({ timeoutMs: 30_000, vars: { password: 's3cret-pass' } }), workspaceRoot: temp.dir, browsers },
        traceMode: 'none',
        onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)),
      });
    } finally {
      await browsers.close();
    }
    expect(results.map((r) => r.error?.message ?? r.checks.find((c) => !c.passed)?.message ?? '')).toEqual(['']);
  });

  it('records an address typed into the bar and Back, and ends when the window is closed', { timeout: 120_000 }, async () => {
    const rec = await recordBrowser({ url: `${base}/home`, headless: true });
    try {
      const me = person(rec);
      await me.there(`document.title === 'Home'`);
      await rec.send('Page.navigate', { url: `${base}/visits` });
      await until('goto', () => rec.lines().some((l) => l.startsWith('goto')));
      const h = (await rec.send('Page.getNavigationHistory')) as { currentIndex: number; entries: Array<{ id: number }> };
      await rec.send('Page.navigateToHistoryEntry', { entryId: h.entries[h.currentIndex - 1]!.id });
      await until('back', () => rec.lines().includes('back'));
      // a text that is selected on the page is to be there; an element with no name gets a selector
      await me.there(`document.title === 'Home'`);
      await me.click(me.q('#x1234'));
      await until('the click', () => rec.lines().some((l) => l.startsWith('click "css=')));
      await rec.send('Page.close');
      await rec.closed;
    } finally {
      const flow = await rec.stop();
      expect(flow.actions[0]).toBe(`goto "${base}/visits"`);
      expect(flow.actions[1]).toBe('back');
    }
  });
});

describe.skipIf(!findBrowser())('a window that a page opens', () => {
  it('goes back to the page when it closes itself, and a password that is shown stays unsaid', { timeout: 120_000 }, async () => {
    const rec = await recordBrowser({ url: `${base}/opener`, headless: true });
    let flow;
    try {
      const me = person(rec);
      await me.click(me.q('#in'));
      await me.there(`document.title === 'Popup'`);
      // (a person sees the window before acting; the recorder is attached to it within that moment)
      await new Promise((r) => setTimeout(r, 1500));
      await me.click(me.q('#pw'));
      await me.type('abc');
      await me.click(me.q('#show'));
      await me.click(me.q('#pw'));
      await me.type('defg');
      await until('typing', () => rec.lines().filter((l) => l.startsWith('fill')).length === 2);
      await me.click(me.q('#ok'));
      await me.there(`document.title === 'Shop'`);
      await me.click(me.q('#buy'));
      await until('the click back on the page', () => rec.lines().includes('click "Buy"'));
    } finally {
      flow = await rec.stop();
    }
    expect(flow.text).not.toMatch(/abc|defg/);
    expect(flow.actions).toEqual(['click "Sign in with Clinic"', 'fill "Kode" = "{{kode}}"', 'click "Show"', 'fill "Kode" = "{{kode}}"', 'click "Done"', 'click "Buy"']);

    // and the step follows the window there and back
    const file = join(temp.dir, 'popup.yaml');
    writeFileSync(file, flow.text);
    const tests = [];
    for await (const t of loadTestsFromFile(file)) tests.push(t);
    const results: TestResult[] = [];
    const browsers = new BrowserSessions();
    try {
      await runTests({
        name: 't',
        tests,
        services: { ...fakeServices({ timeoutMs: 30_000, vars: { kode: 'abcdefg' } }), workspaceRoot: temp.dir, browsers },
        traceMode: 'none',
        onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)),
      });
    } finally {
      await browsers.close();
    }
    expect(results.map((r) => r.error?.message ?? r.checks.find((c) => !c.passed)?.message ?? '')).toEqual(['']);
  });
});

describe('what was heard, as actions', () => {
  it('puts typing and fields together and names two secrets apart', () => {
    const a = new BrowserActions();
    a.add({ a: 'fill', id: '1', field: 'Name', value: 'A' });
    a.add({ a: 'fill', id: '1', field: 'Name', value: 'Ada' });
    a.add({ a: 'fill', id: '2', field: 'Password', secret: true });
    a.add({ a: 'fill', id: '3', field: 'Repeat password', secret: true });
    a.add({ a: 'click', field: 'Save' });
    a.add({ a: 'fill', id: '1', field: 'Name', value: 'Bea' });
    a.add({ a: 'note', value: 'Choosing a file is not recorded.' });
    const known = new Redactor();
    known.addSecret('Bea-token');
    a.add({ a: 'expect', value: 'Bea-token' });
    expect(a.lines(known)).toEqual([
      'fill "Name" = "Ada", "Password" = "{{password}}", "Repeat password" = "{{repeatPassword}}"',
      'click "Save"',
      'fill "Name" = "Bea"',
      'waitFor "[REDACTED]"',
    ]);
    expect(a.secrets).toEqual(['password', 'repeatPassword']);
    const f = a.flow('https://a.test/login?token=abc123456', { url: 'https://a.test/done', title: ' Done ' }, 'x', known);
    expect(f.text).not.toContain('abc123456');
    expect(f.notes.join(' ')).toMatch(/was masked/);
    expect(f.text).not.toMatch(/waitFor: Bea-token/);
    expect(f.actions.at(-1)).not.toContain('Bea-token');
  });

  it('reads an address as a person writes it', () => {
    expect(recordingAddress('shop.example.com/login')).toBe('https://shop.example.com/login');
    expect(recordingAddress('localhost:3000')).toBe('http://localhost:3000/');
    expect(() => recordingAddress('file:///c:/x')).toThrow(/not the address/);
    expect(() => recordingAddress(' ')).toThrow(/not the address/);
  });
});
