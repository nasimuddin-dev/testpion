// A monitor paused for a while: Pause ▸ For 1 hour asks why, then the monitor says "paused until <time> (deploy)", its row says
// paused, no run is due, and Resume brings the schedule back at once. The CLI's `monitor pause --for` and `monitor resume` use the
// same two calls (monitor.pause / monitor.resume).
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, step } = require('../lib.cjs');

const steps = [
  step(
    'a-monitor-to-pause',
    `const cols = await window.aps.invoke('col.list');
     const col = cols[0]; if (!col) return 'NO COLLECTION';
     const saved = await window.aps.invoke('monitor.save', { monitor: { name: 'Pause me', collectionId: col.id, everyMinutes: 60, enabled: true } });
     window.__pauseMonitorId = saved.id;
     return 'saved: ' + saved.name;`,
  ),
  step(
    'pause-for-an-hour-asks-why-and-says-until-when',
    `await __t.view('Monitors'); await __t.sleep(900);
     const row = await __t.waitFor(() => [...document.querySelectorAll('aside *, main *')].find((e) => e.children.length === 0 && e.offsetParent && e.textContent.trim() === 'Pause me'), 8000); if (!row) return 'NO ROW';
     await __t.real.click(row); await __t.sleep(800);
     const btn = await __t.waitFor(() => [...document.querySelectorAll('[data-monitor-pause]')].find((b) => b.offsetParent), 5000); if (!btn) return 'NO PAUSE BUTTON';
     await __t.real.click(btn);
     const item = await __t.waitFor(() => [...document.querySelectorAll('[role=menuitem]')].find((m) => m.textContent.trim() === 'For 1 hour'), 4000); if (!item) return 'NO MENU ITEM';
     const labels = [...document.querySelectorAll('[role=menuitem]')].map((m) => m.textContent.trim()).join(' | ');
     await __t.real.click(item);
     const box = await __t.waitFor(() => [...document.querySelectorAll('[role=dialog] input, [role=dialog] textarea')].find((x) => x.offsetParent), 5000); if (!box) return 'NO WHY BOX | menu: ' + labels;
     await __t.real.click(box); await __t.real.type('deploy'); await __t.sleep(200);
     const ok = [...document.querySelectorAll('[role=dialog] button')].find((b) => b.textContent.trim() === 'Pause'); if (!ok) return 'NO PAUSE OK';
     await __t.real.click(ok);
     const sched = await __t.waitFor(() => { const s = document.querySelector('[data-monitor-schedule]'); return s && /paused until/.test(s.textContent) ? s : null; }, 8000); if (!sched) return 'NO PAUSED TEXT: ' + document.querySelector('[data-monitor-schedule]')?.textContent;
     const st = (await window.aps.invoke('monitor.list')).find((m) => m.id === window.__pauseMonitorId);
     const inAnHour = st.pausedUntil && Math.abs(Date.parse(st.pausedUntil) - Date.now() - 3600000) < 120000;
     return 'menu: ' + labels + ' | says: ' + sched.textContent.split('').map((ch) => (ch >= '0' && ch <= '9' ? '#' : ch)).join('').replace(/#+:##( [AP]M)?/, 'HH:MM') + ' | paused: ' + st.paused + ' | due: ' + st.due + ' | enabled: ' + st.enabled + ' | in an hour: ' + inAnHour + ' | resume shown: ' + !![...document.querySelectorAll('[data-monitor-resume]')].find((b) => b.offsetParent);`,
  ),
  // paused for a while it is still enabled: its menus offer Resume, never a "Pause" that would resume it
  step(
    'the-menus-of-a-paused-monitor-say-resume',
    `const row = [...document.querySelectorAll('[data-tree-row]')].find((r) => r.offsetParent && /Pause me/.test(r.textContent)); if (!row) return 'NO ROW';
     await __t.real.rightClick(row);
     const items = await __t.waitFor(() => { const l = [...document.querySelectorAll('[role=menuitem]')].map((m) => m.textContent.trim()); return l.length ? l : null; }, 4000); if (!items) return 'NO MENU';
     const says = items.filter((t) => /^(Pause|Resume)/.test(t)).join(' | ');
     await __t.real.key('Escape'); await __t.sleep(300);
     return 'row menu: ' + says;`,
  ),
  step(
    'resume-brings-the-schedule-back',
    `const btn = await __t.waitFor(() => [...document.querySelectorAll('[data-monitor-resume]')].find((b) => b.offsetParent), 5000); if (!btn) return 'NO RESUME BUTTON';
     await __t.real.click(btn);
     const sched = await __t.waitFor(() => { const s = document.querySelector('[data-monitor-schedule]'); return s && s.textContent.trim() === 'hourly' ? s : null; }, 8000); if (!sched) return 'NOT RESUMED: ' + document.querySelector('[data-monitor-schedule]')?.textContent;
     const st = (await window.aps.invoke('monitor.list')).find((m) => m.id === window.__pauseMonitorId);
     await window.aps.invoke('monitor.delete', { id: window.__pauseMonitorId });
     return 'says: ' + sched.textContent.trim() + ' | paused: ' + st.paused + ' | pausedUntil: ' + st.pausedUntil + ' | pause button back: ' + !!document.querySelector('[data-monitor-pause]');`,
  ),
  // with no monitor open, the right side offers every monitor as a status page (the shared output control: HTML to host, Markdown, JSON)
  step(
    'the-status-page-is-offered',
    `const cols = await window.aps.invoke('col.list');
     const other = await window.aps.invoke('monitor.save', { monitor: { name: 'Status me', collectionId: cols[0].id, everyMinutes: 60, enabled: true } });
     await __t.sleep(900);
     // every open monitor tab closed: the right side is the view's empty state
     for (let i = 0; i < 6; i++) { const x = document.querySelector('[role=tablist][aria-label="Open monitors"] button[aria-label^="Close "]'); if (!x) break; x.click(); await __t.sleep(300); }
     const box = await __t.waitFor(() => document.querySelector('[data-output="monitors.status"]'), 8000);
     const labels = box ? [...box.querySelectorAll('button')].map((b) => b.textContent.trim() || b.getAttribute('aria-label') || '').filter(Boolean).join(' | ') : '';
     await window.aps.invoke('monitor.delete', { id: other.id });
     if (!box) return 'NO STATUS PAGE CONTROL';
     return 'offered: true | buttons: ' + (labels.length > 0) + ' | says: ' + /page to host/.test(box.textContent);`,
  ),
];

module.exports = withExpect(steps, {
  'the-menus-of-a-paused-monitor-say-resume': /^row menu: Resume[^|]*$/,
  'a-monitor-to-pause': /^saved: Pause me$/,
  'pause-for-an-hour-asks-why-and-says-until-when': /^menu: Until I resume it \| For 1 hour \| For 4 hours \| Until tomorrow 09:00 \| says: paused until (?:[A-Z][a-z]{2} ##?, )?HH:MM \(deploy\) \| paused: true \| due: false \| enabled: true \| in an hour: true \| resume shown: true$/,
  'the-status-page-is-offered': /^offered: true \| buttons: true \| says: true$/,
  'resume-brings-the-schedule-back': /^says: hourly \| paused: false \| pausedUntil: undefined \| pause button back: true$/,
});
