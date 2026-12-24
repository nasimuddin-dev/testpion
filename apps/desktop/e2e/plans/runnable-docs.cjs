// Runnable documentation: the ```http blocks of a collection's description have a Run button in its Docs tab; a block that needs
// a value of an earlier one runs that one first, the answer is shown under the block, and Run all says how many passed.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const PORT = 47434;
const F = '```';
const PAGE = `Create an order, then read it.\n\n${F}http\n@base = http://127.0.0.1:${PORT}\n\n# @name create\n# @expect 201\n# @extract orderId = $.id\nPOST {{base}}/orders\nContent-Type: application/json\n\n{ "pet": "Rex" }\n${F}\n\nThe order is open:\n\n${F}http\n# @expect $.status = open\nGET {{base}}/orders/{{orderId}}\n${F}\n\n${F}http no-run\nDELETE {{base}}/everything\n${F}\n\n${F}http\n# @expect $.status = shipped\nGET {{base}}/orders/{{orderId}}\n${F}\n`;
const prepare = (ws) =>
  writeFileSync(
    join(ws, 'collections', 'e2e-docs.json'),
    JSON.stringify(
      {
        id: 'e2e-docs',
        name: 'E2E docs',
        description: PAGE,
        variables: [],
        items: [{ kind: 'http', id: 'e2e-docs-one', name: 'Docs request', request: { method: 'GET', url: `http://127.0.0.1:${PORT}/x`, headers: [] } }],
      },
      null,
      2,
    ),
  );

const step = stepOf(`
  const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const runs = () => vis('[data-doc-block] button').filter((b) => b.textContent.trim() === 'Run');
  const shown = () => vis('[data-doc-block]').map((b) => { const r = b.querySelector('[data-doc-result]'); return r ? r.getAttribute('data-doc-result') + ' ' + r.querySelector('span')?.textContent.trim() : '-'; }).join(', ');
`);

const steps = [
  [
    'start-a-server',
    `main:
      const http = require('http');
      const server = http.createServer((req, res) => { res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 7, status: 'open', url: req.url })); });
      await new Promise((r, j) => { server.once('error', j); server.listen(${PORT}, '127.0.0.1', r); });
      global.__docsServer = server;
      return 'listening';`,
    false,
  ],
  step(
    'blocks-have-a-run-button',
    `await __t.requests(); await __t.find('Docs request'); await __t.sleep(600);
     vis('nav[aria-label="Where this request is saved"] button')[0]?.click(); await __t.sleep(1000);
     const tab = vis('main [role=tab]').find((t) => /^Doc/.test(t.textContent.trim())); if (!tab) return 'NO DOCS TAB: ' + vis('main [role=tab]').map((t) => t.textContent.trim()).join(',');
     tab.click(); await __t.waitFor(() => runs().length, 6000);
     return 'run: ' + runs().length + ' | all: ' + vis('[data-doc-all] button')[0]?.textContent.trim();`,
  ),
  step(
    'a-block-runs-the-one-it-needs',
    `runs()[1].click(); await __t.waitFor(() => vis('[data-doc-result]').length === 2, 10000); return shown() + ' | answer: ' + /orders\\/7/.test(vis('[data-doc-result]')[1]?.textContent ?? '');`,
  ),
  step(
    'run-all',
    `vis('[data-doc-all] button')[0].click(); await __t.waitFor(() => vis('[data-doc-result]').length === 3, 10000); return shown() + ' | ' + vis('[data-doc-all]')[0].textContent.trim();`,
  ),
  ['clean-up', `main:\n global.__docsServer.closeAllConnections(); await new Promise((r) => global.__docsServer.close(() => r())); return 'closed';`, false],
];

module.exports = withExpect(
  steps,
  {
    'start-a-server': /^listening$/,
    'blocks-have-a-run-button': /^run: 3 \| all: Run all 3 blocks$/,
    'a-block-runs-the-one-it-needs': /^passed 201, passed 200, - \| answer: true$/,
    'run-all': /^passed 201, passed 200, failed 200 \| Run all 3 blocks1 failed$/,
    'clean-up': /^closed$/,
  },
  { prepare },
);
