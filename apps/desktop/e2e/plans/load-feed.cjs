// The Load view's data feed (planning/jmeter-gap-backlog.md, JM-203): a dataset is chosen as the Data of a load test,
// every iteration runs with a row of it (its fields as variables of the request), and with "each once" the test ends
// when the data does and says so.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const type = (el, value) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
  const choose = (label, value) => { const sel = vis('main select[aria-label="' + label + '"]')[0]; if (!sel) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, value); sel.dispatchEvent(new Event('change', { bubbles: true })); return true; };
  const field = (label) => { const l = vis('main label, main span, main div').find((x) => x.children.length === 0 && x.textContent.trim() === label); let p = l; for (let i = 0; p && i < 4; i++, p = p.parentElement) { const inp = p.querySelector('input'); if (inp) return inp; } };
  const finished = () => __t.waitFor(() => { const out = vis('main [data-output="load.results"]')[0]; return out && /finished/.test(out.innerText.slice(0, 80)) ? out : undefined; }, 30000);
  const metric = (out, label) => { const l = [...out.querySelectorAll('*')].find((x) => x.children.length === 0 && x.textContent.trim() === label); return l?.parentElement?.innerText.replace(/\\s+/g, ' ').trim() ?? 'NO ' + label; };
  const start = async () => { const b = vis('main button').find((x) => x.textContent.trim() === 'Start load test'); if (!b) return false; b.click(); return true; };
`;
const step = stepOf(H);

const steps = [
  step(
    'a-dataset-is-the-data-of-a-load-test',
    `await window.aps.invoke('col.save', {
       schemaVersion: '1.0', id: 'e2e-loadfeed', name: 'E2E load feed', version: 0, variables: [], updatedAt: '',
       items: [{ kind: 'http', id: 'lf1', name: 'Ping', request: { method: 'GET', url: 'http://api.test/ping' }, examples: [{ id: 'ex1', name: 'OK', status: 200, headers: [], body: '{"ok":true}' }] }],
     });
     await window.aps.invoke('datasets.write', { name: 'e2e-feed.csv', text: 'who,pin\\nann,1\\nbob,2\\ncy,3\\n' });
     const info = await window.aps.invoke('mock.start', { collectionId: 'e2e-loadfeed' });
     await __t.view('Load'); await __t.sleep(600);
     vis('main button').find((x) => x.textContent.trim() === 'New load test')?.click(); await __t.sleep(600);
     const url = await __t.waitFor(() => vis('main [aria-label="Target URL"]')[0], 4000);
     if (!url) return 'NO URL FIELD';
     type(url.matches('input') ? url : url.querySelector('input'), info.url + '/ping?u={{who}}'); await __t.sleep(200);
     const offered = await __t.waitFor(() => [...(vis('main select[aria-label="Data"]')[0]?.options ?? [])].some((o) => o.value === 'e2e-feed.csv'), 4000);
     if (!offered) return 'DATASET NOT OFFERED: ' + [...(vis('main select[aria-label="Data"]')[0]?.options ?? [])].map((o) => o.value).join(',');
     const before = !!vis('main select[aria-label="The rows"]').length;
     choose('Data', 'e2e-feed.csv'); await __t.sleep(300);
     return 'options before a dataset: ' + before + ' | after: ' + !!vis('main select[aria-label="A row for each"]').length + ', ' + (vis('main select[aria-label="The rows"]')[0]?.value ?? 'NONE');`,
  ),
  step(
    'each-row-once-ends-the-test-and-says-why',
    `choose('The rows', 'sequential:stop'); await __t.sleep(200);
     type(field('Virtual users'), '2'); type(field('Duration (s)'), '30'); type(field('Ramp-up (s)'), '0'); type(field('Ramp-down (s)'), '0'); await __t.sleep(300);
     if (!(await start())) return 'NO START';
     const out = await finished();
     if (!out) return 'NOT FINISHED: ' + (vis('main [role=alert]')[0]?.innerText ?? '');
     const data = vis('main [data-testid=load-feed]')[0]?.textContent.trim() ?? 'NO DATA LINE';
     return metric(out, 'Requests') + ' | ' + (/every row of the data was used/.test(out.innerText) ? 'every row of the data was used' : 'NO REASON') + ' | ' + data + ' | unresolved: ' + /Unresolved variables/.test(out.innerText);`,
  ),
  step(
    'a-row-for-each-user-hides-the-order',
    `choose('A row for each', 'user'); await __t.sleep(300);
     return 'the rows select: ' + !!vis('main select[aria-label="The rows"]').length;`,
  ),
  step(
    'clean-up',
    `await window.aps.invoke('mock.stop', { collectionId: 'e2e-loadfeed' }).catch(() => undefined);
     await window.aps.invoke('col.delete', { id: 'e2e-loadfeed' }).catch(() => undefined);
     await window.aps.invoke('datasets.delete', { name: 'e2e-feed.csv' }).catch(() => undefined);
     return 'done';`,
  ),
];

module.exports = withExpect(steps, {
  'a-dataset-is-the-data-of-a-load-test': /^options before a dataset: false \| after: true, sequential:recycle$/,
  'each-row-once-ends-the-test-and-says-why': /^Requests 3 \| every row of the data was used \| Data: 3 rows: one for each iteration, in order, the test ends after the last\. \| unresolved: false$/,
  'a-row-for-each-user-hides-the-order': /^the rows select: false$/,
  'clean-up': /^done$/,
});
