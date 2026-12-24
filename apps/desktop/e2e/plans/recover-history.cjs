// A history database that is damaged at the start is set aside, and the message offers Recover: the run whose folder is
// still on disk is listed again. Settings ▸ Storage has the same offer. And a folder of tests that is deleted goes to
// Recently deleted as one entry: Undo brings all of it back.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { withExpect } = require('../lib.cjs');

function prepare(ws) {
  for (const f of ['database.sqlite-wal', 'database.sqlite-shm']) rmSync(join(ws, f), { force: true });
  writeFileSync(join(ws, 'database.sqlite'), 'not a database, only text '.repeat(500));
  mkdirSync(join(ws, 'runs', 'run-kept'), { recursive: true });
  writeFileSync(join(ws, 'runs', 'run-kept', 'summary.json'), JSON.stringify({ schemaVersion: '1.0', runId: 'run-kept', name: 'Kept on disk', startedAt: new Date(Date.now() - 3600_000).toISOString(), durationMs: 12, total: 1, passed: 1, failed: 0, skipped: 0, errors: 0 }));
  mkdirSync(join(ws, 'tests', 'whole', 'deep'), { recursive: true });
  for (const f of ['whole/one.yaml', 'whole/deep/two.yaml']) writeFileSync(join(ws, 'tests', ...f.split('/')), 'name: T\ntype: http\nrequest:\n  method: GET\n  url: https://example.com\n');
}

const steps = [
  [
    'the-message-offers-recover',
    `(async () => {
      const b = await __t.waitFor(() => [...document.querySelectorAll('[data-sonner-toast] button')].find((x) => x.textContent.trim() === 'Recover'), 8000);
      if (!b) return 'NO OFFER: ' + [...document.querySelectorAll('[data-sonner-toast]')].map((x) => x.textContent).join(' | ').slice(0, 200);
      const text = b.closest('[data-sonner-toast]').textContent;
      __t.view('Settings'); await __t.sleep(400);
      const tab = [...document.querySelectorAll('button, [role=tab]')].find((x) => x.textContent.trim() === 'Storage'); await __t.real.click(tab);
      const note = await __t.waitFor(() => document.querySelector('[data-history-aside]'), 5000);
      return 'says damaged: ' + /was damaged/.test(text) + ' | in Storage: ' + (note ? /can still be read/.test(note.textContent) : 'NO NOTE');
    })()`,
  ],
  [
    'recover-brings-the-run-back',
    `(async () => {
      const before = (await window.aps.invoke('runs.list')).items.length;
      const b = [...document.querySelectorAll('[data-history-aside] button')].find((x) => x.textContent.trim() === 'Recover');
      await __t.real.click(b);
      const said = await __t.waitFor(() => [...document.querySelectorAll('[data-sonner-toast]')].find((x) => /Brought back/.test(x.textContent)), 6000);
      const gone = !!(await __t.waitFor(() => !document.querySelector('[data-history-aside]'), 4000));
      const runs = (await window.aps.invoke('runs.list')).items;
      return 'before: ' + before + ' | ' + (said ? said.textContent.trim() : 'NO MESSAGE') + ' | offer gone: ' + gone + ' | run: ' + runs.some((r) => r.name === 'Kept on disk');
    })()`,
    false,
  ],
  [
    'a-folder-of-tests-comes-back-whole',
    `(async () => {
      __t.view('Tests'); await __t.sleep(700);
      const row = await __t.waitFor(() => document.querySelector('[data-node-id="tests:dir:whole"]'), 6000); if (!row) return 'NO FOLDER';
      row.scrollIntoView({ block: 'center' }); await __t.sleep(300);
      await __t.real.rightClick(row);
      const del = await __t.waitFor(() => [...document.querySelectorAll('[role=menuitem]')].find((m) => /^Delete/.test(m.textContent.trim())), 3000); if (!del) return 'NO DELETE';
      await __t.real.click(del);
      const toast = await __t.waitFor(() => [...document.querySelectorAll('[data-sonner-toast]')].find((x) => /Deleted the folder/.test(x.textContent)), 5000); if (!toast) return 'NO MESSAGE';
      const entry = (await window.aps.invoke('trash.list')).map((t) => t.name).join(',');
      const there = !!document.querySelector('[data-node-id="tests:dir:whole"]');
      await __t.real.click([...toast.querySelectorAll('button')].find((b) => /^Undo/.test(b.textContent.trim())));
      const back = !!(await __t.waitFor(() => document.querySelector('[data-node-id="tests:dir:whole"]'), 5000));
      const two = await window.aps.invoke('tests.read', { path: 'whole/deep/two.yaml' }).then((t) => t.startsWith('name: T'), () => false);
      return 'kept: ' + /Recently deleted keeps it/.test(toast.textContent) + ' | entry: ' + entry + ' | gone: ' + !there + ' | back: ' + back + ' | inside: ' + two;
    })()`,
  ],
];

module.exports = withExpect(
  steps,
  {
    'the-message-offers-recover': /^says damaged: true \| in Storage: true$/,
    'recover-brings-the-run-back': /^before: 0 \| .*Brought back 1 run\. The damaged parts could not be read\..* \| offer gone: true \| run: true$/,
    'a-folder-of-tests-comes-back-whole': /^kept: true \| entry: whole\/ \(folder, 2 files\) \| gone: true \| back: true \| inside: true$/,
  },
  { prepare },
);
