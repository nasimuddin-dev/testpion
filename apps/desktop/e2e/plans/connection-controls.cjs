// Connection controls: Settings ▸ Proxy ▸ Host addresses sends a name to another address (like curl --resolve) with the URL
// and Host header kept, an entry that cannot be read is refused, and a request's Settings has the Unix socket row.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, step } = require('../lib.cjs');

const PORT = 47421;
const NAME = 'e2e-mapped.invalid';

const H = `
  const send = async () => { try { const r = await window.aps.invoke('http.send', { request: { method: 'GET', url: 'http://${NAME}:${PORT}/orders' } }); const res = r.response ?? r; return res.status + ' ' + (res.bodyPreview ?? ''); } catch (e) { return 'ERR ' + String(e.message ?? e).slice(0, 60); } };
`;
const s = (name, body) => step(name, body, true, { extra: H });

const steps = [
  [
    'start-a-server',
    `main:
      const http = require('http');
      const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('host ' + req.headers.host + ' path ' + req.url); });
      await new Promise((r, j) => { server.once('error', j); server.listen(${PORT}, '127.0.0.1', r); });
      global.__connServer = server;
      return 'listening';`,
    false,
  ],
  s(
    'a-name-nobody-knows-is-sent-to-the-address-in-settings',
    `await __t.esc();
     const before = await send();
     await __t.view('Settings'); await __t.sleep(800);
     [...document.querySelectorAll('main [role=tab]')].find((t) => t.textContent.trim().startsWith('Proxy'))?.click(); await __t.sleep(500);
     const field = document.querySelector('[data-testid=host-addresses]'); if (!field) return 'NO FIELD';
     const st = await window.aps.invoke('settings.get');
     await window.aps.invoke('settings.save', { ...st, proxy: { ...(st.proxy ?? { mode: 'env' }), hosts: '${NAME}=127.0.0.1' } });
     const after = await send();
     return 'unknown before: ' + !/^200/.test(before) + ' | after: ' + after;`,
  ),
  s(
    'an-entry-that-cannot-be-read-is-refused',
    `const st = await window.aps.invoke('settings.get');
     let said = 'saved';
     try { await window.aps.invoke('settings.save', { ...st, proxy: { ...st.proxy, hosts: 'not an entry at all' } }); } catch (e) { said = String(e.message ?? e); }
     const kept = (await window.aps.invoke('settings.get')).proxy?.hosts;
     return 'refused: ' + /is not a host address/.test(said) + ' | kept: ' + kept;`,
  ),
  s(
    'a-request-has-the-unix-socket-setting',
    `await __t.esc(); await __t.requests(); await __t.sleep(500); await __t.find('Custom headers'); await __t.sleep(1200);
     [...document.querySelectorAll('main [role=tab]')].find((t) => t.textContent.trim().startsWith('Settings'))?.click(); await __t.sleep(500);
     const input = document.querySelector('[data-testid=socket-path]');
     return 'row: ' + !!input + ' | says what it does: ' + /Connect to a unix socket/.test(document.querySelector('main').innerText);`,
  ),
  [
    'clean-up',
    `main:
      await new Promise((r) => global.__connServer.close(() => r()));
      return 'closed';`,
    false,
  ],
  s(
    'the-setting-is-taken-away',
    `const st = await window.aps.invoke('settings.get');
     await window.aps.invoke('settings.save', { ...st, proxy: { ...st.proxy, hosts: undefined } });
     return 'hosts: ' + ((await window.aps.invoke('settings.get')).proxy?.hosts ?? 'none');`,
  ),
];

module.exports = withExpect(steps, {
  'start-a-server': /^listening$/,
  'a-name-nobody-knows-is-sent-to-the-address-in-settings': new RegExp(`^unknown before: true \\| after: 200 host ${NAME.replace(/\./g, '\\.')}:${PORT} path /orders$`),
  'an-entry-that-cannot-be-read-is-refused': new RegExp(`^refused: true \\| kept: ${NAME.replace(/\./g, '\\.')}=127\\.0\\.0\\.1$`),
  'a-request-has-the-unix-socket-setting': /^row: true \| says what it does: true$/,
  'clean-up': /^closed$/,
  'the-setting-is-taken-away': /^hosts: none$/,
});
