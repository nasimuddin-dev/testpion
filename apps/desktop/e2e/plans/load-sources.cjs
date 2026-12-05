// The Load view's "Send from" (planning/jmeter-gap-backlog.md, JM-507): the users send from addresses of this computer in
// turn, and an address the computer does not have stops the test before anything is sent, with the reason in place.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const type = (el, value) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
  const field = (label) => { const l = vis('main label, main span, main div').find((x) => x.children.length === 0 && x.textContent.trim() === label); let p = l; for (let i = 0; p && i < 4; i++, p = p.parentElement) { const inp = p.querySelector('input'); if (inp) return inp; } };
  const finished = () => __t.waitFor(() => { const out = vis('main [data-output="load.results"]')[0]; return out && /finished/.test(out.innerText.slice(0, 80)) ? out : undefined; }, 30000);
  const metric = (out, label) => { const l = [...out.querySelectorAll('*')].find((x) => x.children.length === 0 && x.textContent.trim() === label); return l?.parentElement?.innerText.replace(/\\s+/g, ' ').trim() ?? 'NO ' + label; };
  const start = async () => { const b = vis('main button').find((x) => /^Start load test$/.test(x.textContent.trim())); if (!b) return false; b.click(); return true; };
`;
const step = stepOf(H);

const steps = [
  step(
    'the-users-send-from-two-addresses-of-this-computer',
    `await window.aps.invoke('col.save', {
       schemaVersion: '1.0', id: 'e2e-loadsources', name: 'E2E load sources', version: 0, variables: [], updatedAt: '',
       items: [{ kind: 'http', id: 'so1', name: 'Ping', request: { method: 'GET', url: 'http://api.test/ping' }, examples: [{ id: 'ex1', name: 'OK', status: 200, headers: [], body: '{"ok":true}' }] }]
     });
     const info = await window.aps.invoke('mock.start', { collectionId: 'e2e-loadsources' });
     await __t.view('Load'); await __t.sleep(600);
     vis('main button').find((x) => x.textContent.trim() === 'New load test')?.click(); await __t.sleep(600);
     const url = await __t.waitFor(() => vis('main [aria-label="Target URL"]')[0], 4000);
     if (!url) return 'NO URL FIELD';
     type(url.matches('input') ? url : url.querySelector('input'), info.url + '/ping'); await __t.sleep(200);
     type(field('Virtual users'), '2'); type(field('Duration (s)'), '30'); type(field('Ramp-up (s)'), '0'); type(field('Ramp-down (s)'), '0'); type(field('Iterations per user'), '3'); await __t.sleep(300);
     const from = vis('main [data-testid=load-source-addresses]')[0];
     if (!from) return 'NO SEND FROM FIELD';
     // every 127.x.x.x is this computer
     type(from, '127.0.0.1, 127.0.0.2'); await __t.sleep(300);
     if (!(await start())) return 'NO START';
     const out = await finished();
     if (!out) return 'NOT FINISHED: ' + (vis('main [role=alert]')[0]?.innerText ?? '');
     return metric(out, 'Requests') + ' | ' + metric(out, 'Error rate').replace(/\\(.*/, '').trim();`,
  ),
  step(
    'an-address-that-is-not-this-computers-is-refused-in-place',
    `const from = vis('main [data-testid=load-source-addresses]')[0];
     if (!from) return 'NO SEND FROM FIELD';
     type(from, '203.0.113.77'); await __t.sleep(300);
     if (!(await start())) return 'NO START';
     const said = await __t.waitFor(() => { const a = vis('main [role=alert], [role=alert]').map((x) => x.innerText).find((t) => /not an address of this computer/.test(t)); return a; }, 8000);
     type(from, ''); await __t.sleep(200);
     return said ? 'refused: ' + /203\\.0\\.113\\.77 is not an address of this computer/.test(said) : 'NOT REFUSED: ' + (vis('main [data-output="load.results"]')[0]?.innerText.slice(0, 120) ?? '');`,
  ),
  // Load agents (the user's other machines): the field is there, and what is not a pairing code is refused before anything is sent
  step(
    'load-agents-take-a-pairing-code',
    `const agents = vis('main [data-testid=load-agents]')[0];
     if (!agents) return 'NO LOAD AGENTS FIELD';
     type(agents, 'build-box:7411=not-a-code'); await __t.sleep(300);
     if (!(await start())) return 'NO START';
     const said = await __t.waitFor(() => vis('main [role=alert], [role=alert]').map((x) => x.innerText).find((t) => /host:port=code/.test(t)), 8000);
     type(agents, ''); await __t.sleep(200);
     return said ? 'refused: ' + !/not-a-code/.test(said) : 'NOT REFUSED: ' + (vis('main [data-output="load.results"]')[0]?.innerText.slice(0, 120) ?? '');`,
  ),
  step(
    'clean-up',
    `await window.aps.invoke('mock.stop', { collectionId: 'e2e-loadsources' }).catch(() => undefined);
     await window.aps.invoke('col.delete', { id: 'e2e-loadsources' }).catch(() => undefined);
     return 'done';`,
  ),
];

module.exports = withExpect(steps, {
  'the-users-send-from-two-addresses-of-this-computer': /^Requests 6 \| Error rate 0\.00%/,
  'an-address-that-is-not-this-computers-is-refused-in-place': /^refused: true$/,
  'load-agents-take-a-pairing-code': /^refused: true$/,
  'clean-up': /^done$/,
});
