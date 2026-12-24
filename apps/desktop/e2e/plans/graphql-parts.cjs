// GraphQL in the app: a query with @defer shows the answer put together, with the parts and when each came; a subscription
// over server-sent events (Connection tab) lists its events and ends.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const PORT = 47424;
const H = `
  const vis = (s) => [...document.querySelectorAll(s)].filter((x) => x.getClientRects().length);
  const write = async (query) => {
    const ed = await __t.waitFor(() => (window.__monaco?.editor.getEditors() ?? []).find((e) => e.getDomNode()?.offsetParent && /graphql/.test(e.getModel()?.getLanguageId() ?? '')), 6000);
    if (!ed) return false; ed.setValue(query); await __t.sleep(500); return true;
  };
  const press = (name) => { const b = vis('main button').find((x) => x.textContent.trim() === name); b?.click(); return !!b; };
`;
const step = stepOf(H);
const steps = [
  [
    'server',
    `main:
      const part = (o) => '\\r\\nContent-Type: application/json\\r\\n\\r\\n' + JSON.stringify(o) + '\\r\\n---';
      const server = require('http').createServer((req, res) => {
        let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
          const q = JSON.parse(b || '{}').query ?? '';
          if (/subscription/.test(q)) {
            res.writeHead(200, { 'content-type': 'text/event-stream' }); let n = 0;
            const t = setInterval(() => { n++; res.write('event: next\\ndata: ' + JSON.stringify({ data: { tick: n } }) + '\\n\\n'); if (n === 3) { clearInterval(t); res.end('event: complete\\ndata:\\n\\n'); } }, 80);
            return;
          }
          res.writeHead(200, { 'content-type': 'multipart/mixed; boundary="-"' });
          res.write('\\r\\n---' + part({ data: { pet: { id: 1 } }, hasNext: true }));
          setTimeout(() => res.end(part({ incremental: [{ path: ['pet'], data: { name: 'Bella' } }], hasNext: false }) + '--\\r\\n'), 200);
        });
      });
      await new Promise((ok, no) => { server.once('error', no); server.listen(${PORT}, '127.0.0.1', ok); });
      global.__gqlParts = server;
      return 'listening';`,
    false,
  ],
  step(
    'an-answer-in-parts',
    `await __t.requests(); await __t.sleep(400);
     for (const t of ['GraphQL (public', 'GraphQL12', 'Countries3']) { await __t.expand(t); await __t.sleep(250); }
     vis('aside button[data-tree-row]').find((b) => /Country by code/.test(b.textContent)).click(); await __t.sleep(1500);
     const ep = vis('main [aria-label="GraphQL endpoint"]')[0]; if (!ep) return 'NO ENDPOINT';
     const inp = ep.matches('input') ? ep : ep.querySelector('input') ?? ep;
     inp.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inp, 'http://127.0.0.1:${PORT}/graphql'); inp.dispatchEvent(new Event('input', { bubbles: true })); inp.blur();
     if (!(await write('query { pet { id ... @defer { name } } }'))) return 'NO EDITOR';
     press('Run');
     const badge = await __t.waitFor(() => vis('main [data-gql-parts]')[0], 8000); if (!badge) return 'NO PARTS: ' + document.querySelector('main').innerText.slice(-300);
     await __t.tab('Raw'); await __t.sleep(400);
     const whole = vis('main [data-output="graphql.response"]')[0].innerText;
     await __t.tab('Parts'); await __t.sleep(400);
     const parts = vis('main [data-output="graphql.response"] section');
     return badge.textContent + ' | whole: ' + /Bella/.test(whole) + ' | parts: ' + parts.length + ' | timed: ' + /after \\d+/i.test(parts[1].innerText);`,
  ),
  step(
    'a-subscription-over-server-sent-events',
    `await write('subscription { tick }');
     await __t.tab('Connection'); await __t.sleep(300);
     vis('main [role=radio]').find((r) => r.textContent.trim() === 'Server-sent events')?.click(); await __t.sleep(300);
     if (!press('Subscribe')) return 'NO SUBSCRIBE';
     const rows = await __t.waitFor(() => { const r = vis('main [data-output="graphql.events"] button').filter((b) => /next/.test(b.textContent)); return r.length === 3 ? r : null; }, 8000);
     await __t.sleep(500);
     return 'events: ' + (rows?.length ?? 0) + ' | over: ' + /graphql-sse|ended/.test(document.querySelector('main').innerText) + ' | ended: ' + vis('main span').some((x) => x.textContent.trim() === 'ended');`,
  ),
  ['server-down', `main: global.__gqlParts?.closeAllConnections(); global.__gqlParts?.close(); return 'down';`, false],
];

module.exports = withExpect(steps, {
  'an-answer-in-parts': /^2 parts \| whole: true \| parts: 2 \| timed: true$/,
  'a-subscription-over-server-sent-events': /^events: 3 \| over: true \| ended: true$/,
});
