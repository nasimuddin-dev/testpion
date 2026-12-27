// A token's signature is checked in the response's JWT tab with a key set, the issuer or a wrong key; the server's own times are in Timeline.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const PORT = 47437;
const prepare = (ws) =>
  writeFileSync(
    join(ws, 'collections', 'e2e-jwt.json'),
    JSON.stringify({ id: 'e2e-jwt', name: 'E2E tokens', variables: [], items: [{ kind: 'http', id: 'e2e-jwt-token', name: 'Signed token', request: { method: 'GET', url: `http://127.0.0.1:${PORT}/token`, headers: [] } }] }, null, 2),
  );

const step = stepOf(`
  const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const tab = async (name) => { vis('[role="tab"]').find((b) => b.textContent.trim().startsWith(name))?.click(); await __t.sleep(400); };
  const field = () => vis('[data-jwt-verify] input')[0];
  const button = (name) => vis('[data-jwt-verify] button').find((b) => b.textContent.trim() === name);
  const setKey = async (v) => { const i = field(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, v); i.dispatchEvent(new Event('input', { bubbles: true })); await __t.sleep(200); };
  const verdict = async () => { button('Verify signature').click(); const b = await __t.waitFor(() => vis('[data-jwt-signature]')[0], 8000); return b ? b.dataset.jwtSignature + ' | ' + b.closest('section').querySelector('p').textContent : 'NO VERDICT'; };
`);

const steps = [
  [
    'start-a-provider',
    `main:
      const http = require('http');
      const { generateKeyPairSync, sign } = require('crypto');
      const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const base = 'http://127.0.0.1:${PORT}';
      const head = b64({ alg: 'RS256', typ: 'JWT', kid: 'k1' }) + '.' + b64({ sub: 'vet-1', iss: base, exp: 4102444800 });
      const token = head + '.' + sign('sha256', Buffer.from(head), privateKey).toString('base64url');
      const docs = { '/token': { access_token: token }, '/keys': { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }] }, '/.well-known/openid-configuration': { issuer: base, jwks_uri: base + '/keys' } };
      const server = http.createServer((req, res) => { const d = docs[req.url]; res.writeHead(d ? 200 : 404, { 'content-type': 'application/json', 'server-timing': 'db;dur=12.5;desc="Find the user", cache;desc=MISS' }); res.end(JSON.stringify(d ?? {})); });
      await new Promise((r, j) => { server.once('error', j); server.listen(${PORT}, '127.0.0.1', r); });
      global.__jwtServer = server;
      return 'listening';`,
    false,
  ],
  step('the-token', `await __t.requests(); await __t.find('Signed token'); await __t.sleep(500); await __t.sendAndWait(15000); await tab('JWT'); return 'verify off: ' + button('Verify signature')?.disabled + ' | verdicts: ' + vis('[data-jwt-signature]').length;`),
  step('its-issuer', `button('Use its issuer').click(); await __t.sleep(300); return field().value + ' | ' + (await verdict());`),
  step('another-key-clears-it', `await setKey('http://127.0.0.1:${PORT}/keys'); const gone = vis('[data-jwt-signature]').length; return 'left: ' + gone + ' | ' + (await verdict());`),
  step('a-secret-is-the-wrong-kind', `await setKey('not-the-key'); return await verdict();`),
  step('server-times', `await tab('Timeline'); const s = vis('[data-server-timing]')[0]; return s ? s.dataset.serverTiming + ' | ' + s.innerText.replace(/\\s+/g, ' ') : 'NO SERVER TIMING';`),
  ['stop-the-provider', `main: await new Promise((r) => { global.__jwtServer.close(r); global.__jwtServer.closeAllConnections(); }); return 'stopped';`, false],
];

module.exports = withExpect(
  steps,
  {
    'the-token': /^verify off: true \| verdicts: 0$/,
    'its-issuer': /^http:\/\/127\.0\.0\.1:47437 \| valid \| signature verified \(RS256, key k1\)$/,
    'another-key-clears-it': /^left: 0 \| valid \| signature verified \(RS256, key k1\)$/,
    'a-secret-is-the-wrong-kind': /^invalid \| the token is signed with RS256: a public key is needed/,
    'server-times': /^2 \| Inside the server db .*Find the user cache MISS$/,
    'stop-the-provider': /^stopped$/,
    'start-a-provider': /^listening$/,
  },
  { prepare },
);
