// Record in a browser: an empty flow offers it, the dialog starts the installed browser (without a window here) on a page
// of a small server, Stop writes a flow with a browser step for that page, which the designer opens and Run flow passes.
// What a person does in the window is covered by tests/unit/browser-record.test.ts (real clicks and keys).
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const PORT = 47424;
const PAGE = '<!doctype html><title>Sign in</title><h1>Clinic</h1><button>Sign in</button>';
const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const setInput = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  const until = async (fn, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await __t.sleep(100)) { const v = await fn(); if (v) return v; } return undefined; };
  const dialog = () => document.querySelector('[role=dialog]');
  const button = (re) => [...(dialog()?.querySelectorAll('button') ?? [])].find((b) => re.test(b.textContent.trim()));
  const nodes = () => vis('[data-flow-designer] [data-flow-node]');
`;
const step = stepOf(H);

const steps = [
  [
    'a-page-and-no-window',
    `main:
      process.env.TESTPION_BROWSER_HEADLESS = '1';
      const server = require('http').createServer((q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end(${JSON.stringify(PAGE)}));
      await new Promise((ok, no) => { server.once('error', no); server.listen(${PORT}, '127.0.0.1', ok); });
      global.__recordPage = server;
      return 'listening';`,
    false,
  ],
  step(
    'an-empty-flow-offers-the-browser',
    `await window.aps.invoke('tests.write', { path: 'rest/browser-record.yaml', content: 'name: Empty\\ntests: []\\n' });
     await __t.view('Tests'); await __t.sleep(800);
     const r = await __t.waitFor(() => [...document.querySelectorAll('[data-tree-row]')].find((b) => b.offsetParent && b.textContent.trim().endsWith('browser-record.yaml')), 4000);
     if (!r) return 'NO ROW'; r.click(); await __t.sleep(1200);
     await __t.tab('Flow');
     const chip = await __t.waitFor(() => vis('button').find((b) => b.textContent.trim() === 'Record in a browser'), 6000);
     if (!chip) return 'NO CHIP';
     chip.click();
     const d = await __t.waitFor(() => dialog(), 4000);
     return 'dialog: ' + !!d?.textContent.includes('Record in a browser') + ' | start is off without an address: ' + !!button(/^Start recording/)?.matches(':disabled, [aria-disabled=true]');`,
  ),
  step(
    'start-records',
    `setInput(dialog().querySelector('input[aria-label="Page address"]'), '127.0.0.1:${PORT}/login');
     setInput(dialog().querySelector('input[aria-label="Flow name"]'), 'E2E browser');
     await __t.sleep(200);
     button(/^Start recording/).click();
     const on = await until(() => button(/^Stop and create flow/), 40000);
     if (!on) return 'NOT STARTED: ' + dialog()?.textContent.slice(0, 300);
     const running = await window.aps.invoke('app.running');
     return 'recording: ' + /recording/.test(dialog().textContent) + ' | in Running: ' + running.some((i) => i.kind === 'browser-recording');`,
  ),
  step(
    'stop-writes-the-flow-and-opens-it',
    `await __t.sleep(1000);
     button(/^Stop and create flow/).click();
     const closed = await until(() => !dialog(), 15000);
     const text = await until(async () => { try { return (await window.aps.invoke('tests.read', { path: 'recorded/e2e-browser.yaml' })); } catch { return null; } }, 6000);
     const node = await __t.waitFor(() => nodes().find((n) => n.textContent.includes('PAGE')), 8000);
     const running = await window.aps.invoke('app.running');
     return 'closed: ' + !!closed + ' | step: ' + /type: browser/.test(text) + ' | address: ' + text.includes('url: http://127.0.0.1:${PORT}/login') + ' | title checked: ' + /expected: Sign in/.test(text) + ' | on the canvas: ' + !!node + ' | still running: ' + running.some((i) => i.kind === 'browser-recording');`,
  ),
  step(
    'the-recorded-flow-runs',
    `const runs = async () => (await window.aps.invoke('runs.list')).items.filter((r) => /e2e-browser/i.test(JSON.stringify(r)));
     const before = (await runs()).length;
     const b = vis('[data-flow-designer] button, main button').find((x) => /^Run flow/.test(x.textContent.trim())); if (!b) return 'NO RUN BUTTON';
     await __t.real.click(b);
     const run = await until(async () => { const r = await runs(); return r.length > before ? r[0] : null; }, 45000); if (!run) return 'NO RUN';
     return 'failed: ' + run.failed + ' | passed: ' + run.passed;`,
  ),
  [
    'stop-the-page',
    `main:
      delete process.env.TESTPION_BROWSER_HEADLESS;
      global.__recordPage.closeAllConnections();
      await new Promise((r) => global.__recordPage.close(() => r()));
      return 'closed';`,
    false,
  ],
];

module.exports = withExpect(steps, {
  'a-page-and-no-window': /^listening$/,
  'an-empty-flow-offers-the-browser': /^dialog: true \| start is off without an address: true$/,
  'start-records': /^recording: true \| in Running: true$/,
  'stop-writes-the-flow-and-opens-it': /^closed: true \| step: true \| address: true \| title checked: true \| on the canvas: true \| still running: false$/,
  'the-recorded-flow-runs': /^failed: 0 \| passed: 1$/,
  'stop-the-page': /^closed$/,
});
