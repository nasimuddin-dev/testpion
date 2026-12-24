// AI completion in the script editors: Alt+\ asks for the text after the cursor (grey), Tab takes it; in the default setting nothing is
// asked while typing; Settings ▸ AI Assistant ▸ Completion in scripts: Off refuses it. Uses the offline demo model (no network, no key).
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { withExpect, stepOf } = require('../lib.cjs');

const prepare = (ws) => {
  const p = join(ws, 'providers.json');
  const c = JSON.parse(readFileSync(p, 'utf8'));
  c.providers.find((x) => x.id === 'demo').headers.find((h) => h.key === 'x-mock-rules').value = JSON.stringify([{ match: 'before', response: 'tp.response.to.have.status(200);' }]);
  writeFileSync(p, JSON.stringify(c, null, 2));
};
const step = stepOf(`
  const editor = () => (window.__monaco?.editor.getEditors() ?? []).find((e) => e.getDomNode()?.offsetParent);
  const ghost = () => [...document.querySelectorAll('main .monaco-editor .ghost-text, main .monaco-editor .ghost-text-decoration')].map((g) => g.textContent).join('').replace(/[^ -~]/g, '');
  const start = async (text) => { const ed = editor(); ed.setValue(text); ed.setPosition(ed.getModel().getPositionAt(text.length)); ed.focus(); await __t.sleep(300); return ed; };
`);

const steps = [
  step(
    'nothing-while-typing',
    `await __t.requests(); await __t.expand('HTTP basics (httpbin)'); await __t.expand('Requests & responses'); await __t.find('POST a JSON body'); await __t.sleep(800); await __t.tab('Scripts'); await __t.sleep(1200);
     if (!editor()) return 'NO EDITOR';
     await start(''); await __t.real.type('tp.response.to.'); await __t.sleep(1800); await __t.real.key('Escape');
     return 'ghost: ' + JSON.stringify(ghost());`,
  ),
  step(
    'alt-backslash-then-tab',
    `const ed = await start('tp.response.to.'); await __t.real.key('\\\\', { alt: true });
     const shown = await __t.waitFor(() => ghost(), 6000); await __t.real.key('Tab'); await __t.sleep(400);
     return 'ghost: ' + shown + ' | taken: ' + ed.getValue();`,
  ),
  step(
    'off-in-settings',
    `const st = await window.aps.invoke('settings.get'); await window.aps.invoke('settings.save', { ...st, ai: { ...(st.ai ?? {}), completion: 'off' } });
     let said = 'completed'; try { await window.aps.invoke('ai.complete', { before: 'tp.' }); } catch (e) { said = String(e.message ?? e); }
     return 'refused: ' + /AI completion is off/.test(said);`,
  ),
];

module.exports = withExpect(
  steps,
  {
    'nothing-while-typing': /^ghost: ""$/,
    'alt-backslash-then-tab': /^ghost: have\.status\(200\); \| taken: tp\.response\.to\.have\.status\(200\);$/,
    'off-in-settings': /^refused: true$/,
  },
  { settings: { assistantProvider: 'demo', assistantModel: 'demo' }, prepare },
);
