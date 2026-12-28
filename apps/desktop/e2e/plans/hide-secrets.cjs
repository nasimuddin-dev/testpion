// Hide secrets: the switch in the status bar covers secrets in answers, headers, cookies, fields and code editors; a click shows one for a while.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const PORT = 47439;
const WORD = 'blue-Horse-battery-7';
const prepare = (ws) => {
  writeFileSync(
    join(ws, 'collections', 'e2e-hide.json'),
    JSON.stringify({
      id: 'e2e-hide',
      name: 'E2E hide',
      variables: [],
      items: [
        {
          kind: 'http',
          id: 'e2e-hide-1',
          name: 'Hide me',
          request: { method: 'POST', url: `http://127.0.0.1:${PORT}/me`, headers: [{ key: 'X-API-Key', value: 'typed-key-123', enabled: true }, { key: 'X-Team', value: 'blue', enabled: true }], body: { type: 'json', content: '{\n  "user": "ann",\n  "password": "typed-pass-9"\n}' } },
        },
      ],
    }),
  );
  writeFileSync(join(ws, 'environments', 'env-e2e-hide.json'), JSON.stringify({ id: 'env-e2e-hide', name: 'E2E hide', variables: [{ key: 'horse', value: '', secret: true, enabled: true }] }));
};

const step = stepOf(`
  const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const tab = async (name, label = 'Response') => { vis('[role="tablist"][aria-label="' + label + '"] [role="tab"]').find((b) => b.textContent.trim().startsWith(name))?.click(); await __t.sleep(500); };
  const live = (r) => { const x = document.createRange(); x.setStart(r.startContainer, r.startOffset); x.setEnd(r.endContainer, r.endOffset); return x; };
  const covered = () => [...new Set([...(CSS.highlights.get('tp-secret') ?? [])].map(live).filter((r) => r.getClientRects().length).map((r) => r.toString()))].sort().join(', ') || 'nothing';
  const sw = () => vis('[data-status="hide-secrets"]')[0];
  const editor = () => vis('.monaco-editor .secret-covered').map((e) => e.textContent).join('') || 'nothing';
`);

const steps = [
  [
    'start-the-api',
    `main:
      const http = require('http');
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=cookie-value-55; Path=/', 'x-note': 'said ${WORD} once' });
        res.end(JSON.stringify({ name: 'Ann', said: 'the word is ${WORD}', access_token: 'opaque-token-1', totalTokens: '1234' }));
      });
      await new Promise((r, j) => { server.once('error', j); server.listen(${PORT}, '127.0.0.1', r); });
      global.__hideServer = server;
      return 'listening';`,
    false,
  ],
  step('off-at-first', `await __t.requests(); await __t.find('Hide me'); await __t.sleep(500); await __t.sendAndWait(15000); await tab('Body'); return sw().textContent.trim() + ' | ' + covered();`),
  step('switch-on', `sw().click(); await __t.sleep(800); return sw().textContent.trim() + ' | ' + covered();`),
  step('a-value-saved-now', `await window.aps.rpc('env.save', { env: { id: 'env-e2e-hide', name: 'E2E hide', variables: [{ key: 'horse', value: '', secret: true, enabled: true }] }, secrets: { horse: '${WORD}' } }); await __t.sleep(500); return covered();`),
  step('nothing-in-the-page-changed', `return vis('.syn-string').map((e) => e.textContent).join(' ');`),
  step('all-selected', `document.activeElement?.blur(); getSelection().selectAllChildren(document.body); await __t.sleep(300); return String(getSelection().toString().includes('Hide me'));`),
  step('headers', `getSelection().removeAllRanges(); await tab('Headers'); return covered();`),
  step('cookies', `await tab('Cookies'); return covered();`),
  step('request-headers', `await tab('Headers', 'Request'); const f = vis('input').find((i) => i.value === 'typed-key-123'); const t = vis('input').find((i) => i.value === 'blue'); return covered() + ' | dots: ' + f.hasAttribute('data-secret-covered') + ' ' + getComputedStyle(f).webkitTextSecurity + ' | team: ' + t.hasAttribute('data-secret-covered');`),
  step('typing-shows-it', `const f = vis('input').find((i) => i.value === 'typed-key-123'); f.focus(); await __t.sleep(200); const a = covered(); f.blur(); await __t.sleep(300); return 'typing: ' + a + ' | after: ' + covered();`),
  step('code-editor', `await tab('Body', 'Request'); await __t.waitFor?.(() => vis('.monaco-editor .secret-covered').length, 8000); await __t.sleep(400); return editor();`),
  step('tooltip', `const el = document.createElement('div'); el.title = 'horse = ${WORD} (environment)'; el.textContent = 'x'; document.body.append(el); el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); const a = el.title; document.body.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); const b = el.title; el.remove(); return a + ' | ' + (b.includes('${WORD}') ? 'put back' : b);`),
  step('a-click-shows-one', `await tab('Body'); const r = [...CSS.highlights.get('tp-secret')].map(live).find((x) => x.toString() === '${WORD}' && x.getClientRects().length); const b = r.getClientRects()[0]; const el = document.elementFromPoint(b.left + 5, b.top + 5); el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: b.left + 5, clientY: b.top + 5 })); await __t.sleep(300); return covered();`),
  step('hex', `vis('button, [role="radio"]').find((b) => b.textContent.trim() === 'Hex').click(); await __t.sleep(600); const p = vis('[data-view="hex"] pre')[0]; const f = getComputedStyle(p).filter; vis('button, [role="radio"]').find((b) => b.textContent.trim() === 'Pretty').click(); await __t.sleep(400); return f;`),
  step('covered-again', `await __t.sleep(10500); return covered();`),
  step('switch-off', `sw().click(); await __t.sleep(600); return sw().textContent.trim() + ' | ' + covered() + ' | ' + editor() + ' | ' + document.querySelectorAll('[data-secret-covered]').length;`),
  ['stop-the-api', `main: await new Promise((r) => { global.__hideServer.close(r); global.__hideServer.closeAllConnections(); }); return 'stopped';`, false],
];

module.exports = withExpect(
  steps,
  {
    'start-the-api': /^listening$/,
    'off-at-first': /^Hide secrets \| nothing$/,
    'switch-on': (r) => (/^Secrets hidden \| /.test(r) && r.includes('opaque-token-1') && !r.includes('1234') ? true : 'the token is not covered, or a count is'),
    'a-value-saved-now': (r) => (r.includes('blue-Horse-battery-7') && !r.includes('the word is') ? true : 'the new value is not covered by itself'),
    'nothing-in-the-page-changed': /"the word is blue-Horse-battery-7".*"opaque-token-1"/,
    'all-selected': /^true$/,
    headers: (r) => (r.includes('blue-Horse-battery-7') && r.includes('sid=cookie-value-55') && !r.includes('application/json') ? true : 'Set-Cookie or the value in X-Note is not covered'),
    cookies: /cookie-value-55/,
    'request-headers': /typed-key-123.* \| dots: true disc \| team: false$/,
    'typing-shows-it': (r) => (!r.split('|')[0].includes('typed-key-123') && r.split('|')[1].includes('typed-key-123') ? true : 'the field with the focus is not readable, or stays so'),
    'code-editor': /^typed-pass-9$/,
    tooltip: /^horse = •••••• \(environment\) \| put back$/,
    'a-click-shows-one': (r) => (!r.includes('blue-Horse') && r.includes('opaque-token-1') ? true : 'not exactly the clicked one is shown'),
    hex: /^blur/,
    'covered-again': /blue-Horse-battery-7/,
    'switch-off': /^Hide secrets \| nothing \| nothing \| 0$/,
    'stop-the-api': /^stopped$/,
  },
  { prepare },
);
