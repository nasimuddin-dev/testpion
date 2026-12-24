// Consumer contracts (Pact files): Export with the format Pact contract asks who reads and who gives the answers; a contract among the
// test files is shown as its interactions, runs against the provider, says what differs, and cannot be edited step by step.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { withExpect, stepOf } = require('../lib.cjs');

const PORT = 47436;
const one = (description, path, body) => ({ description, request: { method: 'GET', path }, response: { status: 200, body, matchingRules: { body: { $: { matchers: [{ match: 'type' }] } } } } });
const prepare = (ws) => {
  mkdirSync(join(ws, 'tests', 'contracts'), { recursive: true });
  writeFileSync(
    join(ws, 'tests', 'contracts', 'web-orders.json'),
    JSON.stringify({ consumer: { name: 'web' }, provider: { name: 'orders' }, interactions: [one('one order', '/orders/10', { id: 1, status: 'open' }), one('its customer', '/orders/10', { customer: 'Ann' })], metadata: { pactSpecification: { version: '3.0.0' } } }, null, 2),
  );
  const env = join(ws, 'environments', 'public.json');
  const e = JSON.parse(readFileSync(env, 'utf8'));
  e.variables = [...e.variables.filter((v) => v.key !== 'baseUrl'), { key: 'baseUrl', value: `http://127.0.0.1:${PORT}`, enabled: true }];
  writeFileSync(env, JSON.stringify(e, null, 2));
};

const step = stepOf(`const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);`);

const steps = [
  [
    'start-a-provider',
    `main:
      const http = require('http');
      const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 10, status: 'paid' })); });
      await new Promise((r, j) => { server.once('error', j); server.listen(${PORT}, '127.0.0.1', r); });
      global.__pactServer = server;
      return 'started';`,
  ],
  step(
    'the-contract-runs',
    `const r = await window.aps.invoke('tests.run', { paths: ['contracts/web-orders.json'], environment: 'public' });
     const page = await __t.waitFor(async () => { const x = await window.aps.invoke('runs.results', { runId: r.runId }).catch(() => undefined); return x?.items?.length >= 2 ? x : undefined; }, 15000);
     return page ? page.items.map((x) => x.name + ': ' + x.status + ' ' + (x.checks ?? []).filter((c) => !c.passed).map((c) => c.message).join() + (x.error?.message ?? '')).sort().join(' | ') : 'NO RESULTS ' + JSON.stringify(r);`,
  ),
  step(
    'it-opens-as-its-interactions',
    `await __t.view('Tests'); await __t.sleep(1000);
     const row = (n) => vis('[data-tree-row]').find((b) => b.textContent.trim().endsWith(n));
     if (!row('web-orders.json')) { const f = row('contracts') ?? vis('[data-tree-row]').find((b) => /contracts/.test(b.textContent)); if (!f) return 'NO FOLDER'; f.click(); await __t.sleep(700); }
     if (!row('web-orders.json')) return 'NO ROW'; row('web-orders.json').click(); await __t.sleep(1500);
     const text = document.querySelector('main').innerText;
     return 'interactions: ' + ['one order', 'its customer'].filter((x) => text.includes(x)).length;`,
  ),
  step(
    'it-cannot-be-edited-as-a-flow',
    `const r = await window.aps.invoke('tests.flowEdit', { file: 'contracts/web-orders.json', op: { op: 'add', step: { type: 'http', name: 'x', url: 'http://x' } } }).then(() => 'EDITED', (e) => e.message); return r;`,
  ),
  step(
    'export-asks-who',
    `await __t.view('Collections'); await __t.sleep(1000);
     const b = vis('[aria-label="Export a collection or the workspace"]')[0]; if (!b) return 'NO EXPORT';
     await __t.real.click(b); const d = await __t.waitFor(() => vis('[role=dialog]')[0], 5000); if (!d) return 'NO DIALOG'; await __t.sleep(400);
     const f = vis('select[aria-label=Format]', d)[0]; if (!f) return 'NO FORMAT';
     Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(f, 'pact'); f.dispatchEvent(new Event('change', { bubbles: true })); await __t.sleep(400);
     return vis('select, input', d).map((e) => (e.getAttribute('aria-label') ?? '?') + '=' + (e.tagName === 'SELECT' ? e.selectedOptions[0].textContent.trim() : e.placeholder)).join(' | ');`,
  ),
  ['stop-it', `main: global.__pactServer?.close(); return 'stopped';`],
];

module.exports = withExpect(steps, { 'export-asks-who': /What to export=.*\| Format=Pact contract \(\.json\) \| Consumer=web-shop \| Provider=\S/, 'it-cannot-be-edited-as-a-flow': /This is a contract/, 'it-opens-as-its-interactions': /^interactions: 2$/, 'the-contract-runs': /^its customer: failed \$\.customer: is missing \| one order: passed $/ }, { prepare });
