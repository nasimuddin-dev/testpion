// OAuth 2.0 beyond the classic grants: the Authorization tab has the issuer, the device code grant and a private key instead
// of a client secret; a device code grant shows its code in a box, and the token arrives by itself once it is approved.
// The provider is a small server in the main process; the browser is not opened (shell.openExternal is replaced for the plan).
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, step, setSelect } = require('../lib.cjs');

const PORT = 47411;
const BASE = `http://127.0.0.1:${PORT}`;

const steps = [
  [
    'start-a-provider',
    `main:
      const http = require('http');
      const { shell } = require('electron');
      global.__oauthOpened = [];
      global.__oauthOpenExternal = shell.openExternal;
      shell.openExternal = (u) => { global.__oauthOpened.push(u); return Promise.resolve(); };
      let asked = 0;
      const server = http.createServer((req, res) => {
        const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (req.url === '/realm/.well-known/openid-configuration') return json(200, { issuer: '${BASE}/realm', token_endpoint: '${BASE}/realm/token', device_authorization_endpoint: '${BASE}/realm/device' });
        if (req.url === '/realm/device') return json(200, { device_code: 'e2e-device-code-0123456789', user_code: 'E2EC-ODE7', verification_uri: 'https://login.example.test/device', verification_uri_complete: 'https://login.example.test/device?user_code=E2EC-ODE7', expires_in: 300, interval: 1 });
        // approved at the third ask
        if (req.url === '/realm/token') return ++asked < 3 ? json(400, { error: 'authorization_pending' }) : json(200, { access_token: 'e2e-access-token-0123456789', token_type: 'Bearer', expires_in: 600 });
        json(404, {});
      });
      await new Promise((r, j) => { server.once('error', j); server.listen(${PORT}, '127.0.0.1', r); });
      global.__oauthServer = server;
      return 'listening';`,
    false,
  ],
  step(
    'the-authorization-tab-has-the-issuer-the-device-grant-and-a-private-key',
    `await __t.esc(); await __t.requests(); await __t.sleep(500); await __t.find('Custom headers'); await __t.sleep(1200);
     [...document.querySelectorAll('main [role=tab]')].find((t) => t.textContent.trim().startsWith('Authorization'))?.click(); await __t.sleep(500);
     const selWith = (text) => [...document.querySelectorAll('main select')].find((s) => [...s.options].some((o) => o.textContent.trim().startsWith(text)));
     if (!selWith('OAuth 2.0')) return 'NO TYPE SELECT';
     ${setSelect(`selWith('OAuth 2.0')`, 'OAuth 2.0')} await __t.sleep(400);
     if (!selWith('Device code')) return 'NO DEVICE GRANT';
     const before = !!document.querySelector('[data-testid=oauth-device-url]');
     ${setSelect(`selWith('Device code')`, 'Device code')} await __t.sleep(400);
     const device = !!document.querySelector('[data-testid=oauth-device-url]'), issuer = !!document.querySelector('[data-testid=oauth-issuer]');
     const labels = () => [...document.querySelectorAll('main label, main [data-field-label]')].map((l) => l.textContent.trim());
     const secretBefore = /Client secret/.test(document.querySelector('main').innerText);
     ${setSelect(`document.querySelector('[data-testid=oauth-client-auth]')`, 'Sign with a private key')} await __t.sleep(400);
     const text = document.querySelector('main').innerText;
     return 'issuer: ' + issuer + ' | device URL only for the device grant: ' + (!before && device) + ' | private key: ' + !!document.querySelector('[data-testid=oauth-private-key]') + ' | key id: ' + /Key ID \\(kid\\)/.test(text) + ' | secret hidden: ' + (secretBefore && !/Client secret/.test(text));`,
  ),
  step(
  'kerberos-has-nothing-to-fill-in-and-says-why-there-is-no-ticket',
    `const type = [...document.querySelectorAll('main select')].find((s) => [...s.options].some((o) => o.textContent.trim() === 'Kerberos')); if (!type) return 'NO KERBEROS';
     ${setSelect(`type`, 'Kerberos')} await __t.sleep(400);
     const note = document.querySelector('[data-auth-kerberos]');
     // (an address never has a ticket: the same answer on a computer in a domain and on one that is not)
     const err = await window.aps.invoke('http.send', { request: { method: 'GET', url: '${BASE}/x', auth: { type: 'kerberos' } } }).then((r) => JSON.stringify(r.error ?? r).slice(0, 400), (e) => e.message + ' ' + (e.why ?? ''));
     return 'note: ' + /Signs in as you/.test(note?.textContent ?? '') + ' | ' + (/No Kerberos ticket for 127\\.0\\.0\\.1/.test(err) ? 'says why' : err);`,
  ),
  step(
    'a-device-code-is-shown-and-the-token-arrives-when-it-is-approved',
    `await __t.esc();
     let info, err;
     window.aps.invoke('auth.fetchToken', { auth: { type: 'oauth2', grantType: 'device_code', tokenUrl: '', issuer: '${BASE}/realm', clientId: 'e2e-device' } }).then((r) => (info = r), (e) => (err = e));
     const dialog = await __t.waitFor(() => vis('[role=dialog], [role=alertdialog]').find((d) => /Approve the sign-in in your browser/.test(d.textContent)), 8000);
     if (!dialog) return 'NO BOX ' + (err?.message ?? '');
     const text = dialog.textContent;
     const shows = /E2EC-ODE7/.test(text) && /login\\.example\\.test\\/device/.test(text) && /Your browser opened/.test(text);
     [...dialog.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Close')?.click();
     await __t.waitFor(() => info || err, 15000);
     if (!info) return 'NO TOKEN ' + (err?.message ?? '');
     return 'box shows the code and the address: ' + shows + ' | token: ' + info.tokenMasked + ' | from: ' + info.tokenUrl.replace('${BASE}', '') + ' | grant: ' + info.grantType;`,
  ),
  [
    'the-browser-was-asked-for-the-address-with-the-code',
    `main:
      const { shell } = require('electron');
      shell.openExternal = global.__oauthOpenExternal;
      await new Promise((r) => global.__oauthServer.close(() => r()));
      return global.__oauthOpened.join(' ');`,
    false,
  ],
];

module.exports = withExpect(steps, {
  'kerberos-has-nothing-to-fill-in-and-says-why-there-is-no-ticket': /^note: true \| says why$/,
  'start-a-provider': /^listening$/,
  'the-authorization-tab-has-the-issuer-the-device-grant-and-a-private-key': /^issuer: true \| device URL only for the device grant: true \| private key: true \| key id: true \| secret hidden: true$/,
  'a-device-code-is-shown-and-the-token-arrives-when-it-is-approved': /^box shows the code and the address: true \| token: Bearer e2e-…6789 \| from: \/realm\/token \| grant: device_code$/,
  'the-browser-was-asked-for-the-address-with-the-code': /^https:\/\/login\.example\.test\/device\?user_code=E2EC-ODE7$/,
});
