// A monitor's alert by mail: the editor takes the address and the server, refuses a password typed into it, sends a test mail
// through the server and keeps the settings. A small mail server runs in the app's own process.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, step } = require('../lib.cjs');

const PORT = 4127;
const setVal = `const setVal = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  const field = (label) => document.querySelector('input[aria-label="' + label + '"]');
  const press = async (text) => { const b = [...document.querySelectorAll('button')].find((x) => x.offsetParent && x.textContent.trim() === text); if (!b) return false; b.scrollIntoView({ block: 'center' }); await __t.sleep(200); await __t.real.click(b); return true; };`;

const steps = [
  [
    'start-a-mail-server',
    `main:
      const net = process.getBuiltinModule('node:net');
      globalThis.__mail = [];
      const server = net.createServer((s) => {
        let buf = ''; let data = false;
        s.on('error', () => undefined);
        s.write('220 fake ESMTP\\r\\n');
        s.on('data', (d) => {
          buf += d;
          for (let i = buf.indexOf('\\r\\n'); i >= 0; i = buf.indexOf('\\r\\n')) {
            const line = buf.slice(0, i); buf = buf.slice(i + 2);
            globalThis.__mail.push(line);
            if (data) { if (line === '.') { data = false; s.write('250 queued\\r\\n'); } continue; }
            if (line.startsWith('EHLO')) s.write('250-fake\\r\\n250 AUTH PLAIN\\r\\n');
            else if (line === 'DATA') { data = true; s.write('354 go on\\r\\n'); }
            else if (line === 'QUIT') s.end('221 bye\\r\\n');
            else s.write('250 ok\\r\\n');
          }
        });
      });
      await new Promise((r, j) => { server.once('error', j); server.listen(${PORT}, '127.0.0.1', r); });
      globalThis.__mailServer = server;
      return 'listening';`,
    false,
  ],
  step(
    'the-editor-takes-an-address-and-a-server-and-refuses-a-typed-password',
    `${setVal}
     const cols = await window.aps.invoke('col.list');
     const saved = await window.aps.invoke('monitor.save', { monitor: { name: 'Mail me', collectionId: cols[0].id, everyMinutes: 60, enabled: true } });
     window.__mailMonitorId = saved.id;
     await __t.view('Monitors'); await __t.sleep(900);
     const row = await __t.waitFor(() => [...document.querySelectorAll('aside *, main *')].find((e) => e.children.length === 0 && e.offsetParent && e.textContent.trim() === 'Mail me'), 8000); if (!row) return 'NO ROW';
     await __t.real.click(row); await __t.sleep(800);
     if (!(await press('Edit'))) return 'NO EDIT';
     const to = await __t.waitFor(() => field('Mail alert to'), 5000); if (!to) return 'NO FIELD';
     const test = () => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Send test mail');
     const before = test()?.disabled || test()?.getAttribute('aria-disabled') === 'true';
     setVal(to, 'team@example.com'); await __t.sleep(150);
     setVal(field('Mail server'), 'smtp://robot:typed@127.0.0.1:${PORT}'); await __t.sleep(300);
     document.querySelector('[data-monitor-mail]').scrollIntoView({ block: 'center' });
     if (!(await press('Send test mail'))) return 'NO TEST BUTTON';
     const said = await __t.waitFor(() => [...document.querySelectorAll('body *')].find((e) => e.children.length === 0 && /Write the password of the mail server as a/.test(e.textContent)), 6000);
     return 'off without an address: ' + !!before + ' | typed password refused: ' + !!said;`,
  ),
  step(
    'a-test-mail-is-sent-and-the-settings-are-kept',
    `${setVal}
     setVal(field('Mail server'), 'smtp://127.0.0.1:${PORT}'); await __t.sleep(300);
     if (!(await press('Send test mail'))) return 'NO TEST BUTTON';
     const said = await __t.waitFor(() => [...document.querySelectorAll('body *')].find((e) => e.children.length === 0 && e.textContent.trim() === 'Test mail sent'), 8000);
     if (!(await press('Save'))) return 'NO SAVE';
     await __t.waitFor(() => !field('Mail alert to'), 6000);
     const m = (await window.aps.invoke('monitor.list')).find((x) => x.id === window.__mailMonitorId);
     return 'said: ' + !!said + ' | kept: ' + JSON.stringify(m.alertMail) + ' | waits: ' + !!m.needsApproval;`,
  ),
  ['the-mail-arrived', `main:
 const l = globalThis.__mail; globalThis.__mailServer.close(); return l.filter((x) => /^(RCPT|Subject)/.test(x)).join(' | ');`, false],
  step('clean-up', `await window.aps.invoke('monitor.delete', { id: window.__mailMonitorId }); return 'deleted';`, false),
];

module.exports = withExpect(
  steps,
  {
    'start-a-mail-server': /^listening$/,
    'the-editor-takes-an-address-and-a-server-and-refuses-a-typed-password': /^off without an address: true \| typed password refused: true$/,
    'a-test-mail-is-sent-and-the-settings-are-kept': /^said: true \| kept: \{"server":"smtp:\/\/127\.0\.0\.1:4127","to":"team@example\.com"\} \| waits: false$/,
    'the-mail-arrived': /^RCPT TO:<team@example\.com> \| Subject: Monitor "Mail me \(test alert\)" failed: 1 of 1 requests$/,
    'clean-up': /^deleted$/,
  },
  { allowErrors: ['the-editor-takes-an-address-and-a-server-and-refuses-a-typed-password'] },
);
