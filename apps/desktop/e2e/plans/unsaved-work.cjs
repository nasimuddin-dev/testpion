// Unsaved work is not dropped without a question (review 2026-12-17): an edited test file survives a tour through other
// views, "Close tab" (File menu, Ctrl+W, the palette) acts on the tab on screen — a test file, a GraphQL tab — and asks
// with the one "Unsaved changes" dialog; an environment tab with edits asks on its ✕ too.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const fileTabs = () => vis('main [role=tab][data-tab-id^="file:"]');
  const fileState = () => fileTabs().map((t) => (t.getAttribute('aria-selected') === 'true' ? '*' : '') + t.textContent.trim()).join(' / ');
  const requestTabs = () => vis('[role=tablist][aria-label="Open requests"] [role=tab]');
  const openRow = async (name) => { const r = vis('[data-tree-row]').find((b) => b.textContent.trim().endsWith(name)); if (!r) return false; r.click(); await __t.sleep(900); return true; };
  const editor = () => window.__monaco?.editor.getEditors().find((e) => e.getDomNode()?.getClientRects().length);
  const typeAtTop = async (text) => { const ed = editor(); if (!ed) return false; ed.executeEdits('e2e', [{ range: new window.__monaco.Range(1, 1, 1, 1), text }]); await __t.sleep(400); return true; };
  const dialog = () => vis('[role=dialog], [role=alertdialog]').find((d) => /Unsaved changes/.test(d.textContent));
  const answer = async (label) => { const d = await __t.waitFor(() => dialog(), 3000); if (!d) return 'NO DIALOG'; const text = d.textContent.replace(/\\s+/g, ' ').trim(); [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === label)?.click(); await __t.sleep(700); return text; };
  // a command of the palette, by its name (the same function as File ▸ Close Tab and Ctrl+W: lib/tab-commands.ts)
  const palette = async (text) => { await __t.esc(); await __t.sleep(200); await __t.real.key('k', { ctrl: true }); await __t.waitFor(() => document.querySelector('[role=dialog] input[placeholder]'), 3000); await __t.real.type(text); await __t.sleep(500); await __t.real.key('Enter'); await __t.sleep(700); };
`;
const step = stepOf(H);

const steps = [
  step(
    'edit-a-test-file',
    `await __t.view('Tests'); await __t.sleep(1000);
     for (const f of ['httpbin.yaml', 'countries.yaml']) if (!(await openRow(f))) return 'NO ROW ' + f;
     if (!(await typeAtTop('# typed and not saved\\n'))) return 'NO EDITOR';
     return fileState() + ' | typed: ' + editor().getValue().startsWith('# typed and not saved');`,
  ),
  // more views than the app keeps mounted: the Tests view stays, with what was typed (it was only in that view's memory)
  step(
    'the-edit-survives-other-views',
    `for (const v of ['History', 'Traces', 'Monitors', 'Load', 'Evaluations', 'Environments']) { await __t.view(v); await __t.sleep(500); }
     await __t.view('Tests'); await __t.sleep(900);
     return fileState() + ' | typed: ' + !!editor()?.getValue().startsWith('# typed and not saved');`,
  ),
  // Close tab on the Tests view is about the test file on screen: it asks, and Cancel keeps the tab and the text
  step(
    'close-tab-asks-on-the-tests-view',
    `const http = requestTabs().length;
     await palette('Close tab');
     const asked = await answer('Cancel');
     return asked.slice(0, 80) + ' | ' + fileState() + ' | typed: ' + !!editor()?.getValue().startsWith('# typed and not saved') + ' | http tabs unchanged: ' + (requestTabs().length === http);`,
  ),
  step('discard-closes-it', `await palette('Close tab'); const asked = await answer('Discard changes'); return (asked === 'NO DIALOG' ? asked : 'asked') + ' | ' + fileState();`),
  // a file without edits closes at once
  step('a-clean-file-closes-without-a-question', `await palette('Close tab'); await __t.sleep(400); return 'dialog: ' + !!dialog() + ' | files: ' + fileTabs().length;`),
  // on a GraphQL tab, Close tab closes that tab — not an HTTP tab the person is not looking at
  step(
    'close-tab-on-a-graphql-tab',
    `await __t.requests();
     for (const f of ['HTTP basics', 'Requests & responses', 'GraphQL (public']) await __t.expand(f);
     for (const n of ['Custom headers', 'Country by code']) { const r = await __t.find(n); if (r !== 'ok') return 'NO ROW ' + n + ' ' + r; }
     const before = requestTabs().map((t) => t.textContent.trim());
     await palette('Close tab'); await __t.sleep(500);
     const after = requestTabs().map((t) => t.textContent.trim());
     return 'closed: ' + before.filter((t) => !after.includes(t)).join(',') + ' | left: ' + after.length + ' of ' + before.length;`,
  ),
  // an environment with a changed value: its ✕ asks; Cancel keeps the tab, Discard closes it
  step(
    'environment-tab-asks',
    `await __t.view('Environments'); await __t.sleep(900);
     const row = vis('[data-tree-row]')[0]; if (!row) return 'NO ROW';
     await __t.real.dblclick(row); await __t.sleep(800);
     const input = vis('main input').find((i) => !i.readOnly && i.type !== 'checkbox' && i.type !== 'password' && i.value && !/filter|search/i.test(i.placeholder + (i.getAttribute('aria-label') ?? '')));
     if (!input) return 'NO INPUT';
     Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, input.value + '-edited'); input.dispatchEvent(new Event('input', { bubbles: true })); await __t.sleep(500);
     const strip = () => vis('[role=tablist][aria-label="Open environments"] [role=tab]');
     const close = async () => { const t = strip()[0]; await __t.real.move(t); await __t.sleep(150); await __t.real.click(t.querySelector('button[aria-label^="Close "]')); };
     await close(); const kept = await answer('Cancel'); const afterCancel = strip().length;
     await close(); await answer('Discard changes');
     return (kept === 'NO DIALOG' ? kept : 'asked') + ' | after Cancel: ' + afterCancel + ' | after Discard: ' + strip().length;`,
  ),
];

module.exports = withExpect(steps, {
  'edit-a-test-file': /countries\.yaml \| typed: true$/,
  'the-edit-survives-other-views': /\*[A-Z]*countries\.yaml \| typed: true$/,
  'close-tab-asks-on-the-tests-view': /^Unsaved changes.*tests\/.*countries\.yaml.*has unsaved changes.* \| .*\*[A-Z]*countries\.yaml \| typed: true \| http tabs unchanged: true$/,
  'discard-closes-it': /^asked \| \*[A-Z]*httpbin\.yaml$/,
  'a-clean-file-closes-without-a-question': /^dialog: false \| files: 0$/,
  'close-tab-on-a-graphql-tab': /^closed: [A-Z]*Country by code \| left: \d+ of \d+$/,
  'environment-tab-asks': /^asked \| after Cancel: 1 \| after Discard: 0$/,
});
