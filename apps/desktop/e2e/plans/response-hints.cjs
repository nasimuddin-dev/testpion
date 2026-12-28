// What a response says besides its body: the rate limit (badge, Headers tab) and the path of the JSON field under the pointer.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const PORT = 47438;
const request = (id, name, path) => ({ kind: 'http', id, name, request: { method: 'GET', url: `http://127.0.0.1:${PORT}${path}`, headers: [] } });
const prepare = (ws) =>
  writeFileSync(join(ws, 'collections', 'e2e-hints.json'), JSON.stringify({ id: 'e2e-hints', name: 'E2E hints', variables: [], items: [request('e2e-low', 'Nearly used up', '/low'), request('e2e-plenty', 'Plenty left', '/plenty')] }, null, 2));

const step = stepOf(`
  const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const tab = async (name) => { vis('[role="tablist"][aria-label="Response"] [role="tab"]').find((b) => b.textContent.trim().startsWith(name))?.click(); await __t.sleep(400); };
  const send = async (name) => { await __t.requests(); await __t.find(name); await __t.sleep(500); await __t.sendAndWait(15000); };
  const badge = () => vis('[data-response-rate-limit]')[0]?.textContent.trim() ?? 'none';
  const section = async () => { await tab('Headers'); return vis('[data-rate-limit]')[0]?.innerText.replace(/\\s+/g, ' ') ?? 'NO SECTION'; };
  const over = async (key) => { const b = vis('button.syn-key').find((x) => x.textContent === key); if (!b) return 'NO KEY ' + key; b.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); await __t.sleep(150); return vis('[data-json-path]')[0]?.dataset.jsonPath ?? 'NO PATH'; };
`);

const steps = [
  [
    'start-the-api',
    `main:
      const http = require('http');
      const server = http.createServer((req, res) => {
        const low = req.url === '/low';
        res.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': low ? '12' : '4900', 'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 3600) });
        res.end(JSON.stringify({ items: [{ name: 'Rex' }], total: 1 }));
      });
      await new Promise((r, j) => { server.once('error', j); server.listen(${PORT}, '127.0.0.1', r); });
      global.__hintServer = server;
      return 'listening';`,
    false,
  ],
  step('few-left', `await send('Nearly used up'); await tab('Body'); return badge();`),
  step('path-of-a-field', `const a = await over('"total"'); const b = await over('0'); const list = vis('[data-json-path]')[0].parentElement; list.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); await __t.sleep(150); return a + ' | ' + b + ' | after leaving: ' + vis('[data-json-path]').length;`),
  step('what-is-left', `return await section();`),
  step('plenty-is-quiet', `await send('Plenty left'); return badge() + ' | ' + (await section());`),
  ['stop-the-api', `main: await new Promise((r) => { global.__hintServer.close(r); global.__hintServer.closeAllConnections(); }); return 'stopped';`, false],
];

module.exports = withExpect(
  steps,
  {
    'start-the-api': /^listening$/,
    'few-left': /^few calls left$/,
    'path-of-a-field': /^\$\.total \| \$\.items\[0\] \| after leaving: 0$/,
    'what-is-left': /^Rate limit 12 of 5,000 left, full again in (59|60) min$/,
    'plenty-is-quiet': /^none \| Rate limit 4,900 of 5,000 left, full again in (59|60) min$/,
    'stop-the-api': /^stopped$/,
  },
  { prepare },
);
