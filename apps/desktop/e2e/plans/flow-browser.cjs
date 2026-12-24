// A browser step in the flow designer: the "Browser page" block is added after a request, its address set, and Run flow signs
// in on a page of a small server with the installed browser; the step is green and its result says what the page showed.
// The same step with a button the page does not have fails with what the page offers and a picture of it.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const FILE = 'rest/browser-flow.yaml';
const PORT = 47423;
const START = ['name: Browser', 'tests:', '  - id: start', '    name: Ask the server', '    type: http', '    method: GET', `    url: http://127.0.0.1:${PORT}/login`, ''].join('\n');
const PAGE = `<!doctype html><title>Sign in</title><form onsubmit="event.preventDefault(); this.outerHTML = '<h1>Welcome ' + email.value + '</h1>'"><label>Email <input id="email"></label><label>Password <input type="password"></label><button>Sign in</button></form>`;
const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const setInput = (el, v) => { const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true })); };
  const enter = (el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const nodes = () => vis('[data-flow-designer] [data-flow-node]');
  const byId = (id) => nodes().find((n) => n.dataset.flowNode === id);
  const svg = () => document.querySelector('[data-flow-designer] [data-flow-diagram] svg');
  const pointer = (el, type, at) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, pointerType: 'mouse', isPrimary: true, ...at }));
  const editorText = () => (window.__monaco?.editor.getEditors() ?? []).find((e) => e.getDomNode()?.offsetParent)?.getValue() ?? 'NO EDITOR';
  const until = async (fn, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await __t.sleep(100)) { const v = await fn(); if (v) return v; } return undefined; };
  const fileText = () => window.aps.invoke('tests.read', { path: ${JSON.stringify(FILE)} });
  const clickBackground = () => { const s = svg(); const r = s.getBoundingClientRect(); const at = { clientX: r.left + 6, clientY: r.top + 6 }; pointer(s, 'pointerdown', at); pointer(s, 'pointerup', at); };
  const selectId = async (id) => { const n = byId(id); if (!n) return null; n.dispatchEvent(new MouseEvent('click', { bubbles: true })); return __t.waitFor(() => document.querySelector('[data-step-inspector="' + id + '"]'), 3000); };
  const add = async (label, id) => {
    const b = vis('[data-flow-add]')[0]; if (!b) return 'NO ADD BUTTON'; b.click();
    const item = await __t.waitFor(() => vis('[data-palette="blocks"] [role=option]').find((m) => m.querySelector('[data-command-label]')?.textContent.trim() === label), 2000); if (!item) return 'NO MENU ITEM ' + label;
    item.click();
    if (!(await __t.waitFor(() => byId(id), 6000))) return 'NO NODE ' + id + ': ' + nodes().map((n) => n.dataset.flowNode).join(',');
    return '';
  };
  // a protocol step's fields are plain inputs, written when they are left
  const setUrl = async (id, url) => {
    if (!(await selectId(id))) return false;
    const f = await __t.waitFor(() => vis('[data-step-inspector="' + id + '"] label').find((l) => l.textContent.trim().startsWith('Page address')), 3000); if (!f) return false;
    const u = f.control ?? f.parentElement.querySelector('input');
    u.focus(); setInput(u, url); u.blur();
    return !!(await until(async () => (await fileText()).includes('url: ' + url), 5000));
  };
`;
const step = stepOf(H);

const RUN = `
     const runs = async () => (await window.aps.invoke('runs.list')).items.filter((r) => /browser-flow/.test(JSON.stringify(r)));
     const before = (await runs()).length;
     const b = vis('[data-flow-designer] button, main button').find((x) => /^Run flow/.test(x.textContent.trim())); if (!b) return 'NO RUN BUTTON';
     await __t.real.click(b);
     const run = await until(async () => { const r = await runs(); return r.length > before ? r[0] : null; }, 45000); if (!run) return 'NO RUN';`;

const steps = [
  [
    'start-a-page',
    `main:
      const server = require('http').createServer((q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end(${JSON.stringify(PAGE)}));
      await new Promise((ok, no) => { server.once('error', no); server.listen(${PORT}, '127.0.0.1', ok); });
      global.__browserPage = server;
      return 'listening';`,
    false,
  ],
  step(
    'the-block-is-offered-and-added',
    `await window.aps.invoke('tests.write', { path: ${JSON.stringify(FILE)}, content: ${JSON.stringify(START)} });
     await __t.view('Tests'); await __t.sleep(800);
     const r = await __t.waitFor(() => [...document.querySelectorAll('[data-tree-row]')].find((b) => b.offsetParent && b.textContent.trim().endsWith('browser-flow.yaml')), 4000);
     if (!r) return 'NO ROW'; r.click(); await __t.sleep(1200);
     await __t.tab('Flow');
     if (!(await __t.waitFor(() => byId('start'), 6000))) return 'NO DESIGNER';
     await selectId('start');
     const e = await add('Browser page', 'sign-in-on-the-page'); if (e) return e;
     if (!(await setUrl('sign-in-on-the-page', 'http://127.0.0.1:${PORT}/login'))) return 'URL NOT SAVED';
     const t = await fileText();
     return 'type: ' + /type: browser/.test(t) + ' | clicks: ' + /click: Sign in/.test(t) + ' | on the canvas: ' + byId('sign-in-on-the-page').textContent.replace(/\\s+/g, ' ').includes('PAGE');`,
  ),
  step(
    'run-flow-signs-in-on-the-page',
    `${RUN}
     const text = JSON.stringify(await window.aps.invoke('runs.results', { runId: run.id }));
     return 'status: ' + (run.failed ? 'failed ' + text.slice(0, 400) : 'passed ' + run.passed) + ' | read: ' + /Welcome/.test(text);`,
  ),
  step(
    'a-button-that-is-not-there-says-what-is',
    `const t = await fileText();
     await window.aps.invoke('tests.write', { path: ${JSON.stringify(FILE)}, content: t.replace('click: Sign in', 'click: Log on').replace('type: browser', 'type: browser\\n    timeoutMs: 3000') });
     await __t.sleep(1500);
     ${RUN}
     const text = JSON.stringify(await window.aps.invoke('runs.results', { runId: run.id }));
     return 'failed: ' + run.failed + run.errors + ' | says: ' + /nothing on the page matches/.test(text) + ' | offers: ' + /Buttons and links on the page: Sign in/.test(text) + ' | picture: ' + /reports\\/browser\\/[^"]+\\.png/.test(text);`,
  ),
  [
    'stop-the-page',
    `main:
      global.__browserPage.closeAllConnections();
      await new Promise((r) => global.__browserPage.close(() => r()));
      return 'closed';`,
    false,
  ],
];

module.exports = withExpect(steps, {
  'start-a-page': /^listening$/,
  'the-block-is-offered-and-added': /^type: true \| clicks: true \| on the canvas: true$/,
  'run-flow-signs-in-on-the-page': /^status: passed 2 \| read: true$/,
  'a-button-that-is-not-there-says-what-is': /^failed: (10|01) \| says: true \| offers: true \| picture: true$/,
  'stop-the-page': /^closed$/,
});
