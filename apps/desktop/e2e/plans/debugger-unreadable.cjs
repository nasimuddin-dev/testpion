// HTTP Debugger: HTTPS ▸ Programs that could not be read: the program that refused the certificate, why, and "Keep encrypted".
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const step = stepOf(`
  const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const https = () => vis('main button[aria-label^="HTTPS ("]')[0];
  const item = async () => { https().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })); https().click(); await __t.sleep(500); return vis('[role=menuitem]').find((m) => m.textContent.trim().startsWith('Programs that could not be read')); };
  const dialog = () => vis('[data-unreadable]')[0];
`);

const steps = [
  step('capture', `await __t.view('Debugger'); await __t.sleep(600); await window.aps.invoke('debug.start', { port: 0 }); const st = await window.aps.invoke('debug.decrypt', { on: true }); globalThis.__proxyPort = st.port; document.title = 'port ' + st.port; return 'running: ' + st.running + ' decrypt: ' + st.decrypt;`),
  [
    'a-program-refuses',
    `main:
      const http = require('http'), tls = require('tls');
      const { BrowserWindow } = require('electron');
      const port = Number(BrowserWindow.getAllWindows()[0].getTitle().split(' ')[1]) || await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript('window.__proxyPort');
      const once = (host) => new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: host + ':443' });
        req.on('connect', (_res, socket) => { const t = tls.connect({ socket, servername: host, ca: [] }); t.on('error', () => resolve('refused')); t.on('secureConnect', () => { t.destroy(); resolve('accepted'); }); });
        req.on('error', (e) => resolve(e.message));
        req.end();
      });
      const a = [await once('example.com'), await once('example.com'), await once('example.org')];
      await new Promise((r) => setTimeout(r, 2500));
      return a.join(' ');`,
    false,
  ],
  step('the-button-counts', `await __t.waitFor(() => /1/.test(https().textContent), 6000); return https().textContent.trim();`),
  step('the-list', `(await item()).click(); await __t.waitFor(() => vis('[data-unreadable-program]').length, 5000); await __t.sleep(300); return dialog().innerText.replace(/\\s+/g, ' ');`),
  step('keep-encrypted', `for (let i = 0; i < 3; i++) { vis('[data-unreadable-program] button').find((b) => b.textContent.trim() === 'Keep encrypted')?.click(); await __t.sleep(900); } const st = await window.aps.invoke('debug.status'); return dialog().innerText.replace(/\\s+/g, ' ') + ' | kept: ' + [...st.noDecrypt].sort().join(',') + ' | button: ' + https().textContent.trim();`),
  step('put-back', `await window.aps.invoke('debug.decrypt', { on: false, noDecrypt: [] }); await window.aps.invoke('debug.stop'); __t.esc?.(); return 'stopped';`, false),
];

module.exports = withExpect(steps, {
  capture: /^running: true decrypt: true$/,
  'a-program-refuses': /^refused refused refused$/,
  'the-button-counts': /^HTTPS ?[12]$/,
  'the-list': /root not trusted \d connections? refused Keep encrypted (?=.*example\.com)(?=.*example\.org).*root certificate file/i,
  'keep-encrypted': /^Every program could be read .* \| kept: example\.com,?example\.org \| button: HTTPS$/,
  'put-back': /^stopped$/,
});
