// "Ask AI about this…" of an environment's menu: the assistant waits with the estimate, sends the item without its secret
// values, and answers a question about it (the offline demo model repeats what it was sent).
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { withExpect, step } = require('../lib.cjs');

function prepare(ws) {
  const variables = [
    { key: 'shopHost', value: 'shop.e2e.test', enabled: true },
    { key: 'apiKey', value: 'typed-by-mistake-123', secret: true, enabled: true },
  ];
  writeFileSync(join(ws, 'environments', 'e2e-ask.json'), JSON.stringify({ id: 'e2e-ask', name: 'E2E ask', variables }, null, 2));
}

const H = `const panel = () => document.querySelector('aside[aria-label="AI assistant"]');
  const text = (e) => (e ? e.textContent.replace(/\\s+/g, ' ').trim() : 'NONE');`;

const steps = [
  step(
    'the-menu-opens-the-assistant-with-the-estimate',
    `${H} await __t.view('Environments'); await __t.sleep(800);
     const row = await __t.waitFor(() => [...document.querySelectorAll('main button, main [role=button], main [role=treeitem], main [role=option]')].find((b) => b.offsetParent && /^E2E ask/.test(b.textContent.trim())), 8000); if (!row) return 'NO ROW';
     await __t.real.rightClick(row);
     const item = await __t.waitFor(() => [...document.querySelectorAll('[role=menuitem]')].find((m) => /^Ask AI about this/.test(m.textContent.trim())), 4000); if (!item) return 'NO ITEM';
     await __t.real.click(item);
     const card = await __t.waitFor(() => panel()?.querySelector('[data-ai-preflight]'), 6000); if (!card) return 'NO PREFLIGHT';
     await __t.waitFor(() => /tokens in/.test(text(card.querySelector('[data-ai-estimate]'))), 8000);
     return 'answers: ' + panel().querySelectorAll('[data-turn=assistant]').length + ' | ' + /tokens in/.test(text(card));`,
  ),
  step(
    'send-reads-the-item-without-secret-values',
    `${H} await __t.real.click(panel().querySelector('[data-ai-send]'));
     const a = await __t.waitFor(() => { const t = text(panel()); return /shop\\.e2e\\.test/.test(t) ? t : undefined; }, 10000);
     return 'item read: ' + !!a + ' | secret: ' + /typed-by-mistake/.test(document.body.textContent);`,
  ),
];

module.exports = withExpect(
  steps,
  { 'the-menu-opens-the-assistant-with-the-estimate': /^answers: 0 \| true$/, 'send-reads-the-item-without-secret-values': /^item read: true \| secret: false$/ },
  { settings: { assistantProvider: 'demo', assistantModel: 'demo' }, prepare },
);
