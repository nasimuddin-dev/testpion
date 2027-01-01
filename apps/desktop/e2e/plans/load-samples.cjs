// The Load view's results for a test whose requests fail (planning/jmeter-gap-backlog.md, JM-301, JM-302, JM-303):
// the APDEX score, the errors by cause, and the sample log, where a row opens what was sent and what came back.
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
    'a-failing-test-says-its-apdex-and-why-it-failed',
    `await window.aps.invoke('col.save', {
       schemaVersion: '1.0', id: 'e2e-loadsamples', name: 'E2E load samples', version: 0, variables: [], updatedAt: '',
       items: [{ kind: 'http', id: 'ls1', name: 'Pay', request: { method: 'GET', url: 'http://api.test/pay' }, examples: [{ id: 'ex1', name: 'Down', status: 503, headers: [{ key: 'content-type', value: 'application/json' }], body: '{"error":"pool exhausted","password":"hunter2"}' }] }],
     });
     const info = await window.aps.invoke('mock.start', { collectionId: 'e2e-loadsamples' });
     await __t.view('Load'); await __t.sleep(600);
     vis('main button').find((x) => x.textContent.trim() === 'New load test')?.click(); await __t.sleep(600);
     const url = await __t.waitFor(() => vis('main [aria-label="Target URL"]')[0], 4000);
     if (!url) return 'NO URL FIELD';
     type(url.matches('input') ? url : url.querySelector('input'), info.url + '/pay'); await __t.sleep(200);
     type(field('Virtual users'), '1'); type(field('Duration (s)'), '30'); type(field('Ramp-up (s)'), '0'); type(field('Ramp-down (s)'), '0'); type(field('Iterations per user'), '3'); await __t.sleep(300);
     if (!vis('main [data-testid=load-apdex]').length || !vis('main [data-testid=load-sample-every]').length) return 'NO APDEX / SAMPLE FIELDS';
     if (!(await start())) return 'NO START';
     const out = await finished();
     if (!out) return 'NOT FINISHED: ' + (vis('main [role=alert]')[0]?.innerText ?? '');
     const causes = vis('main [data-testid=load-errors] tbody tr').map((r) => r.innerText.replace(/\\s+/g, ' ').trim()).join('; ');
     return metric(out, 'Requests') + ' | ' + metric(out, 'APDEX').replace(/within .*/, 'within T') + ' | ' + causes;`,
  ),
  step(
    'the-sample-log-keeps-the-failures-and-a-row-opens-the-exchange',
    `const rows = await __t.waitFor(() => { const r = vis('main [data-testid=load-sample]'); return r.length ? r : undefined; }, 5000);
     if (!rows) return 'NO SAMPLE LOG';
     const first = rows[0].innerText.replace(/\\s+/g, ' ').trim();
     rows[rows.length - 1].click(); await __t.sleep(300);
     const log = vis('main [data-testid=load-samples]')[0];
     const text = log.innerText;
     return rows.length + ' rows | first: ' + first.replace(/^\\S+ /, '').replace(/ [\\d.]+ ?m?s$/, '') + ' | sent: ' + /Sent/.test(text) + ' | came back: ' + /pool exhausted/.test(text) + ' | secret shown: ' + /hunter2/.test(text) + ' | expanded: ' + rows[rows.length - 1].getAttribute('aria-expanded');`,
  ),
  step(
    'a-test-that-hits-a-rate-limit-says-so',
    `await window.aps.invoke('mock.stop', { collectionId: 'e2e-loadsamples' });
     const info = await window.aps.invoke('mock.start', { collectionId: 'e2e-loadsamples', faults: { rateLimit: '1/1h' } });
     const url = vis('main [aria-label="Target URL"]')[0];
     type(url.matches('input') ? url : url.querySelector('input'), info.url + '/pay'); await __t.sleep(300);
     if (!(await start())) return 'NO START';
     const note = await __t.waitFor(() => vis('main [data-testid=load-rate-limited]')[0], 30000);
     return note ? note.innerText.trim().slice(0, 62) : 'NO NOTE';`,
  ),
  // the rules are the ones the test was started with, also when another tab is open at its end
  step(
    'the-verdict-is-of-the-test-that-ran',
    `const box = vis('main input, main textarea').find((x) => /p95/.test(x.placeholder || '')); if (!box) return 'NO PASS IF FIELD';
     type(box, 'errors<1%'); type(field('Duration (s)'), '3'); type(field('Iterations per user'), ''); await __t.sleep(300);
     if (!(await start())) return 'NO START';
     if (!(await __t.waitFor(() => vis('main [data-output="load.results"]').find((x) => /running/.test(x.innerText.slice(0, 80))), 10000))) return 'NOT RUNNING';
     vis('main [aria-label="New load test"]')[0]?.click(); await __t.sleep(300);
     const other = vis('main input, main textarea').find((x) => /p95/.test(x.placeholder || ''))?.value;
     const out = await finished(); if (!out) return 'NOT FINISHED';
     const says = await __t.waitFor(() => { const c = [...out.querySelectorAll('span')].find((x) => /^(Passed|Failed)$/.test(x.textContent.trim())); return c && c.parentElement.innerText.replace(/\\s+/g, ' ').trim(); }, 4000);
     return 'the other tab: ' + JSON.stringify(other) + ' | verdict: ' + (says || 'NONE');`,
  ),
  step(
    'clean-up',
    `await window.aps.invoke('mock.stop', { collectionId: 'e2e-loadsamples' }).catch(() => undefined);
     await window.aps.invoke('col.delete', { id: 'e2e-loadsamples' }).catch(() => undefined);
     return 'done';`,
  ),
];

module.exports = withExpect(steps, {
  'a-failing-test-says-its-apdex-and-why-it-failed': /^Requests 3 \| APDEX 0\.00 unacceptable, satisfied within T \| HTTP 503 3$/,
  'the-sample-log-keeps-the-failures-and-a-row-opens-the-exchange': /^3 rows \| first: 1 GET http:\/\/\S+\/pay 503 \| sent: true \| came back: true \| secret shown: false \| expanded: true$/,
  'a-test-that-hits-a-rate-limit-says-so': /^67% of the requests were refused by a rate limit \(429\)/,
  'the-verdict-is-of-the-test-that-ran': /^the other tab: "" \| verdict: Failed ✗ errors<1% \(100%\)/,
  'clean-up': /^done$/,
});
