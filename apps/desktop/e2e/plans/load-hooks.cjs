// The Load view's set-up and tear-down (planning/jmeter-gap-backlog.md, JM-202): a flow runs once before the load
// (what it extracts reaches the request), one runs once after it, and a set-up that fails stops the test with the step.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const type = (el, value) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
  const choose = (label, value) => { const sel = vis('main select[aria-label="' + label + '"]')[0]; if (!sel) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, value); sel.dispatchEvent(new Event('change', { bubbles: true })); return true; };
  const field = (label) => { const l = vis('main label, main span, main div').find((x) => x.children.length === 0 && x.textContent.trim() === label); let p = l; for (let i = 0; p && i < 4; i++, p = p.parentElement) { const inp = p.querySelector('input'); if (inp) return inp; } };
  const finished = () => __t.waitFor(() => { const out = vis('main [data-output="load.results"]')[0]; return out && /finished/.test(out.innerText.slice(0, 80)) ? out : undefined; }, 30000);
  const metric = (out, label) => { const l = [...out.querySelectorAll('*')].find((x) => x.children.length === 0 && x.textContent.trim() === label); return l?.parentElement?.innerText.replace(/\\s+/g, ' ').trim() ?? 'NO ' + label; };
  const start = async () => { const b = vis('main button').find((x) => /^Start load test$/.test(x.textContent.trim())); if (!b) return false; b.click(); return true; };
`;
const step = stepOf(H);

const steps = [
  step(
    'flows-are-offered-before-and-after-the-test',
    `await window.aps.invoke('col.save', {
       schemaVersion: '1.0', id: 'e2e-loadhooks', name: 'E2E load hooks', version: 0, variables: [], updatedAt: '',
       items: [{ kind: 'http', id: 'lh1', name: 'Ping', request: { method: 'GET', url: 'http://api.test/ping' }, examples: [{ id: 'ex1', name: 'OK', status: 200, headers: [], body: '{"token":"tok-7"}' }] }],
     });
     const info = await window.aps.invoke('mock.start', { collectionId: 'e2e-loadhooks' });
     await window.aps.invoke('tests.write', { path: 'e2e-hooks/setup.yaml', content: 'tests:\\n  - name: Log in\\n    url: "' + info.url + '/ping"\\n    extract: { e2eTok: $.token }\\n' });
     await window.aps.invoke('tests.write', { path: 'e2e-hooks/teardown.yaml', content: 'tests:\\n  - name: Log out\\n    url: "' + info.url + '/ping?bye={{e2eTok}}"\\n' });
     await window.aps.invoke('tests.write', { path: 'e2e-hooks/broken.yaml', content: 'tests:\\n  - name: Seed\\n    url: "' + info.url + '/ping"\\n    assertions: [{ type: status, expected: 418 }]\\n' });
     await __t.view('Load'); await __t.sleep(600);
     vis('main button').find((x) => x.textContent.trim() === 'New load test')?.click(); await __t.sleep(600);
     const url = await __t.waitFor(() => vis('main [aria-label="Target URL"]')[0], 4000);
     if (!url) return 'NO URL FIELD';
     type(url.matches('input') ? url : url.querySelector('input'), info.url + '/ping?t={{e2eTok}}'); await __t.sleep(200);
     const offered = await __t.waitFor(() => [...(vis('main select[aria-label="Before the test"]')[0]?.options ?? [])].some((o) => o.value === 'e2e-hooks/setup.yaml'), 5000);
     if (!offered) return 'FLOWS NOT OFFERED: ' + [...(vis('main select[aria-label="Before the test"]')[0]?.options ?? [])].map((o) => o.value).join(',');
     return 'before: ' + vis('main select[aria-label="Before the test"]')[0].value + '| after: ' + vis('main select[aria-label="After the test"]')[0].value + '|';`,
  ),
  step(
    'the-set-up-runs-first-and-the-tear-down-last',
    `choose('Before the test', 'e2e-hooks/setup.yaml'); choose('After the test', 'e2e-hooks/teardown.yaml'); await __t.sleep(200);
     type(field('Virtual users'), '2'); type(field('Duration (s)'), '30'); type(field('Ramp-up (s)'), '0'); type(field('Ramp-down (s)'), '0'); type(field('Iterations per user'), '2'); await __t.sleep(300);
     if (!(await start())) return 'NO START';
     const out = await finished();
     if (!out) return 'NOT FINISHED: ' + (vis('main [role=alert]')[0]?.innerText ?? '');
     const down = await __t.waitFor(() => vis('main [data-testid=load-teardown]')[0]?.textContent, 8000);
     const up = vis('main [data-testid=load-setup]')[0]?.textContent ?? 'NO SET-UP LINE';
     return metric(out, 'Requests') + ' | ' + up.replace(/, [^)]*\\)/, ')') + '| ' + (down ?? 'NO TEAR-DOWN LINE').replace(/, [^)]*\\)/, ')') + '| unresolved: ' + /Unresolved variables/.test(out.innerText);`,
  ),
  step(
    'a-set-up-that-fails-stops-the-test',
    `choose('Before the test', 'e2e-hooks/broken.yaml'); await __t.sleep(200);
     if (!(await start())) return 'NO START';
     const said = await __t.waitFor(() => { const t = document.querySelector('main')?.innerText ?? ''; const m = /The set-up flow [^\\n]*/.exec(t); return m ? m[0] : undefined; }, 10000);
     return (said ?? 'NO ERROR').replace(/:.*$/, '') + ' | results shown: ' + !!vis('main [data-output="load.results"]').length;`,
  ),
  step(
    'clean-up',
    `await window.aps.invoke('mock.stop', { collectionId: 'e2e-loadhooks' }).catch(() => undefined);
     await window.aps.invoke('col.delete', { id: 'e2e-loadhooks' }).catch(() => undefined);
     for (const f of ['setup', 'teardown', 'broken']) await window.aps.invoke('tests.delete', { path: 'e2e-hooks/' + f + '.yaml' }).catch(() => undefined);
     return 'done';`,
  ),
];

module.exports = withExpect(steps, {
  'flows-are-offered-before-and-after-the-test': /^before: \| after: \|$/,
  'the-set-up-runs-first-and-the-tear-down-last': /^Requests 4 \| Set-up e2e-hooks\/setup\.yaml: passed \(1 step\)\. \| Tear-down e2e-hooks\/teardown\.yaml: passed \(1 step\)\. \| unresolved: false$/,
  'a-set-up-that-fails-stops-the-test': /^The set-up flow e2e-hooks\/broken\.yaml did not pass at "Seed" \| results shown: false$/,
  'clean-up': /^done$/,
});
