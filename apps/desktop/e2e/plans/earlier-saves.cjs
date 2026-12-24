// Without a git repository: a server renamed twice has its earlier save in Earlier saves… (its menu), Restore this version
// puts it back and Undo takes that back. Repair files… in Problems gives a copied collection an id of its own.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const row = () => document.querySelector('[data-node-id="mcp-servers:mcp:deepwiki"]');
  const name = () => row()?.querySelector('.truncate')?.textContent.trim();
  const top = () => vis('[role=dialog], [role=alertdialog]').at(-1);
  const btn = (text, root) => vis('button', root ?? document).find((b) => b.textContent.trim() === text);
  const pick = async (label) => {
    const r = await __t.waitFor(() => row()?.querySelector('[data-tree-row]'), 4000); if (!r) return 'NO ROW';
    r.scrollIntoView({ block: 'center' }); await __t.sleep(200); await __t.real.rightClick(r);
    const m = await __t.waitFor(() => vis('[role=menuitem]').find((x) => x.textContent.trim().startsWith(label)), 2500); if (!m) return 'NO ITEM: ' + vis('[role=menuitem]').map((x) => x.textContent.trim()).join(' | ');
    await __t.real.click(m); return 'ok';
  };
  const rename = async (to) => {
    const p = await pick('Rename'); if (p !== 'ok') return p;
    const f = await __t.waitFor(() => row()?.querySelector('input'), 2000); if (!f) return 'NO INPUT';
    f.focus(); await __t.real.key('a', { ctrl: true }); await __t.real.type(to); await __t.real.key('Enter');
    return (await __t.waitFor(() => name() === to, 4000)) ? 'ok' : 'NOT RENAMED: ' + name();
  };
`;
const step = stepOf(H);

const steps = [
  step('rename', `await __t.requests(); await __t.servers(); return await rename('DeepWiki renamed');`),
  step(
    'earlier-saves-lists-the-version-before',
    `const p = await pick('Earlier saves'); if (p !== 'ok') return p;
     const list = await __t.waitFor(() => vis('[data-version]').length && vis('[data-version]'), 6000); if (!list) return 'NO VERSIONS: ' + top()?.textContent;
     await __t.waitFor(() => /Name/.test(vis('[data-history-diff]')[0]?.textContent ?? ''), 4000);
     return 'versions: ' + list.length + ' | tabs: ' + vis('[aria-label="What to show"] button').map((b) => b.textContent.trim()).join(',') + ' | diff names it: ' + /DeepWiki renamed/.test(vis('[data-history-diff]')[0]?.textContent ?? '');`,
  ),
  step(
    'restore-and-undo',
    `await __t.real.click(btn('Restore this version', top())); 
     const ok = await __t.waitFor(() => btn('Restore', top()), 4000); if (!ok) return 'NO QUESTION';
     await __t.real.click(ok);
     const back = await __t.waitFor(() => name() && name() !== 'DeepWiki renamed', 6000);
     const undo = await __t.waitFor(() => vis('[data-sonner-toast] button').find((b) => /Undo/.test(b.textContent)), 3000); if (!undo) return 'NO UNDO';
     undo.click();
     const again = await __t.waitFor(() => name() === 'DeepWiki renamed', 6000);
     return 'restored: ' + !!back + ' | undone: ' + !!again;`,
  ),
  ['copy-a-collection-file', `main:\n const { copyFileSync, readdirSync } = require('node:fs'); const { join } = require('node:path'); const d = join(home, 'ws', 'collections'); const f = readdirSync(d).filter((x) => x.endsWith('.json')).sort()[0]; copyFileSync(join(d, f), join(d, f.replace('.json', ' - Copy.json'))); return 'copied';`, false],
  step(
    'repair-files',
    `const open = vis('button').find((b) => /problem/i.test(b.getAttribute('aria-label') ?? b.title ?? '') && b.getBoundingClientRect().top > innerHeight - 60); if (!open) return 'NO STATUS BUTTON';
     if (!vis('[data-output=problems]').length) await __t.real.click(open);
     const b = await __t.waitFor(() => vis('[data-problems-repair]')[0], 9000);
     if (!b) return 'NO REPAIR BUTTON';
     await __t.real.click(b);
     const q = await __t.waitFor(() => btn('Repair', top()), 5000); if (!q) return 'NO QUESTION';
     const says = /same id as/.test(top().textContent);
     await __t.real.click(q);
     const gone = await __t.waitFor(() => !vis('[data-problems-repair]').length, 9000);
     const left = await window.aps.invoke('workspace.check', {});
     return 'says what: ' + says + ' | button gone: ' + !!gone + ' | left: ' + JSON.stringify(left.result?.repaired ?? left.repaired);`,
  ),
];

module.exports = withExpect(steps, {
  rename: /^ok$/,
  'earlier-saves-lists-the-version-before': /^versions: 1 \| tabs: Earlier saves \| diff names it: true$/,
  'restore-and-undo': /^restored: true \| undone: true$/,
  'repair-files': /^says what: true \| button gone: true \| left: \[\]$/,
});
