// Test code for other tools: the code panel of a request offers k6, Playwright and pytest, and a collection exports as each of them.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const step = stepOf(`const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);`);

const steps = [
  step(
    'the-engine-writes-each',
    `const c = (await window.aps.invoke('col.list'))[0];
     const out = [];
     for (const l of ['k6', 'playwright', 'pytest']) {
       const code = await window.aps.invoke('http.code', { request: { method: 'GET', url: 'http://127.0.0.1:4010/orders?x=1' }, language: l });
       out.push(l + ': ' + (/k6\\/http/.test(code) ? 'k6' : /@playwright\\/test/.test(code) ? 'playwright' : /def test_get_orders/.test(code) ? 'pytest' : 'NO'));
     }
     return out.join(' | ');`,
  ),
  step(
    'the-code-panel-offers-them',
    `await __t.requests();
     const open = await __t.waitFor(() => vis('button').find((b) => /^(Code|Code snippet)/.test(b.title || b.getAttribute('aria-label') || b.textContent.trim())), 8000);
     if (!open) return 'NO CODE BUTTON ' + vis('button').map((b) => b.title || b.textContent.trim()).filter((t) => /code/i.test(t)).join();
     __t.real.click(open);
     const list = await __t.waitFor(() => vis('[role=listbox][aria-label=Language]')[0], 5000);
     const names = await __t.waitFor(() => { const o = [...(list?.querySelectorAll('[role=option]') ?? [])].map((x) => x.textContent.trim()); return o.length ? o : undefined; }, 5000);
     return names ? names.filter((n) => /k6|Playwright|pytest/.test(n)).join(' | ') : 'NO LANGUAGES';`,
  ),
  step(
    'one-of-them-is-shown',
    `const o = vis('[role=option]').find((x) => /Playwright/.test(x.textContent));
     o.scrollIntoView({ block: 'center' });
     await new Promise((r) => setTimeout(r, 100));
     __t.real.click(o);
     const shown = await __t.waitFor(() => { const t = vis('.view-lines').map((x) => x.textContent.replace(/\\u00a0/g, ' ')).join(' '); return /@playwright\\/test/.test(t) ? t : undefined; }, 8000);
     return shown ? 'shown: ' + (o.getAttribute('aria-selected') === 'true') : 'NOT SHOWN';`,
  ),
];

module.exports = withExpect(steps, {
  'the-engine-writes-each': /^k6: k6 \| playwright: playwright \| pytest: pytest$/,
  'the-code-panel-offers-them': /k6.*Playwright.*pytest/,
  'one-of-them-is-shown': /^shown: true$/,
});
