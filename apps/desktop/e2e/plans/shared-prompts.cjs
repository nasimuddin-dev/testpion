// Saved AI prompts another workspace keeps (workspace.json `shared`, kind prompts): listed after the workspace's own in
// AI Quality ▸ Try a Prompt ▸ Saved with a "shared" badge; opening one fills the editor and says where it is changed.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect } = require('../lib.cjs');

const steps = [
  [
    'another-workspace-with-prompts',
    `main:
      const { join } = require('node:path');
      const { mkdirSync, writeFileSync } = require('node:fs');
      const dir = join(home, 'platform-ai', 'library');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(home, 'platform-ai', 'workspace.json'), JSON.stringify({ schemaVersion: '1.0', id: 'platform-ai', name: 'Platform AI' }));
      writeFileSync(join(dir, 'ai-prompts.json'), JSON.stringify({ schemaVersion: '1.0', folders: [], items: [{ id: 'p1', name: 'Platform summary', data: { provider: 'mock', model: 'mock', system: '', prompt: 'Summarise the platform text', input: {}, evaluators: [] } }] }));
      return 'written';`,
    false,
  ],
  [
    'shared-prompt-opens-read-only',
    `(async () => {
      const r = await window.aps.invoke('ws.shareAdd', { path: '../platform-ai' });
      await __t.view('AI Lab'); await __t.sleep(900);
      await __t.tab('Try a Prompt'); await __t.sleep(900);
      const badge = await __t.waitFor(() => [...document.querySelectorAll('[data-shared="platform-ai"]')].find((b) => b.offsetParent), 8000);
      if (!badge) return 'NO SHARED BADGE | ' + JSON.stringify(r.prompts);
      const row = badge.closest('[data-tree-row]') ?? badge.parentElement; await __t.real.click(row); await __t.sleep(900);
      const note = await __t.waitFor(() => document.querySelector('[data-shared-note="platform-ai"]'), 5000);
      const text = document.body.innerText.split(String.fromCharCode(160)).join(' ').includes('Summarise the platform text') || [...document.querySelectorAll('textarea')].some((t) => t.value.includes('Summarise the platform text'));
      const own = await window.aps.invoke('lib.get', { kind: 'ai-prompts' });
      await window.aps.invoke('ws.shareRemove', { path: '../platform-ai' });
      return 'gives: ' + r.prompts.map((p) => p.name).join(',') + ' | note: ' + !!note + ' | prompt: ' + text + ' | own list untouched: ' + !own.items.some((i) => i.name === 'Platform summary');
    })()`,
  ],
];

module.exports = withExpect(steps, {
  'shared-prompt-opens-read-only': /^gives: Platform summary \| note: true \| prompt: true \| own list untouched: true$/,
});
