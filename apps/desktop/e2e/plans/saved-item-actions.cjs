// What a saved item's row offers beyond opening it: a load test runs in CI (the dialog opens with it picked), and a prompt
// is saved as a test file.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const step = stepOf(`
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const row = (name) => vis('[role=treeitem]').find((r) => r.textContent.includes(name));
  const menu = async (name, label) => {
    const r = await __t.waitFor(() => row(name), 6000); if (!r) return 'NO ROW ' + name;
    const b = r.getBoundingClientRect(); r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.left + 30, clientY: b.top + 8 }));
    const item = await __t.waitFor(() => vis('[role=menuitem]').find((m) => m.textContent.trim().startsWith(label)), 3000);
    if (!item) return 'NO ' + label + ' IN: ' + vis('[role=menuitem]').map((m) => m.textContent.trim()).join(', ');
    item.click(); await __t.sleep(500); return '';
  };
`);

const steps = [
  step(
    'a-load-test-runs-in-ci',
    `await window.aps.invoke('lib.save', { kind: 'load-tests', library: { folders: [], items: [{ id: 'e2e-lt', name: 'E2E pets load', data: { kind: 'http', method: 'GET', url: 'http://127.0.0.1:3000/pets', vus: 2, duration: 5, thresholds: 'p95<500' } }] } });
     await __t.view('Load'); await __t.sleep(800);
     const bad = await menu('E2E pets load', 'Run in CI'); if (bad) return bad;
     const dialog = await __t.waitFor(() => vis('[role=dialog]').find((d) => /load --saved/.test(d.innerText)), 5000); if (!dialog) return 'NO PIPELINE: ' + vis('[role=dialog]')[0]?.innerText.slice(0, 300);
     const remote = () => /--allow-remote/.test(dialog.innerText);
     const before = remote();
     const t = dialog.querySelector('[data-ci-load-remote]'); if (!t) return 'NO REMOTE TOGGLE';
     (t.matches('button, input') ? t : t.querySelector('button, input') ?? t).click();
     await __t.waitFor(remote, 4000);
     const out = 'picked: ' + dialog.querySelector('select').selectedOptions[0].textContent.trim() + ' | junit: ' + /--junit test-results/.test(dialog.innerText) + ' | another host: ' + before + ' then ' + remote();
     [...dialog.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Close').click();
     return out;`,
  ),
  step(
    'a-prompt-is-saved-as-a-test',
    `await window.aps.invoke('lib.save', { kind: 'ai-prompts', library: { folders: [], items: [{ id: 'e2e-p', name: 'E2E greeting', data: { provider: 'mock', model: 'm', prompt: 'Say hello to {{name}}', input: { name: 'Bo' }, format: 'text', schema: '', expected: '', evaluators: [], compare: [] } }] } });
     await __t.view('AI Lab'); await __t.sleep(600); await __t.tab('Try a Prompt'); await __t.sleep(600);
     const bad = await menu('E2E greeting', 'Save as test'); if (bad) return bad;
     const save = await __t.waitFor(() => vis('[role=dialog] button').find((b) => b.textContent.trim() === 'Save'), 4000); if (!save) return 'NO NAME DIALOG'; save.click();
     const said = await __t.waitFor(() => /Saved tests\\/ai\\/e2e-greeting\\.yaml/.exec(document.body.innerText)?.[0], 5000);
     const file = await window.aps.invoke('tests.read', { path: 'ai/e2e-greeting.yaml' }).then((f) => typeof f === 'string' ? f : f.content ?? f.text ?? JSON.stringify(f));
     return (said ?? 'NOT SAID') + ' | ' + /Say hello to \\{\\{name\\}\\}/.test(file) + ' | ' + /name: Bo/.test(file);`,
  ),
];

module.exports = withExpect(steps, {
  'a-load-test-runs-in-ci': /^picked: Load test: E2E pets load \| junit: true \| another host: false then true$/,
  'a-prompt-is-saved-as-a-test': /^Saved tests\/ai\/e2e-greeting\.yaml \| true \| true$/,
});
