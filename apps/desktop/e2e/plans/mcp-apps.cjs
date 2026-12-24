// MCP Apps and the MCP Registry: a tool's page is shown on its own origin, gets the result, calls a tool of its server and
// cannot reach the window or a site it did not name; a server found in a registry (a local one here) becomes a new server.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { createServer } = require('node:http');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { withExpect, step } = require('../lib.cjs');

const PORT = 4387;
const PAGE = `<!doctype html><html><body><h1 id="t">waiting</h1><script>
let id = 0; const open = new Map();
const ask = (method, params) => new Promise((ok, no) => { const i = ++id; open.set(i, [ok, no]); parent.postMessage({ jsonrpc: '2.0', id: i, method, params }, '*'); });
const tell = (method, params) => parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
addEventListener('message', async (e) => {
  const m = e.data;
  if (m.method === 'ui/notifications/tool-result') {
    const facts = ['city ' + m.params.structuredContent.city];
    const r = await ask('tools/call', { name: 'refresh', arguments: {} }); facts.push('tool ' + r.content[0].text);
    try { await ask('tools/call', { name: 'secret_tool', arguments: {} }); facts.push('HIDDEN TOOL RAN'); } catch { facts.push('hidden tool refused'); }
    try { parent.document.title; facts.push('WINDOW READ'); } catch { facts.push('window closed'); }
    try { await fetch('http://127.0.0.1:${PORT}/v0.1/servers'); facts.push('SITE REACHED'); } catch { facts.push('site closed'); }
    document.getElementById('t').textContent = facts.join(', ');
    tell('notifications/message', { level: 'info', data: facts.join(', ') });
  } else if (m.id !== undefined && !m.method) { const [ok, no] = open.get(m.id); m.error ? no(m.error) : ok(m.result); }
});
ask('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'w', version: '1' }, appCapabilities: {} }).then(() => tell('ui/notifications/initialized', {}));
</script></body></html>`;

let registry;
function prepare(ws) {
  const ui = { resourceUri: 'ui://weather/view' };
  mkdirSync(join(ws, 'mocks'), { recursive: true });
  const def = {
    name: 'e2e-weather',
    tools: [
      { name: 'show_weather', description: 'Shows the weather', _meta: { ui }, responses: [{ json: { city: 'Oslo' } }] },
      { name: 'refresh', description: 'Again', _meta: { ui: { ...ui, visibility: ['app'] } }, responses: [{ text: 'fresh' }] },
      { name: 'secret_tool', description: 'For the model only', _meta: { ui: { visibility: ['model'] } }, responses: [{ text: 'no' }] },
    ],
    resources: [{ uri: 'ui://weather/view', name: 'view', mimeType: 'text/html;profile=mcp-app', text: PAGE }],
  };
  writeFileSync(join(ws, 'mocks', 'e2e-weather.mcp-mock.yaml'), JSON.stringify(def));
  const p = join(ws, 'mcp-servers.json');
  const c = JSON.parse(readFileSync(p, 'utf8'));
  const list = Array.isArray(c) ? c : c.servers;
  list.push({ id: 'e2e-weather', name: 'E2E weather', transport: 'mock', mockFile: 'mocks/e2e-weather.mcp-mock.yaml' });
  writeFileSync(p, JSON.stringify(c, null, 2));
  registry = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        servers: [
          {
            server: {
              name: 'io.github.acme/tickets',
              title: 'Tickets',
              description: 'Reads tickets',
              version: '1.2.0',
              packages: [
                { registryType: 'npm', identifier: '@acme/tickets', version: '1.2.0', transport: { type: 'stdio' }, environmentVariables: [{ name: 'ACME_KEY', isRequired: true, isSecret: true }] },
              ],
            },
          },
        ],
        metadata: { count: 1 },
      }),
    );
  });
  return new Promise((r) => registry.listen(PORT, '127.0.0.1', r));
}

const H = `const text = (e) => (e ? e.textContent.replace(/\\s+/g, ' ').trim() : 'NONE');
  const put = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };`;

const steps = [
  step(
    'the-page-of-a-tool-is-shown-with-its-result',
    `${H} await __t.requests(); put(document.querySelector('aside input[placeholder^="Filter"]'), 'E2E weather'); await __t.sleep(800);
     const row = await __t.waitFor(() => [...document.querySelectorAll('aside [data-tree-row]')].find((b) => b.offsetParent && b.textContent.includes('E2E weather')), 5000); if (!row) return 'NO ROW';
     row.click(); await __t.sleep(1200); put(document.querySelector('aside input[placeholder^="Filter"]'), '');
     const connect = await __t.waitFor(() => button('Connect'), 5000); if (!connect) return 'NO Connect'; connect.click();
     const calls = await __t.waitFor(() => tab('Call Tools'), 8000); if (!calls) return 'NO TAB Call Tools'; calls.click();
     const run = await __t.waitFor(() => button('Execute'), 5000); if (!run) return 'NO Execute'; run.click();
     const app = await __t.waitFor(() => document.querySelector('[data-mcp-app]'), 8000); if (!app) return 'NO APP ' + text(document.querySelector('main')).slice(-300);
     [...app.querySelectorAll('label, button, input')].find((x) => /Messages/.test(x.textContent) || x.type === 'checkbox')?.click();
     const said = await __t.waitFor(() => { const l = [...app.querySelectorAll('[data-mcp-app-log] details')].find((d) => /notifications\\/message/.test(d.textContent)); return l && text(l); }, 8000);
     return text(app).slice(0, 60) + ' | ' + said;`,
  ),
  step(
    'a-server-of-the-registry-becomes-a-new-server',
    `${H} window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
     const palette = await __t.waitFor(() => vis('[role=dialog] input')[0], 5000); if (!palette) return 'NO PALETTE';
     put(palette, 'MCP Registry'); await __t.sleep(500);
     const hit0 = [...document.querySelectorAll('[role=dialog] [role=option]')].find((o) => /MCP Registry/.test(o.textContent)); if (!hit0) return 'NO COMMAND'; hit0.click();
     const box = await __t.waitFor(() => document.querySelector('[data-mcp-registry] input'), 5000); if (!box) return 'NO DIALOG';
     put(box, 'tickets'); await __t.sleep(200);
     [...document.querySelectorAll('[data-mcp-registry] button')].find((b) => b.textContent.trim() === 'Search').click();
     const hit = await __t.waitFor(() => document.querySelector('[data-registry-server="io.github.acme/tickets"]'), 8000); if (!hit) return 'NO RESULT ' + text(document.querySelector('[data-mcp-registry]'));
     const shown = text(hit);
     [...hit.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Use this').click(); await __t.sleep(600);
     return shown + ' | command: ' + document.querySelector('input[aria-label=Command]')?.value + ' | dialog open: ' + !!document.querySelector('[data-mcp-registry]');`,
  ),
];

module.exports = withExpect(
  steps,
  {
    'the-page-of-a-tool-is-shown-with-its-result': /^ui:\/\/weather\/view ?reaches no site.* \| .*city Oslo, tool fresh, hidden tool refused, window closed, site closed/,
    'a-server-of-the-registry-becomes-a-new-server':
      /^Tickets ?io\.github\.acme\/tickets 1\.2\.0.*npx -y @acme\/tickets@1\.2\.0 ?To fill in: ACME_KEY \(secret\).* \| command: npx -y @acme\/tickets@1\.2\.0 \| dialog open: false$/,
  },
  { prepare, after: () => registry?.close(), allowErrors: ['the-page-of-a-tool-is-shown-with-its-result'], env: { TESTPION_MCP_REGISTRY: `http://127.0.0.1:${PORT}` } },
);
