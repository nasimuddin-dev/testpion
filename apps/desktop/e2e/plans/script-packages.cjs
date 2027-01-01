// Script packages (Settings of scripts ▸ packages): picked one after the other, each shows its own code; edits that are not
// saved are asked about before another package is opened, and Save writes the package that is shown.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const dlg = () => [...document.querySelectorAll('[role=dialog]')].find((d) => d.textContent.includes('Script packages'));
  const row = (name) => [...dlg().querySelectorAll('button')].find((b) => b.textContent.trim() === name);
  const ed = () => (window.__monaco?.editor.getEditors() ?? []).find((e) => e.getDomNode()?.closest('[role=dialog]'));
  const code = () => __t.waitFor(() => ed()?.getValue() || null, 5000);
  // the question is a dialog of its own, above the packages
  const question = () => [...document.querySelectorAll('[role=alertdialog], [role=dialog]')].find((d) => d !== dlg() && /unsaved changes/.test(d.textContent));
  const answer = async (label) => { [...question().querySelectorAll('button')].find((b) => b.textContent.trim() === label).click(); await __t.sleep(600); };
`;
const step = stepOf(H);

const steps = [
  step(
    'each-package-shows-its-own-code',
    `for (const n of ['e2e-a', 'e2e-b']) await window.aps.invoke('packages.save', { name: n, code: 'module.exports = "' + n + '";' });
     await __t.requests(); await __t.expand('HTTP basics (httpbin)'); await __t.expand('Requests & responses');
     const r = [...document.querySelectorAll('aside [data-tree-row]')].find((b) => b.offsetParent && b.textContent.trim().endsWith('POST a JSON body')); if (!r) return 'NO ROW';
     r.click(); await __t.sleep(1200);
     [...document.querySelectorAll('main [role=tab]')].find((t) => t.offsetParent && t.textContent.trim().startsWith('Scripts'))?.click(); await __t.sleep(900);
     [...document.querySelectorAll('main button')].find((b) => b.offsetParent && b.textContent.trim() === 'Packages…')?.click();
     if (!(await __t.waitFor(() => dlg() && row('e2e-b'), 6000))) return 'NO DIALOG';
     // one right after the other: the second one's code is what stays
     row('e2e-a').click(); row('e2e-b').click(); await __t.sleep(1200);
     const b = await code(); row('e2e-a').click(); await __t.sleep(1200);
     return 'b: ' + b + ' | a: ' + (await code());`,
  ),
  step(
    'unsaved-edits-are-asked-about',
    `ed().setValue('module.exports = "edited";'); await __t.sleep(400);
     row('e2e-b').click();
     if (!(await __t.waitFor(question, 4000))) return 'NOT ASKED';
     await answer('Cancel'); const kept = await code();
     row('e2e-b').click(); await __t.waitFor(question, 4000); await answer('Discard changes'); await __t.sleep(600);
     const now = await code();
     const file = await window.aps.invoke('packages.get', { name: 'e2e-a' });
     return 'kept: ' + kept + ' | then: ' + now + ' | the file: ' + file;`,
  ),
  step(
    'save-writes-the-one-shown',
    `ed().setValue('module.exports = "b2";'); await __t.sleep(400);
     [...dlg().querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save*')?.click(); await __t.sleep(900);
     const files = [await window.aps.invoke('packages.get', { name: 'e2e-a' }), await window.aps.invoke('packages.get', { name: 'e2e-b' })];
     await __t.esc(); await __t.sleep(400);
     const closed = !dlg();
     for (const n of ['e2e-a', 'e2e-b']) await window.aps.invoke('packages.delete', { name: n });
     return files.join(' ') + ' | closed without a question: ' + closed;`,
  ),
];

module.exports = withExpect(steps, {
  'each-package-shows-its-own-code': 'b: module.exports = "e2e-b"; | a: module.exports = "e2e-a";',
  'unsaved-edits-are-asked-about': 'kept: module.exports = "edited"; | then: module.exports = "e2e-b"; | the file: module.exports = "e2e-a";',
  'save-writes-the-one-shown': 'module.exports = "e2e-a"; module.exports = "b2"; | closed without a question: true',
});
