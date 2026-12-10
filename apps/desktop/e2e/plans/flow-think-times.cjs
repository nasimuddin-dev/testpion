// Keep think times in the Create flow dialog, with its two settings. A recording with known times is loaded as a
// session (a login, the cart half a second later, an order after 2.3 s, a logout after a 46.9 s break), its four rows
// are selected and "Create flow from 4 selected…" opens the dialog. The two fields are there only while "Keep think
// times" is on, with 1s and 30s in them; the count line follows what is typed (a gap of 200ms makes the cart its own
// transaction, a longest pause of 2s cuts the pauses); a text that is not a duration is said under its field and
// Create waits for it; Create writes a flow with the transactions and a delay step before three of them.
// Nothing here depends on the clock: every time comes from the session file.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const T0 = Date.parse('2026-12-05T09:00:00Z');
const entry = (ms, method, path, status = 200) => ({
  startedDateTime: new Date(T0 + ms).toISOString(),
  time: 100,
  request: { method, url: `http://shop.test${path}`, httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
  response: {
    status,
    statusText: 'OK',
    httpVersion: 'HTTP/1.1',
    headers: [{ name: 'content-type', value: 'application/json' }],
    cookies: [],
    content: { size: 2, mimeType: 'application/json', text: '{}' },
    redirectURL: '',
    headersSize: -1,
    bodySize: 2,
  },
  cache: {},
  timings: { send: 1, wait: 98, receive: 1 },
});
const HAR = JSON.stringify(
  JSON.stringify({
    log: {
      version: '1.2',
      creator: { name: 'e2e', version: '1' },
      entries: [entry(0, 'POST', '/api/login'), entry(600, 'GET', '/api/cart'), entry(3000, 'POST', '/api/orders', 201), entry(50000, 'POST', '/api/logout', 204)],
    },
  }),
);

const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const setInput = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  const rowOf = (text) => [...document.querySelectorAll('main [role=row]')].find((r) => r.textContent.includes(text));
  const dialog = () => document.querySelector('[data-create-flow-dialog]');
  const one = (sel) => dialog()?.querySelector(sel);
  const toggle = () => one('[data-flow-think-times]');
  const gap = () => one('[data-flow-think-gap]');
  const max = () => one('[data-flow-think-max]');
  const count = () => (one('[data-flow-transactions]')?.textContent ?? '').replace(/\\s+/g, ' ').trim();
  const countIs = (re, ms = 6000) => __t.waitFor(() => (re.test(count()) ? count() : null), ms);
  const nodes = () => vis('[data-flow-designer] [data-flow-node]');
`;
const step = stepOf(H);

const PATHS = `['/api/login', '/api/cart', '/api/orders', '/api/logout']`;
const steps = [
  step(
    'load-a-recording',
    `await __t.view('Debugger'); await __t.sleep(500);
     const r = await window.aps.invoke('debug.openSession', { text: ${HAR} });
     const shown = await __t.waitFor(() => (${PATHS}.every((p) => rowOf(p)) ? true : null), 8000);
     return 'loaded: ' + r.loaded + ' | rows: ' + !!shown;`,
  ),
  step(
    'select-and-open-the-dialog',
    `// the rows are looked up again before each click: a selection re-renders them
     const find = (i) => rowOf(${PATHS}[i]);
     if ([0, 1, 2, 3].some((i) => !find(i))) return 'NO ROWS';
     find(0).dispatchEvent(new MouseEvent('click', { bubbles: true })); await __t.sleep(200);
     for (const i of [1, 2, 3]) { find(i).dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })); await __t.sleep(250); }
     const last = find(3); const rr = last.getBoundingClientRect();
     last.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rr.left + 40, clientY: rr.top + 5 }));
     const item = await __t.waitFor(() => [...document.querySelectorAll('[role=menuitem]')].find((m) => /^Create flow from 4 selected/.test(m.textContent.trim())), 3000);
     if (!item) return 'NO MENU ITEM: ' + [...document.querySelectorAll('[role=menuitem]')].map((m) => m.textContent.trim()).join(' / ');
     item.click();
     const d = await __t.waitFor(() => dialog(), 4000); if (!d) return 'NO DIALOG';
     const n = await __t.waitFor(() => (d.querySelectorAll('[data-flow-step]').length === 4 ? 4 : null), 6000);
     return 'steps: ' + n + ' | toggle: ' + !!toggle() + ' on: ' + (toggle()?.getAttribute('aria-checked') === 'true');`,
  ),
  step(
    'fields-only-with-the-toggle',
    `if (!toggle()) return 'NO TOGGLE';
     const before = 'fields: ' + !!(gap() || max() || one('[data-flow-think-settings]')) + ' count: ' + !!one('[data-flow-transactions]');
     toggle().click();
     const on = await __t.waitFor(() => (gap() && max() ? true : null), 4000); if (!on) return 'NO FIELDS | before ' + before;
     const first = await countIs(/^3 transactions, /);
     const labels = [...one('[data-flow-think-settings]').querySelectorAll('label > span:first-child')].map((s) => s.textContent.trim()).join(' / ');
     const defaults = gap().value + ',' + max().value;
     toggle().click();
     const off = await __t.waitFor(() => (!gap() && !max() && !one('[data-flow-transactions]') ? true : null), 4000);
     toggle().click();
     const again = await __t.waitFor(() => (gap() && max() ? true : null), 4000);
     return 'off ' + before + ' | on: ' + defaults + ' | ' + labels + ' | ' + first + ' | off again: ' + !!off + ' | on again: ' + !!again;`,
  ),
  step(
    'count-follows-the-fields',
    `if (!gap() || !max()) return 'NO FIELDS';
     const usual = await countIs(/^3 transactions, 32\\.3 s of pauses$/);
     setInput(gap(), '200ms');
     const fine = await countIs(/^4 transactions, 32\\.8 s of pauses$/);
     setInput(max(), '2s');
     const capped = await countIs(/^4 transactions, 4\\.5 s of pauses$/);
     setInput(gap(), '5');
     const coarse = await countIs(/^2 transactions, 2\\.0 s of pauses$/);
     return [usual, fine, capped, coarse].map((x) => x ?? 'NOT SHOWN (' + count() + ')').join(' | ');`,
  ),
  step(
    'not-a-duration',
    `if (!gap() || !max()) return 'NO FIELDS';
     const create = document.querySelector('[data-create-flow]'); if (!create) return 'NO CREATE';
     setInput(max(), 'soon');
     const said = await __t.waitFor(() => one('[data-flow-think-problem="max"]')?.textContent.trim() || null, 6000);
     const waits = create.disabled + ' (' + (create.getAttribute('title') ?? '').slice(0, 37) + ')';
     setInput(gap(), '200ms'); setInput(max(), '1s');
     const back = await countIs(/^4 transactions, 2\\.5 s of pauses$/);
     const clear = await __t.waitFor(() => (!one('[data-flow-think-problem]') && !create.disabled ? true : null), 4000);
     return 'said: ' + said + ' | create waits: ' + waits + ' | corrected: ' + back + ' | create ready: ' + !!clear;`,
  ),
  step(
    'create-writes-transactions-and-delays',
    `const d = dialog(); if (!d) return 'NO DIALOG';
     setInput(d.querySelector('input[aria-label="Flow file name"]'), 'e2e think times');
     const named = await __t.waitFor(() => (/tests\\/recorded\\/e2e-think-times\\.yaml/.test(d.textContent) ? true : null), 6000); if (!named) return 'NO FILE NAME';
     await countIs(/^4 transactions, 2\\.5 s of pauses$/);
     document.querySelector('[data-create-flow]').click();
     const des = await __t.waitFor(() => (document.querySelector('[data-flow-designer]') && nodes().length >= 4 ? true : null), 10000);
     const text = await window.aps.invoke('tests.read', { path: 'recorded/e2e-think-times.yaml' });
     const inTransactions = (text.match(/load:\\s*\\{?\\s*transaction:/g) ?? []).length;
     const delays = [...text.matchAll(/type: delay\\s+ms: (\\d+)/g)].map((m) => m[1]).join(',');
     return 'designer: ' + !!des + ' | steps in a transaction: ' + inTransactions + ' | delays: ' + delays + ' | dialog closed: ' + !dialog();`,
  ),
];

module.exports = withExpect(steps, {
  'load-a-recording': /^loaded: 4 \| rows: true$/,
  'select-and-open-the-dialog': /^steps: 4 \| toggle: true on: false$/,
  'fields-only-with-the-toggle':
    /^off fields: false count: false \| on: 1s,30s \| New transaction after a pause of \/ Longest pause kept \| 3 transactions, 32\.3 s of pauses \| off again: true \| on again: true$/,
  'count-follows-the-fields': /^3 transactions, 32\.3 s of pauses \| 4 transactions, 32\.8 s of pauses \| 4 transactions, 4\.5 s of pauses \| 2 transactions, 2\.0 s of pauses$/,
  'not-a-duration':
    /^said: "soon" is not a duration: write 1s, 500ms or 2m \| create waits: true \(Correct the think time settings first\) \| corrected: 4 transactions, 2\.5 s of pauses \| create ready: true$/,
  'create-writes-transactions-and-delays': /^designer: true \| steps in a transaction: 4 \| delays: 500,1000,1000 \| dialog closed: true$/,
});
