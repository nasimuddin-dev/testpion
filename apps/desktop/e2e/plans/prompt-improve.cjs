// Improve with AI… on an evaluation's prompt: the plan is said before anything runs, the rewrite is run on the same cases, the better one is
// saved as a version with its result, and the evaluation keeps its prompt. Offline: the demo model with scripted answers; no key is used.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { withExpect, step } = require('../lib.cjs');

const prepare = (ws) => {
  const p = join(ws, 'providers.json');
  const c = JSON.parse(readFileSync(p, 'utf8'));
  c.providers.find((x) => x.id === 'demo').headers.find((h) => h.key === 'x-mock-rules').value = JSON.stringify([
    { match: '"failures"|failures:', response: JSON.stringify({ prompt: 'Answer with one word. {{input}}', changes: 'Asks for one word.' }) },
    { match: '^Answer with one word', response: 'refund' },
    { match: 'easy', response: 'refund' },
    { match: '.', response: 'It is about a refund.' },
  ]);
  writeFileSync(p, JSON.stringify(c, null, 2));
};

const steps = [
  step(
    'the-plan-is-said-first',
    `const lib = await window.aps.invoke('lib.get', { kind: 'evaluations' });
     const dataset = Array.from({ length: 12 }, (_, i) => JSON.stringify({ input: 'c' + (i + 1) + (i < 3 ? ' easy' : ' hard'), expected: 'refund' })).join(String.fromCharCode(10));
     const data = { name: 'Refund words', type: 'llm', provider: 'demo', model: 'demo', prompt: 'Classify: {{input}}', format: 'text', datasetFormat: 'jsonl', dataset, expectedField: 'expected', evaluators: [{ type: 'equals', expected: '{{expected}}' }], concurrency: 4, retries: 0 };
     await window.aps.invoke('lib.save', { kind: 'evaluations', library: { ...lib, items: [...lib.items, { id: 'ev-improve', name: 'Refund words', data }] } });
     await __t.view('AI Lab'); await __t.sleep(1200); await __t.real.click(tab('Checks')); await __t.sleep(1000);
     const row = await __t.waitFor(() => vis('button, [role=treeitem], [data-tree-row]').find((b) => b.textContent.trim().startsWith('Refund words')), 8000); if (!row) return 'NO ROW';
     await __t.real.click(row); await __t.sleep(1200);
     const t = tab('Prompt'); if (t) { await __t.real.click(t); await __t.sleep(600); }
     const bar = await __t.waitFor(() => vis('[data-prompt-versions]')[0], 6000); if (!bar) return 'NO BAR';
     await __t.real.click(bar.querySelector('summary')); await __t.sleep(500);
     const b = bar.querySelector('[data-prompt-improve]'); if (!b) return 'NO BUTTON';
     if (b.disabled) return 'DISABLED ' + b.title;
     await __t.real.click(b);
     const dlg = await __t.waitFor(() => vis('[role=dialog], [role=alertdialog]').find((d) => /Improve the prompt/.test(d.textContent)), 8000); if (!dlg) return 'NO DIALOG';
     return dlg.textContent.replace(/\\s+/g, ' ').match(/4 cases are held back|Up to 3 rewrites, each run on 12 cases: at most 51 calls, free/g)?.join(' | ');`,
  ),
  step(
    'the-better-one-is-saved-as-a-version',
    `await __t.real.click(vis('[role=dialog] button, [role=alertdialog] button').find((b) => b.textContent.trim() === 'Improve'));
     const res = await __t.waitFor(() => document.querySelector('[data-prompt-improve-result]'), 40000); if (!res) return 'NO RESULT';
     const row = await __t.waitFor(() => { const r = document.querySelector('[data-version="Improved by AI"] [data-version-result]'); return r && /passed/.test(r.textContent) ? r : null; }, 8000);
     const saved = (await window.aps.invoke('lib.get', { kind: 'evaluations' })).items.find((i) => i.id === 'ev-improve');
     return res.querySelector('p').textContent.slice(0, 71) + ' | version: ' + row?.textContent.trim() + ' | the evaluation keeps: ' + saved.data.prompt;`,
  ),
  // the open tab is not "changed" by it, and saving an edit there keeps the version
  step(
    'saving-the-tab-keeps-the-version',
    `const head = () => document.querySelector('main').textContent.includes('unsaved changes');
     const before = head();
     const ed = (window.__monaco?.editor.getEditors() ?? []).find((e) => e.getDomNode()?.offsetParent); if (!ed) return 'NO EDITOR';
     ed.setValue('Classify this: {{input}}'); await __t.sleep(800);
     const edited = head();
     await __t.real.click(vis('button').find((b) => b.textContent.trim() === 'Save')); await __t.sleep(1500);
     const saved = (await window.aps.invoke('lib.get', { kind: 'evaluations' })).items.find((i) => i.id === 'ev-improve');
     return 'changed by the version: ' + before + ' | by an edit: ' + edited + ' | saved: ' + saved.data.prompt + ' | versions: ' + (saved.data.promptVersions ?? []).map((v) => v.name).join();`,
  ),
];

module.exports = withExpect(
  steps,
  {
    'the-plan-is-said-first': /^4 cases are held back \| Up to 3 rewrites, each run on 12 cases: at most 51 calls, free$/,
    'the-better-one-is-saved-as-a-version':
      /^"Improved by AI" passes 12 of 12; the prompt in use passes 3 of 12\..* \| version: 12 of 12 passed \(100%\) \| the evaluation keeps: Classify: \{\{input\}\}$/,
    'saving-the-tab-keeps-the-version': /^changed by the version: false \| by an edit: true \| saved: Classify this: \{\{input\}\} \| versions: Improved by AI$/,
  },
  { settings: { assistantProvider: 'demo', assistantModel: 'demo' }, prepare },
);
