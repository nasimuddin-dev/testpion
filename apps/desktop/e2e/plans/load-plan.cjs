// The Load view's plan (planning/jmeter-gap-backlog.md, JM-101…106): a shape is drawn before the test runs, stages can
// be written out (a mistake is said in place), the arrivals model starts iterations at a rate and counts the dropped
// ones, and a test whose users have done their iterations ends before its time and says why.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const type = (el, value) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
  const choose = (label, value) => { const sel = vis('main select[aria-label="' + label + '"]')[0]; if (!sel) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, value); sel.dispatchEvent(new Event('change', { bubbles: true })); return true; };
  // the input of a field, by the field's label
  const field = (label) => { const l = vis('main label, main span, main div').find((x) => x.children.length === 0 && x.textContent.trim() === label); let p = l; for (let i = 0; p && i < 4; i++, p = p.parentElement) { const inp = p.querySelector('input'); if (inp) return inp; } };
  const planLine = async (re) => (await __t.waitFor(() => { const t = vis('main [data-testid=load-shape]')[0]?.parentElement?.innerText.replace(/\\s+/g, ' ') ?? ''; return re.test(t) ? t : undefined; }, 4000)) ?? 'NO PLAN: ' + (vis('main [data-testid=load-plan-error]')[0]?.textContent ?? vis('main [data-testid=load-shape]')[0]?.parentElement?.innerText ?? 'nothing');
  const finished = () => __t.waitFor(() => { const out = vis('main [data-output="load.results"]')[0]; return out && /finished/.test(out.innerText.slice(0, 80)) ? out : undefined; }, 30000);
  const metric = (out, label) => { const l = [...out.querySelectorAll('*')].find((x) => x.children.length === 0 && x.textContent.trim() === label); return l?.parentElement?.innerText.replace(/\\s+/g, ' ').trim() ?? 'NO ' + label; };
  const start = async () => { const b = vis('main button').find((x) => x.textContent.trim() === 'Start load test'); if (!b) return false; b.click(); return true; };
`;
const step = stepOf(H);

const steps = [
  step(
    'a-shape-is-drawn-before-the-test-runs',
    `await window.aps.invoke('col.save', {
       schemaVersion: '1.0', id: 'e2e-loadplan', name: 'E2E load plan', version: 0, variables: [], updatedAt: '',
       items: [{ kind: 'http', id: 'lp1', name: 'Ping', request: { method: 'GET', url: 'http://api.test/ping' }, examples: [{ id: 'ex1', name: 'OK', status: 200, headers: [], body: '{"ok":true}' }] }],
     });
     const info = await window.aps.invoke('mock.start', { collectionId: 'e2e-loadplan' });
     await __t.view('Load'); await __t.sleep(600);
     vis('main button').find((x) => x.textContent.trim() === 'New load test')?.click(); await __t.sleep(600);
     const url = await __t.waitFor(() => vis('main [aria-label="Target URL"]')[0], 4000);
     if (!url) return 'NO URL FIELD';
     type(url.matches('input') ? url : url.querySelector('input'), info.url + '/ping'); await __t.sleep(200);
     if (!choose('Shape', 'spike')) return 'NO SHAPE SELECT';
     const line = await planLine(/up to 10 users/);
     return line.replace(/ 0 .*$/, '') + ' | drawn: ' + !!vis('main [data-testid=load-shape] svg path').length + ' | ramp fields: ' + !!field('Ramp-up (s)');`,
  ),
  step(
    'stages-are-written-out-and-a-mistake-is-said-in-place',
    `choose('Shape', 'stages'); await __t.sleep(300);
     const stages = await __t.waitFor(() => vis('main input[aria-label="Stages"]')[0], 3000);
     if (!stages) return 'NO STAGES FIELD';
     type(stages, '1s:4!, 1s:4, 1s:0');
     const ok = await planLine(/up to 4 users over 3s/);
     type(stages, 'soon:5');
     const bad = await __t.waitFor(() => vis('main [data-testid=load-plan-error]')[0]?.textContent, 4000);
     return (/up to 4 users over 3s/.test(ok) ? 'plan: up to 4 users over 3s' : ok) + ' | users field hidden: ' + !field('Virtual users') + ' | mistake: ' + bad;`,
  ),
  step(
    'arrivals-start-iterations-at-a-rate',
    `type(vis('main input[aria-label="Stages"]')[0], '2s:20!');
     if (!choose('The number is', 'arrivals')) return 'NO MODEL SELECT';
     const line = await planLine(/up to 20 iterations a second over 2s/);
     if (/^NO PLAN/.test(line)) return line;
     if (!(await start())) return 'NO START';
     const out = await finished();
     if (!out) return 'NOT FINISHED';
     const requests = Number(metric(out, 'Requests').replace(/[^0-9]/g, ''));
     return 'about 40 requests: ' + (requests >= 30 && requests <= 44) + ' | ' + metric(out, 'Dropped arrivals');`,
  ),
  step(
    'iterations-done-end-the-test-and-say-why',
    `choose('The number is', 'users'); choose('Shape', 'classic'); await __t.sleep(300);
     type(field('Virtual users'), '2'); type(field('Duration (s)'), '30'); type(field('Ramp-up (s)'), '0'); type(field('Ramp-down (s)'), '0'); type(field('Iterations per user'), '3');
     await planLine(/up to 2 users over 30s/);
     if (!(await start())) return 'NO START';
     await __t.sleep(300);
     const out = await finished();
     if (!out) return 'NOT FINISHED';
     return metric(out, 'Requests') + ' | ' + (/every iteration was done/.test(out.innerText) ? 'every iteration was done' : 'NO REASON');`,
  ),
  step(
    'clean-up',
    `await window.aps.invoke('mock.stop', { collectionId: 'e2e-loadplan' }).catch(() => undefined);
     await window.aps.invoke('col.delete', { id: 'e2e-loadplan' }).catch(() => undefined);
     return 'done';`,
  ),
];

module.exports = withExpect(steps, {
  'a-shape-is-drawn-before-the-test-runs': /^The plan: up to 10 users over 15s.* \| drawn: true \| ramp fields: false$/,
  'stages-are-written-out-and-a-mistake-is-said-in-place': /^plan: up to 4 users over 3s \| users field hidden: true \| mistake: "soon" is not a duration$/,
  'arrivals-start-iterations-at-a-rate': /^about 40 requests: true \| Dropped arrivals 0 every user was busy$/,
  'iterations-done-end-the-test-and-say-why': /^Requests 6 \| every iteration was done$/,
  'clean-up': /^done$/,
});
