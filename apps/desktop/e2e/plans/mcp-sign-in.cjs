// A remote MCP server that asks for a sign-in: Connect offers it, the sign-in page opens in the browser (here: followed at
// once), the server connects; a later Connect asks nothing; Settings says Signed in, and Sign out makes Connect ask again.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { spawn } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { withExpect, stepOf } = require('../lib.cjs');

const PORT = 47391;
/** The protected server and its authorization server run beside the app, and end with the suite's process. */
function prepare(ws) {
  const p = spawn(process.execPath, [resolve(__dirname, '../../../../tests/helpers-oauth-mcp.mjs'), '--run', String(PORT)], { stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  process.once('exit', () => p.kill());
  p.unref();
  const file = join(ws, 'mcp-servers.json');
  const list = JSON.parse(readFileSync(file, 'utf8'));
  list.servers.push({ id: 'protected', name: 'Protected server', transport: 'streamable-http', url: `http://127.0.0.1:${PORT}/mcp`, collectionId: list.servers[0]?.collectionId });
  writeFileSync(file, JSON.stringify(list, null, 2));
}

const H = `
  const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const top = () => vis('[role=dialog], [role=alertdialog]').at(-1);
  const btn = (text, root) => vis('button', root ?? document).find((b) => b.textContent.trim() === text);
  const status = () => vis('main [data-mcp-sign-in]')[0]?.getAttribute('data-mcp-sign-in');
`;
const step = stepOf(H);

const steps = [
  // the person's browser, for this run: the page is fetched and its redirect followed back to the app
  ['a-browser-that-signs-in', `main:\n const { shell } = require('electron'); global.__opened = []; shell.openExternal = async (url) => { global.__opened.push(url); await fetch(url); }; return 'ready';`, false],
  step(
    'connect-asks-to-sign-in',
    `await __t.requests(); await __t.servers();
     const row = await __t.waitFor(() => document.querySelector('[data-node-id="mcp-servers:mcp:protected"] [data-tree-row]'), 5000); if (!row) return 'NO ROW';
     row.click(); row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); 
     const c = await __t.waitFor(() => btn('Connect', document.querySelector('main')), 6000); if (!c) return 'NO CONNECT';
     await __t.sleep(500); await __t.real.click(c);
     const yes = await __t.waitFor(() => /asks you to sign in/.test(top()?.textContent ?? '') && btn('Sign in', top()), 9000); if (!yes) return 'NOT ASKED: ' + document.querySelector('main').textContent.slice(0, 300);
     await __t.real.click(yes);
     const tool = await __t.waitFor(() => /whoami/.test(document.querySelector('main').textContent), 12000);
     return 'connected: ' + !!tool + ' | disconnect offered: ' + !!btn('Disconnect');`,
  ),
  step(
    'the-next-connect-asks-nothing',
    `await __t.real.click(btn('Disconnect')); const c = await __t.waitFor(() => btn('Connect', document.querySelector('main')), 4000);
     await __t.real.click(c); const ok = await __t.waitFor(() => btn('Disconnect'), 9000);
     await __t.tab('Settings'); await __t.waitFor(() => status() === 'yes', 4000);
     return 'connected: ' + !!ok + ' | asked: ' + !!top() + ' | settings say signed in: ' + status();`,
  ),
  step(
    'sign-out',
    `await __t.real.click(btn('Sign out')); await __t.waitFor(() => status() === 'no', 4000); await __t.sleep(600); const said = status();
     const c = await __t.waitFor(() => btn('Connect', document.querySelector('main')), 4000); if (!c) return 'STILL CONNECTED';
     await __t.real.click(c);
     const again = await __t.waitFor(() => btn('Sign in', top()), 9000); if (again) await __t.real.click(btn('Cancel', top()));
     return 'signed in: ' + said + ' | asks again: ' + !!again;`,
  ),
  ['the-page-opened-once', `main:\n const u = new URL(global.__opened[0] ?? 'http://none'); return global.__opened.length + ' | ' + u.searchParams.get('code_challenge_method');`, false],
];

module.exports = withExpect(
  steps,
  {
    'connect-asks-to-sign-in': /^connected: true \| disconnect offered: true$/,
    'the-next-connect-asks-nothing': /^connected: true \| asked: false \| settings say signed in: yes$/,
    'sign-out': /^signed in: no \| asks again: true$/,
    'the-page-opened-once': /^1 \| S256$/,
  },
  { prepare, allowErrors: ['connect-asks-to-sign-in', 'sign-out'] },
);
