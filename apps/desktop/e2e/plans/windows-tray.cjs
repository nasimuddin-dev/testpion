// A second window and closing to the icon beside the clock: "Open in a new window" in a workspace's menu opens that
// workspace beside the main one, with a session of its own (what one runs is not in the other's list of
// running things); the same workspace is not opened twice; with "Keep running when I close the window" on, closing the
// main window hides it, and its mock server goes on.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect } = require('../lib.cjs');

const inWindows = (body) => `main:
  const { BrowserWindow } = require('electron');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, ms = 15000) => { const end = Date.now() + ms; for (;;) { try { const v = await f(); if (v) return v; } catch { /* the page is loading */ } if (Date.now() > end) return null; await sleep(150); } };
  const all = () => BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
  const js = (w, code) => w.webContents.executeJavaScript(code);
  ${body}`;

const steps = [
  [
    'open-in-a-new-window',
    `(async () => {
      const here = await window.aps.invoke('ws.current');
      await window.aps.invoke('ws.create', { name: 'Side by side' });
      await window.aps.invoke('ws.open', { ref: here.path });
      await __t.sleep(600);
      await __t.real.click(document.querySelector('button[title^="Switch workspace"]'));
      const row = await __t.waitFor(() => [...document.querySelectorAll('[aria-label="Workspaces"] [role=listitem]')].find((r) => r.textContent.includes('Side by side')), 5000);
      if (!row) return 'NO ROW';
      await __t.real.rightClick(row);
      const item = await __t.waitFor(() => [...document.querySelectorAll('[role=menuitem]')].find((m) => m.textContent.trim() === 'Open in a new window'), 4000);
      if (!item) return 'NO ITEM';
      await __t.real.click(item);
      return 'asked';
    })()`,
    false,
  ],
  [
    'two-windows',
    inWindows(`
      const two = await until(() => all().length === 2 && all());
      if (!two) return 'windows: ' + all().length;
      const name = (w) => js(w, "window.aps.invoke('ws.current').then((c) => c.name)");
      const second = await until(async () => (await name(two[1])) === 'Side by side' && 'Side by side');
      const title = await until(async () => /^Side by side - TestPion$/.test(two[1].getTitle()) && 'titled');
      const first = await name(two[0]);
      const again = await js(two[0], "window.aps.invoke('ws.list').then((l) => window.aps.invoke('app.openWindow', { ref: l.find((w) => w.name === 'Side by side').path }))");
      const refused = await js(two[0], "window.aps.invoke('ws.list').then((l) => window.aps.invoke('ws.open', { ref: l.find((w) => w.name === 'Side by side').path })).then(() => 'OPENED', (e) => /another window/.test(e.message) ? 'refused' : e.message)");
      return ['second: ' + second, title, 'first differs: ' + (first !== second), 'opened again: ' + again.opened, 'windows: ' + all().length, refused].join(' | ');`),
    false,
  ],
  [
    'each-its-own-session',
    inWindows(`
      const [a, b] = all();
      const run = (w) => js(w, "window.aps.invoke('app.running').then((r) => r.map((i) => i.kind).join(','))");
      await js(b, "window.aps.invoke('col.save', { schemaVersion: '1.0', id: 'w2', name: 'W2', version: 0, variables: [], updatedAt: '', items: [] }).then(() => window.aps.invoke('mock.start', { collectionId: 'w2', port: 0 }))");
      const second = await run(b); const first = await run(a);
      b.close();
      const left = await until(() => all().length === 1 && 'one window left');
      return 'second runs: ' + second + ' | first has a mock: ' + first.includes('mock') + ' | ' + left;`),
    false,
  ],
  [
    'the-setting',
    `(async () => {
      __t.view('Settings'); await __t.sleep(500);
      const t = await __t.waitFor(() => [...document.querySelectorAll('label')].find((l) => /^Keep running when I close the window/.test(l.textContent.trim())), 5000);
      if (!t) return 'NO SETTING';
      await __t.real.click(t.querySelector('input, button, [role=switch]') ?? t); await __t.sleep(200);
      const save = [...document.querySelectorAll('button')].find((b) => /^Save/.test(b.textContent.trim()) && !b.disabled); if (!save) return 'NO SAVE';
      await __t.real.click(save); await __t.sleep(600);
      return 'keepInTray: ' + (await window.aps.invoke('settings.get')).keepInTray;
    })()`,
  ],
  [
    'closing-hides-it',
    inWindows(`
      const [w] = all();
      await js(w, "window.aps.invoke('col.list').then((l) => window.aps.invoke('mock.start', { collectionId: l.find((c) => !c.problem).id, port: 0 }))");
      const was = w.isVisible();
      w.close(); await sleep(800);
      const gone = w.isDestroyed(); if (gone) return 'THE WINDOW ENDED';
      const running = await js(w, "window.aps.invoke('app.running').then((r) => r.map((i) => i.kind).join(','))");
      const hidden = !w.isVisible();
      if (was) w.show();
      return 'hidden: ' + hidden + ' | still runs: ' + running;`),
    false,
  ],
  [
    'offered-versions',
    `(async () => {
      const about = await __t.waitFor(() => [...document.querySelectorAll('button, [role=tab]')].find((b) => b.textContent.trim() === 'About'), 3000); if (!about) return 'NO TAB';
      await __t.real.click(about); await __t.sleep(400);
      const field = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => /beta/.test(o.textContent)));
      return 'choice: ' + (field ? [...field.options].map((o) => o.textContent).join(' / ') : 'NONE') + ' | way back: ' + /Go back to an earlier version/.test(document.body.innerText);
    })()`,
  ],
];

module.exports = withExpect(steps, {
  'open-in-a-new-window': /^asked$/,
  'two-windows': /^second: Side by side \| titled \| first differs: true \| opened again: false \| windows: 2 \| refused$/,
  'each-its-own-session': /^second runs: mock \| first has a mock: false \| one window left$/,
  'the-setting': /^keepInTray: true$/,
  'closing-hides-it': /^hidden: true \| still runs: .*mock/,
  'offered-versions': /^choice: Finished versions \/ Test versions too \(beta\) \| way back: true$/,
});
