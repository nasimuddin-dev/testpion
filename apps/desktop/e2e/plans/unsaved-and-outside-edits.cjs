// Edits are neither lost nor undone by another screen: Settings takes a second line in its Privacy lists and
// "Discard changes" discards; the flow designer's step panel takes a URL changed outside it instead of writing the
// old one back.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const FILE = 'rest/outside-edit.yaml';
const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const setInput = (el, v) => { const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  const names = () => vis('main textarea').find((t) => t.className.includes('min-h-28'));
  const yaml = (url) => 'name: Outside edit\\ntests:\\n  - id: one\\n    name: One\\n    type: http\\n    method: GET\\n    url: ' + url + '\\n';
  const url = () => vis('[data-flow-inspector] input[aria-label="URL"]')[0];
`;
const step = stepOf(H);

const steps = [
  step(
    'privacy-list-takes-a-new-line',
    `await __t.view('Settings'); await __t.tab('Privacy & Security'); await __t.sleep(500);
     const t = names(); if (!t) return 'NO LIST';
     const before = t.value;
     setInput(t, before + '\\n'); await __t.sleep(300);
     const kept = names().value === before + '\\n';
     setInput(names(), before + '\\nmyField'); await __t.sleep(300);
     return 'new line kept: ' + kept + ' | typed: ' + names().value.endsWith('\\nmyField');`,
  ),
  step(
    'discard-puts-the-saved-values-back',
    `__t.view('Tests'); await __t.sleep(900);
     const d = [...document.querySelectorAll('[role=dialog] button, [role=alertdialog] button')].find((b) => b.textContent.trim() === 'Discard changes'); if (!d) return 'NOT ASKED';
     d.click(); await __t.sleep(900);
     await __t.view('Settings'); await __t.tab('Privacy & Security'); await __t.sleep(500);
     return 'discarded: ' + !names().value.includes('myField');`,
  ),
  step(
    'step-panel-takes-an-outside-change',
    `await window.aps.invoke('tests.write', { path: ${JSON.stringify(FILE)}, content: yaml('http://127.0.0.1:4010/health') });
     await __t.view('Tests'); await __t.sleep(900);
     const r = await __t.waitFor(() => [...document.querySelectorAll('[data-tree-row]')].find((b) => b.offsetParent && b.textContent.trim().endsWith('outside-edit.yaml')), 5000); if (!r) return 'NO ROW';
     r.click(); await __t.sleep(1200); await __t.tab('Flow'); await __t.sleep(800);
     const n = vis('[data-flow-designer] [data-flow-node="one"]')[0]; if (!n) return 'NO NODE';
     n.dispatchEvent(new MouseEvent('click', { bubbles: true }));
     if (!(await __t.waitFor(() => url(), 4000))) return 'NO PANEL';
     const first = url().value;
     document.querySelector('main [role=tab][data-tab-id="file:${FILE}"]')?.click(); await __t.sleep(1500);
     const m = (window.__monaco?.editor.getEditors() ?? []).find((e) => e.getDomNode()?.offsetParent); if (!m) return 'NO EDITOR';
     m.getModel().setValue(yaml('http://127.0.0.1:4010/users')); await __t.sleep(600);
     window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true })); await __t.sleep(1200);
     await __t.tab('Flow'); await __t.sleep(600);
     const took = await __t.waitFor(() => url()?.value.endsWith('/users'), 8000);
     const u = url(); u.focus(); u.blur(); await __t.sleep(900);
     const text = await window.aps.invoke('tests.read', { path: ${JSON.stringify(FILE)} });
     return 'first: ' + first.endsWith('/health') + ' | panel took it: ' + !!took + ' | file kept: ' + text.includes('/users');`,
  ),
  step(
    'another-monitor-asks-before-dropping-the-form',
    `await __t.view('Monitors'); await __t.sleep(900);
     const row = (text) => vis('[data-tree-row]').find((e) => e.textContent.trim().startsWith(text));
     await __t.waitFor(() => row('Public APIs health'), 8000);
     const press = async (text) => { const b = [...document.querySelectorAll('button')].find((x) => x.offsetParent && x.textContent.trim() === text); if (!b) return false; await __t.real.click(b); await __t.sleep(700); return true; };
     if (!row('Public APIs health')) return 'NO ROW';
     await __t.real.click(row('Public APIs health')); await __t.sleep(700);
     if (!(await press('Edit'))) return 'NO EDIT';
     const name = () => vis('input[placeholder="e.g. API health"]')[0]; if (!name()) return 'NO FORM';
     setInput(name(), 'Half typed'); await __t.sleep(400);
     const other = () => row('Learn:');
     await __t.real.click(other()); await __t.sleep(700);
     const asked = await press('Cancel');
     const kept = name()?.value === 'Half typed';
     await __t.real.click(other()); await __t.sleep(700);
     await press('Discard changes');
     return 'asked: ' + asked + ' | kept: ' + kept + ' | gone: ' + !name();`,
  ),
];

module.exports = withExpect(steps, {
  'privacy-list-takes-a-new-line': /^new line kept: true \| typed: true$/,
  'discard-puts-the-saved-values-back': /^discarded: true$/,
  'step-panel-takes-an-outside-change': /^first: true \| panel took it: true \| file kept: true$/,
  'another-monitor-asks-before-dropping-the-form': /^asked: true \| kept: true \| gone: true$/,
});
