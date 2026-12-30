// Several requests of the History picked together: Ctrl+click two compares them (their answers are kept and differ),
// a third makes it three; "Create flow…" shows the values passed between them; "Monitor on a schedule…" makes the test
// and opens a new monitor that runs it; Esc lets go.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const rows = () => [...document.querySelectorAll('[data-output=history] [data-tree-row]')].filter((b) => b.offsetParent);
  const rowOf = (re) => rows().find((b) => re.test(b.textContent));
  const click = (el, o = {}) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...o }));
  const bar = () => document.querySelector('[data-output=history] [data-picked-bar]');
  const barButton = (t) => [...bar().querySelectorAll('button')].find((b) => b.textContent.trim() === t);
  const flowDialog = () => document.querySelector('[data-create-flow-dialog]');
  const send = (id, request) => window.aps.invoke('http.send', { id, request: { headers: [], ...request } });
`;
const step = stepOf(H);

const steps = [
  step(
    'send-three',
    `const api = 'http://127.0.0.1:4010';
     const login = await send('hp1', { method: 'POST', url: api + '/auth/token', body: { type: 'json', content: JSON.stringify({ username: 'vet', password: 'paws' }) } });
     const token = JSON.parse(login.response.bodyPreview).access_token;
     const list = await send('hp2', { method: 'GET', url: api + '/patients', auth: { type: 'bearer', token } });
     const job = await send('hp3', { method: 'POST', url: api + '/jobs', body: { type: 'json', content: '{}' } });
     await __t.view('History');
     const shown = await __t.waitFor(() => rowOf(/auth\\/token/) && rowOf(/\\/patients/) && rowOf(/\\/jobs/), 6000);
     return 'statuses: ' + [login, list, job].map((r) => r.response.status).join(',') + ' | rows: ' + !!shown;`,
    true,
  ),
  step(
    'two-are-compared',
    `click(rowOf(/auth\\/token/)); await __t.sleep(200);
     click(rowOf(/\\/patients/), { ctrlKey: true });
     const text = await __t.waitFor(() => { const m = document.querySelector('main')?.textContent ?? ''; return /Comparing two responses/.test(m) && /access_token/.test(m) ? m : null; }, 5000);
     return 'bar: ' + bar()?.getAttribute('data-picked-bar') + ' | compared: ' + !!text + ' | bodies kept: ' + !/no longer on disk/.test(text ?? 'no longer on disk');`,
    true,
  ),
  step(
    'three-become-a-flow',
    `click(rowOf(/\\/jobs/), { ctrlKey: true }); await __t.sleep(300);
     const n = bar()?.getAttribute('data-picked-bar'), marked = document.querySelectorAll('[data-output=history] [data-picked]').length;
     const comparing = /Comparing two responses/.test(document.querySelector('main').textContent);
     click(barButton('Create flow…'));
     const steps = await __t.waitFor(() => flowDialog()?.querySelectorAll('[data-flow-step]').length || null, 6000);
     const link = [...(flowDialog()?.querySelectorAll('[data-flow-link]') ?? [])].map((l) => l.textContent).find((l) => /access_token/.test(l));
     await __t.shot?.('history-flow');
     await __t.esc(); await __t.sleep(300);
     return 'bar: ' + n + ' | marked: ' + marked + ' | comparing: ' + comparing + ' | steps: ' + steps + ' | token passed: ' + !!link + ' | closed: ' + !flowDialog();`,
    true,
  ),
  step(
    'and-a-monitor',
    `if (!bar()) return 'NOTHING PICKED AFTER THE DIALOG';
     click(barButton('Monitor on a schedule…'));
     await __t.waitFor(() => flowDialog()?.querySelectorAll('[data-flow-step]').length || null, 6000);
     const go = document.querySelector('[data-create-flow]'); const label = go?.textContent.trim(); if (!go) return 'NO BUTTON';
     go.click();
     const d = await __t.waitFor(() => [...document.querySelectorAll('[role=dialog]')].find((x) => /tests\\/recorded\\/|recorded\\/recorded-/.test(x.textContent + [...x.querySelectorAll('input')].map((i) => i.value).join(' '))), 8000);
     return 'button: ' + label + ' | monitor of the test: ' + !!d + (d ? '' : ' ' + [...document.querySelectorAll('[role=dialog]')].map((x) => x.textContent.slice(0, 300)).join('//'));`,
    true,
  ),
  step(
    'esc-lets-go',
    `await __t.esc(); await __t.sleep(300);
     await __t.view('History'); await __t.sleep(400);
     const r = rowOf(/\\/jobs/); const had = !!bar();
     r.focus(); r.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await __t.sleep(300);
     return 'had: ' + had + ' | after Esc: ' + (bar() ? 'STILL THERE' : 'gone');`,
    true,
  ),
];

module.exports = withExpect(steps, {
  'send-three': /^statuses: 200,200,201 \| rows: true$/,
  'two-are-compared': /^bar: 2 \| compared: true \| bodies kept: true$/,
  'three-become-a-flow': /^bar: 3 \| marked: 3 \| comparing: false \| steps: 3 \| token passed: true \| closed: true$/,
  'and-a-monitor': /^button: Create and set the schedule \| monitor of the test: true$/,
  'esc-lets-go': /^had: true \| after Esc: gone$/,
});
