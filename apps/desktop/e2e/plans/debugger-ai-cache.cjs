// AI answers from a cache in the Debugger: a program asks a model twice through the proxy (the demo model on port 4012), the
// row's menu caches the host's answers, the same question is then answered without the model (a mark on the row, a badge, the AI
// call tab says it), and the rule's editor lists the stored answers, forgets one and brings it back with Undo.
// The engine is covered by tests/unit/debugger-ai-cache*.test.ts. Part of the end-to-end UI regression suite.
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const items = () => vis('[role=menuitem]');
  const item = (re) => __t.waitFor(() => items().find((m) => re.test(m.textContent.trim())), 4000);
  const rows = () => vis('main [data-debugger-grid] [role=row][data-exchange]').filter((r) => r.textContent.includes('/v1/chat/completions'));
  const rowOf = (id) => vis('main [data-exchange="' + id + '"]')[0];
  const asked = async () => (await window.aps.invoke('debug.exchanges', { limit: 0 })).filter((x) => /chat\\/completions/.test(x.url)).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const theRule = async () => (await window.aps.invoke('debug.rules')).rules.find((r) => r.kind === 'cache');
  const theDialog = () => document.querySelector('[role=dialog]');
`;
const step = stepOf(H);
/** A question to the demo model through the proxy, as another program sends it (runs in the app's main process, outside the page). */
const ask = (name, question) => [
  name,
  `main: return await new Promise((resolve) => {
     const data = JSON.stringify({ model: 'mock-gpt', stream: true, messages: [{ role: 'user', content: ${JSON.stringify(question)} }] });
     const req = require('http').request({ host: '127.0.0.1', port: 8899, method: 'POST', path: 'http://127.0.0.1:4012/v1/chat/completions', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
       let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => resolve(res.statusCode + ' cache=' + (res.headers['x-testpion-cache'] ?? 'none') + ' done=' + /\\[DONE\\]/.test(t)));
     });
     req.on('error', (e) => resolve('failed: ' + e.message)); req.end(data);
   });`,
  false,
];

const steps = [
  step(
    'start-with-no-cache-rule',
    `await __t.view('Debugger'); await __t.sleep(500);
     for (const r of (await window.aps.invoke('debug.rules')).rules.filter((x) => x.kind === 'cache')) await window.aps.invoke('debug.deleteRule', { id: r.id });
     await window.aps.invoke('debug.forgetAiAnswers', {}); await window.aps.invoke('debug.clear');
     const st = await window.aps.invoke('debug.start', { port: 8899 });
     return 'running: ' + st.running + ' on ' + st.port;`,
  ),
  ask('first-question-goes-to-the-model', 'What is a stoat?'),
  step(
    'row-menu-caches-the-answers-of-the-host',
    `const r = await __t.waitFor(() => rows()[0], 6000); if (!r) return 'NO ROW';
     await __t.real.rightClick(r);
     const parent = await item(/^Change this traffic$/); if (!parent) return 'NO SUBMENU';
     await __t.real.click(parent);
     const it = await item(/^Cache the AI answers of /); if (!it) return 'NO ITEM: ' + items().map((m) => m.textContent.trim()).join(',');
     const label = it.textContent.trim();
     await __t.real.click(it);
     const rule = await __t.waitFor(theRule, 4000);
     const listed = await __t.waitFor(() => vis('[data-rule-list="reply,cache"] [data-rule="' + rule?.id + '"]')[0], 5000);
     return label + ' | rule: ' + rule?.summary + ' | in the panel: ' + !!listed + ' | kept: ' + (await window.aps.invoke('debug.aiAnswers', {})).answers.length;`,
  ),
  ask('same-question-is-answered-from-the-cache', 'What is a stoat?'),
  ask('another-question-goes-to-the-model', 'What is a weasel?'),
  step(
    'rows-say-which-answer-came-from-the-cache',
    `const all = await __t.waitFor(async () => { const a = await asked(); return a.length >= 3 && a.every((x) => x.durationMs !== undefined) ? a : null; }, 6000); if (!all) return 'NOT 3 ROWS: ' + (await asked()).length;
     await __t.waitFor(() => rowOf(all[2].id), 4000);
     return all.map((x) => !!rowOf(x.id)?.querySelector('[data-from-cache]')).join(',');`,
  ),
  step(
    'details-and-the-ai-tab-say-so-too',
    `const all = await asked(); await __t.real.click(rowOf(all[1].id)); await __t.sleep(800);
     const badge = await __t.waitFor(() => vis('main span').find((s) => s.textContent.trim() === 'from the cache'), 4000);
     const pane = document.querySelector('main [data-details-pane="response"]');
     let tab = [...(pane?.querySelectorAll('[role=tab]') ?? [])].find((t) => t.textContent.trim().startsWith('AI call')); if (!tab) return 'NO AI TAB';
     if (tab.hasAttribute('data-overflow')) { pane.querySelector('[aria-label^="All tabs"]').click(); tab = await item(/^AI call/); }
     await __t.real.click(tab);
     const v = await __t.waitFor(() => vis('main [data-details-pane="response"] [data-view=ai]')[0], 5000);
     return 'badge: ' + !!badge + ' | ai tab: ' + /the model was not asked/.test(v?.textContent ?? '') + ' | answer read: ' + /Answer/.test(v?.textContent ?? '');`,
  ),
  step(
    'rule-editor-lists-forgets-and-brings-back',
    `const rule = await theRule();
     const row = vis('[data-rule="' + rule.id + '"]')[0]; if (!row) return 'NO RULE ROW';
     row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
     const d = await __t.waitFor(theDialog, 4000); if (!d) return 'NO DIALOG';
     const list = () => theDialog()?.querySelector('[data-stored-answers]');
     await __t.waitFor(list, 4000);
     const count = () => Number(/^(\\d+) stored/.exec(list()?.textContent ?? '')?.[1] ?? 0);
     const before = count() + ' ' + /What is a weasel\\?/.test(list().textContent) + ' ' + /used 1 time/.test(list().textContent);
     await __t.real.click([...list().querySelectorAll('button')].find((b) => /Forget this answer/.test(b.getAttribute('aria-label') ?? '')));
     await __t.waitFor(() => count() === 1, 4000); const forgot = count();
     const undo = await __t.waitFor(() => vis('[data-sonner-toast] button').find((b) => b.textContent.trim() === 'Undo'), 4000); if (!undo) return before + ' | NO UNDO';
     await __t.sleep(700); // the message slides in
     await __t.real.click(undo); await __t.waitFor(() => count() === 2, 4000);
     const back = count();
     const select = [...d.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === 'file'));
     Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'file'); select.dispatchEvent(new Event('change', { bubbles: true })); await __t.sleep(400);
     const file = /debugger\\/ai-cache\\/answers\\.json/.test(d.textContent);
     return 'stored: ' + before + ' | after forget: ' + forgot + ' | after undo: ' + back + ' | file field: ' + file;`,
  ),
  step(
    'saved-to-a-file-and-only-stored-answers',
    `const d = theDialog(); if (!d) return 'NO DIALOG';
     const only = [...d.querySelectorAll('[role=switch], input[type=checkbox]')].find((x) => /Only stored answers/.test(x.closest('label')?.textContent ?? x.getAttribute('aria-label') ?? '')); if (!only) return 'NO SWITCH';
     await __t.real.click(only); await __t.sleep(200);
     await __t.real.click([...d.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save rule'));
     await __t.waitFor(() => !theDialog(), 4000);
     const r = await theRule();
     return 'cache: ' + JSON.stringify(r.cache) + ' | ' + r.summary;`,
  ),
  ask('a-question-without-a-stored-answer-is-refused', 'What is a badger?'),
  step(
    'clean-up',
    `const r = await theRule(); await window.aps.invoke('debug.deleteRule', { id: r.id }); await window.aps.invoke('debug.forgetAiAnswers', {}); await window.aps.invoke('debug.stop'); await window.aps.invoke('debug.clear');
     return 'rule gone: ' + !(await theRule());`,
  ),
];

module.exports = withExpect(steps, {
  'start-with-no-cache-rule': /^running: true on 8899$/,
  'first-question-goes-to-the-model': /^200 cache=none done=true$/,
  'row-menu-caches-the-answers-of-the-host': /^Cache the AI answers of 127\.0\.0\.1:4012 \| rule: Answer AI calls to 127\.0\.0\.1:4012 from the answers seen before \| in the panel: true \| kept: 1$/,
  'same-question-is-answered-from-the-cache': /^200 cache=hit done=true$/,
  'another-question-goes-to-the-model': /^200 cache=none done=true$/,
  'rows-say-which-answer-came-from-the-cache': /^false,true,false$/,
  'details-and-the-ai-tab-say-so-too': /^badge: true \| ai tab: true \| answer read: true$/,
  'rule-editor-lists-forgets-and-brings-back': /^stored: 2 true true \| after forget: 1 \| after undo: 2 \| file field: true$/,
  'saved-to-a-file-and-only-stored-answers': /^cache: \{"save":"answers","only":true\} \| Answer AI calls to 127\.0\.0\.1:4012 from the stored answers "answers", never asking the model$/,
  'a-question-without-a-stored-answer-is-refused': /^424 cache=miss done=false$/,
  'clean-up': /^rule gone: true$/,
});
