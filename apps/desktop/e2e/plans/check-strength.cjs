// "Would these checks notice?": the Tests tab breaks the answer on screen, lists what the checks let through and adds checks that notice.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const step = stepOf(`const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
const panel = () => vis('[data-check-strength]')[0];
const button = (re) => vis('button', panel()).find((b) => re.test(b.textContent));
const line = () => panel()?.querySelector('[role=status]')?.textContent;`);

const steps = [
  step(
    'the-engine-breaks-the-answer',
    `const r = await window.aps.invoke('col.checkStrength', { request: { method: 'GET', url: 'http://x.test/a' }, checks: [{ type: 'status', expected: 200 }], response: { status: 200, headers: [['content-type', 'application/json']], body: '{"id":1}', latencyMs: 20 } });
     return r.noticed + '/' + r.tried + ' ' + r.missed.map((m) => m.what).join('; ') + ' -> ' + r.suggested.checks.map((c) => c.type);`,
  ),
  step(
    'without-an-answer-it-says-why',
    `await __t.requests();
     const tab = await __t.waitFor(() => vis('main [role=tablist][aria-label="Request"] [role=tab]').find((t) => /^Tests/.test(t.textContent.trim())), 8000);
     tab?.click(); // (it can be one of the tabs that do not fit)
     const b = await __t.waitFor(() => panel() && button(/Would these checks notice/), 5000);
     return b ? (b.disabled ? 'disabled: ' + b.title : 'enabled') : 'NO BUTTON';`,
  ),
  step(
    'send-and-ask',
    `const url = await __t.waitFor(() => vis('main input[aria-label="Request URL"]')[0], 5000);
     if (!url) return 'NO URL FIELD';
     Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(url, 'http://127.0.0.1:4010/health');
     url.dispatchEvent(new Event('input', { bubbles: true }));
     await __t.sleep(300);
     const send = vis('main button').find((b) => b.textContent.trim() === 'Send');
     send.click();
     await __t.waitFor(() => /200/.test(document.querySelector('main').textContent) && button(/Would/) && !button(/Would/).disabled, 15000);
     const b = await __t.waitFor(() => { const x = button(/Would these checks notice/); return x && !x.disabled ? x : undefined; }, 15000);
     if (!b) return 'STILL DISABLED: ' + button(/Would/)?.title;
     b.scrollIntoView({ block: 'center' });
     await new Promise((r) => setTimeout(r, 100));
     __t.real.click(b);
     const said = await __t.waitFor(line, 15000);
     return said + ' | ' + vis('li', panel()).length + ' listed | ' + (button(/^Add/)?.textContent ?? 'NO SUGGESTION');`,
  ),
  step(
    'the-suggested-checks-notice-more',
    `const before = Number(line().split(' ')[0]);
     const rows = () => vis('select[aria-label="Check type"]').length;
     const had = rows();
     const add = button(/^Add/);
     add.scrollIntoView({ block: 'center' });
     await new Promise((r) => setTimeout(r, 100));
     __t.real.click(add);
     await __t.waitFor(() => rows() > had, 5000);
     const gone = line() === undefined;
     const b = button(/Would these checks notice/);
     b.scrollIntoView({ block: 'center' });
     await new Promise((r) => setTimeout(r, 100));
     __t.real.click(b);
     const said = await __t.waitFor(line, 15000);
     return 'added ' + (rows() > had) + ', old result gone ' + gone + ', more noticed ' + (Number(said.split(' ')[0]) > before);`,
  ),
];

module.exports = withExpect(steps, {
  'the-engine-breaks-the-answer': /^1\/7 .*the body is empty.*\$\.id is missing.* -> snapshot,latency$/,
  'without-an-answer-it-says-why': /^(disabled: Send the request first|enabled)/,
  'send-and-ask': /^\d+ of \d+ broken answers would be noticed \| [1-9]\d* listed \| Add /,
  'the-suggested-checks-notice-more': /^added true, old result gone true, more noticed true$/,
});
