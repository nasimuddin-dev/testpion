// Stop ends an MCP tool call that is running (the server is told); closing a GraphQL tab that was never saved, and View > Reload
// with an edited test file, ask before typed work is dropped.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { withExpect, stepOf } = require('../lib.cjs');

/** A stdio server with one tool that never answers; what it was told about a cancelled call goes to a file. */
function prepare(ws) {
  const file = join(ws, 'slow-server.cjs');
  writeFileSync(
    file,
    `const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
     require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
       const m = JSON.parse(l);
       if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'slow', version: '1' } } });
       else if (m.method === 'tools/list') out({ id: m.id, result: { tools: [{ name: 'sleep_forever', description: 'Never answers', inputSchema: { type: 'object', properties: {} } }] } });
       else if (m.method === 'notifications/cancelled') process.stderr.write('CANCELLED\\n');
       else if (m.id !== undefined && m.method !== 'tools/call') out({ id: m.id, error: { code: -32601, message: 'no such method' } });
     });`,
  );
  const p = join(ws, 'mcp-servers.json');
  const list = JSON.parse(readFileSync(p, 'utf8'));
  list.servers.push({ id: 'slow-server', name: 'Slow server', transport: 'stdio', command: 'node', args: [file] });
  writeFileSync(p, JSON.stringify(list, null, 2));
}

const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const button = (label, root = 'main') => vis(root + ' button').find((b) => b.textContent.trim() === label);
  const dialog = (re) => vis('[role=dialog], [role=alertdialog]').find((d) => re.test(d.textContent));
  const answer = async (label) => { const d = await __t.waitFor(() => dialog(/Unsaved changes/), 4000); if (!d) return 'NO DIALOG'; const t = d.textContent.replace(/\\s+/g, ' ').trim(); [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === label)?.click(); await __t.sleep(700); return t; };
  const palette = async (text) => { await __t.esc(); await __t.sleep(200); await __t.real.key('k', { ctrl: true }); await __t.waitFor(() => document.querySelector('[role=dialog] input[placeholder]'), 3000); await __t.real.type(text); await __t.sleep(500); await __t.real.key('Enter'); await __t.sleep(900); };
  const tabs = () => vis('[role=tablist][aria-label="Open requests"] [role=tab]').length;
  const editor = () => window.__monaco?.editor.getEditors().find((e) => e.getDomNode()?.getClientRects().length);
`;
const step = stepOf(H);

const steps = [
  step(
    'stop-an-mcp-call',
    `await __t.requests();
     const f = document.querySelector('aside input[aria-label^="Filter"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(f, 'Slow server'); f.dispatchEvent(new Event('input', { bubbles: true })); await __t.sleep(800);
     const r = vis('aside [data-tree-row]').find((b) => b.textContent.includes('Slow server')); if (!r) return 'NO ROW';
     r.click(); await __t.sleep(1200); button('Connect')?.click();
     const d = await __t.waitFor(() => dialog(/Run this program/), 5000); [...(d?.querySelectorAll('button') ?? [])].find((b) => /Run once/.test(b.textContent))?.click();
     const run = await __t.waitFor(() => button('Execute'), 15000); if (!run) return 'NO EXECUTE';
     run.click(); const stop = await __t.waitFor(() => vis('[data-mcp-stop]')[0], 4000); if (!stop) return 'NO STOP';
     stop.click(); const back = await __t.waitFor(() => button('Execute'), 5000);
     return 'back to Execute: ' + !!back + ' | says: ' + /was stopped/.test(document.querySelector('main').textContent);`,
  ),
  step(
    'a-never-saved-graphql-tab-asks',
    `await palette('New GraphQL'); await __t.sleep(800); const before = tabs();
     const ed = await __t.waitFor(() => editor(), 8000); if (!ed) return 'NO EDITOR';
     ed.executeEdits('e2e', [{ range: new window.__monaco.Range(1, 1, 1, 1), text: '# typed\\n' }]); await __t.sleep(600);
     await palette('Close tab'); const asked = await answer('Cancel');
     return (asked === 'NO DIALOG' ? asked : 'asked') + ' | kept: ' + (tabs() === before && editor()?.getValue().startsWith('# typed'));`,
  ),
  step(
    'reload-asks',
    // (a request tab's draft comes back after a reload, so only what the window alone holds is asked about: a test file)
    `await __t.view('Tests'); await __t.sleep(1000);
     const f = vis('aside input[placeholder^="Filter"], aside input[aria-label^="Filter"]')[0]; if (f?.value) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(f, ''); f.dispatchEvent(new Event('input', { bubbles: true })); await __t.sleep(600); }
     const row = await __t.waitFor(() => vis('[data-tree-row]').find((b) => b.textContent.trim().endsWith('httpbin.yaml')), 4000); if (!row) return 'NO ROW'; row.click();
     const ed = await __t.waitFor(() => (/httpbin/.test(vis('main [role=tab][data-tab-id^="file:"]')[0]?.textContent ?? '') ? editor() : null), 8000); if (!ed) return 'NO EDITOR';
     await __t.sleep(800); ed.executeEdits('e2e', [{ range: new window.__monaco.Range(1, 1, 1, 1), text: '# not saved\\n' }]); await __t.sleep(600);
     window.__sameWindow = true;
     await __t.real.key('r', { ctrl: true }); const asked = await answer('Cancel');
     return (/Reload the window/.test(asked) ? 'asked' : asked) + ' | same window: ' + (window.__sameWindow === true) + ' | text kept: ' + !!editor()?.getValue().startsWith('# not saved');`,
  ),
];

module.exports = withExpect(
  steps,
  {
    'stop-an-mcp-call': /^back to Execute: true \| says: true$/,
    'a-never-saved-graphql-tab-asks': /^asked \| kept: true$/,
    'reload-asks': /^asked \| same window: true \| text kept: true$/,
  },
  { prepare, allowErrors: ['stop-an-mcp-call'] },
);
