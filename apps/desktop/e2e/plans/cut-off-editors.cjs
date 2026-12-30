// Nothing is cut off in an editor either: one item of every kind in the smallest window (960 x 600), each of its tabs, also with the
// assistant open beside it (CUT_OFF in lib.cjs; the views are in cut-off-content). Then a long error in the MCP client's panes: the pane
// scrolls to the end of it, and what stands below it keeps its place. Part of the end-to-end UI regression suite.
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { withExpect, stepOf, CUT_OFF, windowSize } = require('../lib.cjs');

const PORT = 47412;
/** A server whose tool always fails with a long message, and one that is not there. */
function prepare(ws) {
  const file = join(ws, 'mcp-servers.json');
  const list = JSON.parse(readFileSync(file, 'utf8'));
  const collectionId = list.servers[0]?.collectionId;
  list.servers.push({ id: 'failing', name: 'Failing server', transport: 'streamable-http', url: `http://127.0.0.1:${PORT}/mcp`, collectionId });
  list.servers.push({ id: 'absent', name: 'Absent server', transport: 'streamable-http', url: `http://127.0.0.1:1/${'a-long-path-'.repeat(60)}`, collectionId });
  writeFileSync(file, JSON.stringify(list, null, 2));
}

const step = stepOf(CUT_OFF + `
  /** The error in an answer pane: its last line can be brought into view. */
  const reach = async () => {
    const pane = await __t.waitFor(() => vis('[data-error-pane]', main())[0], 15000); if (!pane) return 'NO ERROR PANE: ' + main().textContent.slice(0, 200);
    await __t.sleep(400);
    const box = pane.getBoundingClientRect(); const inWindow = box.bottom <= innerHeight + 1;
    pane.scrollTop = pane.scrollHeight; await __t.sleep(100);
    const last = pane.querySelector('[role=alert]').getBoundingClientRect();
    return 'in the window: ' + inWindow + ' | end reached: ' + (last.bottom <= pane.getBoundingClientRect().bottom + 1) + ' | cut off: ' + cutOff().length;
  };
  const openServer = async (id) => {
    await __t.requests(); await __t.servers();
    const row = await __t.waitFor(() => document.querySelector('[data-node-id="mcp-servers:mcp:' + id + '"] [data-tree-row]'), 5000); if (!row) return 'NO ROW';
    row.scrollIntoView({ block: 'center' }); await __t.sleep(200); await __t.real.click(row); await __t.sleep(1200);
    const c = await __t.waitFor(() => btn('Connect'), 6000); if (!c) return 'NO CONNECT';
    await __t.sleep(500); await __t.real.click(c); return '';
  };
`);
/** A new document of each kind of the + menu, and saved items found by their name. */
const NEW = ['HTTP request', 'GraphQL', 'gRPC', 'WebSocket', 'MQTT', 'Kafka', 'Socket.IO'];
const FOUND = ['GET with query parameters', 'petstore.json'];
const bad = `if (r !== 'ok' && r !== true && r !== undefined) return String(r);`;

const steps = [
  [
    'a-server-that-fails',
    `main:const long = 'There was an error processing your request. '.repeat(40);
     global.__failing = require('http').createServer((q, r) => { let t = ''; q.on('data', (d) => (t += d)); q.on('end', () => {
       if (q.method !== 'POST') { r.writeHead(405).end(); return; }
       const m = JSON.parse(t || '{}'); const send = (code, v) => r.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...v }));
       if (m.method === 'initialize') return send(200, { result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'failing', version: '1' } } });
       if (m.method === 'tools/list') return send(200, { result: { tools: [{ name: 'createUser', description: 'Always fails', inputSchema: { type: 'object', properties: { name: { type: 'string' }, note: { type: 'object' } } } }] } });
       if (m.method === 'tools/call') return send(500, { error: { code: -32500, message: long } });
       if (m.id === undefined) return r.writeHead(202).end();
       send(200, { error: { code: -32601, message: 'Method not found' } }); }); });
     await new Promise((r) => global.__failing.listen(${PORT}, '127.0.0.1', r)); return 'ready';`,
    false,
  ],
  ['smallest-window', windowSize(960, 600), false],
  ...NEW.map((k) => step(`new-${k.toLowerCase().replace(/\W+/g, '-')}`, `const r = await __t.newTab(${JSON.stringify(k)}); ${bad} return whole(${JSON.stringify(k)});`)),
  ...FOUND.map((k) => step(`item-${k.toLowerCase().replace(/\W+/g, '-')}`, `await __t.requests(); const r = await __t.find(${JSON.stringify(k)}); ${bad} await __t.sleep(900); return whole(${JSON.stringify(k)});`)),
  step(
    'item-dataset',
    `await __t.requests(); const r = vis('aside [data-tree-row], aside button').find((b) => b.textContent.trim().startsWith('CSVagent-cases.csv')); if (!r) return 'NO DATASET';
     r.click(); await __t.sleep(1200); return whole('Dataset');`,
  ),
  step(
    'a-double-click-opens-one-tab',
    `await __t.requests(); await __t.servers(); const r = document.querySelector('[data-node-id="mcp-servers:mcp:absent"] [data-tree-row]'); if (!r) return 'NO SERVER';
     r.scrollIntoView({ block: 'center' }); await __t.sleep(300); await __t.real.dblclick(r); await __t.sleep(1500);
     return 'tabs: ' + [...document.querySelectorAll('main [role=tablist] [role=tab]')].filter((t) => t.textContent.includes('Absent server')).length;`,
  ),
  step('item-mcp-mock', `await __t.requests(); await __t.servers(); await __t.open('Weather (offline mock)'); return whole('MCP mock');`),
  step(
    'mcp-connected',
    `const no = await openServer('failing'); if (no) return no;
     if (!(await __t.waitFor(() => btn('Execute'), 9000))) return 'NOT CONNECTED: ' + main().textContent.slice(0, 200);
     return whole('MCP server');`,
  ),
  step('mcp-tool-error-scrolls', `await __t.tab('Tools'); const run = await __t.waitFor(() => btn('Execute'), 5000); if (!run) return 'NO EXECUTE'; await __t.real.click(run); return (await reach()) + ' | says: ' + main().querySelector('[data-error-pane]').textContent.includes('answered with HTTP 500');`),
  step(
    'with-the-assistant-open',
    `const b = vis('header button').find((x) => x.getAttribute('aria-label') === 'AI assistant'); if (!b) return 'NO ASSISTANT BUTTON';
     await __t.real.click(b); await __t.sleep(1200);
     const open = vis('aside[aria-label="AI assistant"]').length > 0; const f = cutOff();
     const close = vis('button').find((x) => /^(Close|Hide)( the)?( AI)? ?(assistant|panel)?$/i.test(x.getAttribute('aria-label') ?? '')); if (close) await __t.real.click(close); await __t.sleep(300);
     return 'open: ' + open + ' | ' + (f.length ? f.slice(0, 5).join(' ; ') : 'ok');`,
  ),
  step('mcp-connection-error-scrolls', `const no = await openServer('absent'); if (no) return no; return reach();`),
  step(
    'mcp-trace-error-leaves-the-list',
    `await __t.tab('Protocol Trace'); await __t.sleep(500); const r = await reach();
     const list = vis('[role=tree]', main())[0]?.getBoundingClientRect(); return r + ' | list: ' + ((list?.height ?? 0) > 40);`,
  ),
  ['a-larger-window', windowSize(1440, 900), false],
  step('trace-in-a-larger-window', `return reach();`),
];

const REACHED = /^in the window: true \| end reached: true \| cut off: 0/;
module.exports = withExpect(
  steps,
  {
    ...Object.fromEntries(steps.filter((s) => /^(new|item)-|^mcp-connected$/.test(s[0])).map((s) => [s[0], /^ok$/])),
    'a-double-click-opens-one-tab': /^tabs: 1$/,
    'mcp-tool-error-scrolls': /^in the window: true \| end reached: true \| cut off: 0 \| says: true$/,
    'with-the-assistant-open': /^open: true \| ok$/,
    'mcp-connection-error-scrolls': REACHED,
    'mcp-trace-error-leaves-the-list': /^in the window: true \| end reached: true \| cut off: 0 \| list: true$/,
    'trace-in-a-larger-window': REACHED,
  },
  { prepare },
);
