/**
 * Helpers for e2e plans (files in e2e/plans). A plan is an array of steps [name, code, shot?, expect?, options?];
 * `withExpect` adds the expectations by step name, and `prepare` / `after` (runs when the plan is over, in the runner) / `env` / `settings` (merged into the app's settings,
 * e.g. the AI assistant's provider) / `allowErrors` (steps whose console errors are expected, e.g. a step that throws on purpose).
 */
function withExpect(steps, expect = {}, extra = {}) {
  const names = new Set(steps.map((s) => s[0]));
  for (const k of Object.keys(expect)) if (!names.has(k)) throw new Error(`expectation for unknown step "${k}"`);
  const out = steps.map(([name, code, shot = true]) => [name, code, shot, expect[name], { allowErrors: (extra.allowErrors ?? []).includes(name) }]);
  if (extra.prepare) out.prepare = extra.prepare;
  if (extra.after) out.after = extra.after;
  if (extra.env) out.env = extra.env;
  if (extra.settings) out.settings = extra.settings;
  return out;
}

/** All numbers in a result such as "per keystroke ms: 29,44,49": each must be under `max`. */
const allUnder = (label, max) => (r) => {
  const m = new RegExp(`${label}[^\\d]*([\\d,]+)`).exec(r);
  if (!m) return `no "${label}" in the result`;
  const bad = m[1]
    .split(',')
    .filter(Boolean)
    .map(Number)
    .filter((n) => n >= max);
  return bad.length ? `${label} ${bad.join(', ')} ≥ ${max}` : true;
};

/* ------------------------------------------------------------------ code the page runs (renderer steps) */

/**
 * Prepended to a renderer step by `step()`: the visible elements of a selector, a visible button or tab by its text,
 * a short one-line rendering of a text (`short` characters by default), and a paint (two frames).
 */
const dom = ({ short = 300 } = {}) => `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const button = (label) => vis('main button').find((b) => b.textContent.trim() === label && b.getAttribute('role') !== 'tab');
  const tab = (name) => { const all = vis('main [role=tab]').filter((t) => t.textContent.trim().startsWith(name)); return all.find((t) => !t.closest('[aria-label="AI Quality"], [aria-label="RAG"]')) ?? all[0]; };
  const short = (s, n = ${short}) => String(s ?? '').replace(/\\s+/g, ' ').trim().slice(0, n);
  const painted = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const ms = (t0) => Math.round(performance.now() - t0);
`;
const DOM = dom();
/** A renderer step: `body` runs in the page with the DOM helpers in scope; `extra` adds a plan's own helpers. */
const step = (name, body, shot, { extra = '', ...opts } = {}) => [name, `(async () => { ${dom(opts)} ${extra} ${body} })()`, shot];
/** `step` with fixed options, for a plan that wants its own helpers or a different `short` length in every step. */
const stepWith = (opts) => (name, body, shot) => step(name, body, shot, opts);
/** A step builder for a plan that keeps its helpers in one string `H`: `const step = stepOf(H);` (the helpers are defined in the page before the body). */
const stepOf = (H) => (name, body) => [name, `(async () => { ${H} ${body} })()`];

/** The Debugger's captured exchanges, oldest first (the list call answers an array). */
// every exchange of the session (the RPC pages to the newest 200 by default)
const EXCHANGES = `await window.aps.invoke('debug.exchanges', { limit: 0 })`;
/** Waits until the Debugger is running (`true`) or stopped (`false`) and returns its status. */
const waitRunning = (running, timeoutMs = 10000) => `await __t.waitFor(async () => { const s = await window.aps.invoke('debug.status'); return !!s.running === ${running} ? s : null; }, ${timeoutMs})`;

/* ------------------------------------------------------------------ code outside the page ("main:" steps) */

/**
 * A command run outside the app's event loop, as another program would (the Debugger's proxy serves from the main
 * process: a synchronous child would deadlock it); its stdout, or "failed: …".
 */
const run = (file, args) =>
  `await new Promise((resolve) => require('child_process').execFile(${JSON.stringify(file)}, ${JSON.stringify(args)}, { encoding: 'utf8', timeout: 60000, windowsHide: true }, (err, stdout, stderr) => resolve(err && !stdout ? 'failed: ' + (stderr || err.message).trim() : String(stdout).trim())))`;
const curl = (args) => run('curl.exe', args);
const powershell = (script) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script + '; exit 0']);
/** Processes whose command line matches (never this PowerShell itself), counted and stopped: windows a step opened. */
const closeByCommandLine = (like, label, excludeNames = []) =>
  powershell(
    `$ps = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.Name -ne 'powershell.exe' ${excludeNames.map((n) => `-and $_.Name -ne '${n}'`).join(' ')} -and $_.CommandLine -like '${like}' }; $n = ($ps | Measure-Object).Count; $ps | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }; "${label}: $n (closed)"`,
  );
/** The app's main process memory, after a garbage collection when asked (what is retained, not what awaits the collector). */
const mainMemory = (label, gc = false) =>
  `main: ${gc ? "const v8 = require('v8'); v8.setFlagsFromString('--expose_gc'); require('vm').runInNewContext('gc')(); require('vm').runInNewContext('gc')(); " : ''}const m = process.memoryUsage(); return '${label}: rss MB ' + Math.round(m.rss / 1048576) + ' | heap MB ' + Math.round(m.heapUsed / 1048576);`;

/**
 * Opens Recently deleted the way a user does (real input): the Collections sidebar's Recently deleted button. Defines
 * `openRecentlyDeleted()` in a renderer step: the dialog element, or a string saying what was missing.
 */
const OPEN_RECENTLY_DELETED = `
  const openRecentlyDeleted = async () => {
    await __t.requests();
    const open = await __t.waitFor(() => [...document.querySelectorAll('aside[aria-label="Collections explorer"] button[aria-label="Recently deleted"]')].find((x) => x.offsetParent), 3000);
    if (!open) return 'NO RECENTLY DELETED BUTTON';
    await __t.real.click(open);
    return (await __t.waitFor(() => [...document.querySelectorAll('[role=dialog]')].find((x) => /Recently deleted/.test(x.textContent)), 3000)) ?? 'NO DIALOG';
  };
`;

/* ------------------------------------------------------------------ content that is cut off */

/**
 * What a window hides without a way to reach it (page code; plans cut-off-content and cut-off-editors): `cutOff()` lists text and
 * controls past the edge of a box that hides and does not scroll; `whole(name)` does it for the view on screen and each of its tabs
 * (not the strip of open documents), with every closed section opened.
 */
const CUT_OFF = `
  const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const main = () => document.querySelector('main');
  const btn = (text, root = main()) => vis('button', root).find((b) => b.textContent.trim() === text);
  const scrolls = (s, axis) => /auto|scroll/.test(axis === 'y' ? s.overflowY : s.overflowX);
  const hides = (s, axis) => /hidden|clip/.test(axis === 'y' ? s.overflowY : s.overflowX);
  // (an editor and a canvas scroll by themselves; one line that ends in … has its whole text in its title or its details)
  const OWN = '.monaco-editor, canvas, svg, .xterm, .react-flow, [data-sonner-toaster], .sr-only, [aria-hidden="true"], [inert]';
  const short = (el) => (el.getAttribute('aria-label') || el.textContent || el.placeholder || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 40);
  /** Text and controls that end past a hiding box, with nothing between them and the box that scrolls. */
  const cutOff = (root = document.body) => {
    const out = [];
    for (const el of root.querySelectorAll('button, input, select, textarea, a[href], [role=tab], p, li, h1, h2, h3, td, label, pre, span')) {
      if (!el.getClientRects().length || !el.checkVisibility() || el.closest(OWN)) continue;
      const control = el.matches('button, input, select, textarea, a[href], [role=tab]');
      if (!control && !(el.childElementCount === 0 && el.textContent.trim())) continue;
      const st = getComputedStyle(el);
      if (st.visibility === 'hidden' || st.opacity === '0' || st.pointerEvents === 'none') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      for (const axis of control ? ['y', 'x'] : ['y']) {
        let p = el.parentElement;
        for (; p && p !== document.documentElement; p = p.parentElement) {
          const s = getComputedStyle(p);
          if (s.position === 'fixed' && !hides(s, axis)) break;
          if (scrolls(s, axis)) break;
          if (!hides(s, axis)) continue;
          if (s.webkitLineClamp !== 'none' && s.webkitLineClamp) break;
          const b = p.getBoundingClientRect();
          if (b.width < 2 || b.height < 2) break; // a closed panel
          const past = axis === 'y' ? r.bottom - b.bottom : r.right - b.right;
          const size = axis === 'y' ? r.height : r.width;
          if (past > Math.min(8, size / 2)) { out.push((axis === 'y' ? 'below ' : 'right ') + Math.round(past) + 'px: ' + el.tagName.toLowerCase() + ' "' + short(el) + '" in ' + p.tagName.toLowerCase() + '.' + String(p.className).slice(0, 60)); break; }
        }
      }
    }
    return [...new Set(out)];
  };
  const said = (where, f) => (f.length ? where + ' (' + f.length + '): ' + f.slice(0, 4).join(' ; ') : '');
  /** The view as it is, then each tab of it (and each tab of that tab), opened one after another. */
  const walk = async (where, depth = 2, done = new Set()) => {
    for (const d of vis('details:not([open])', main())) d.open = true; // what a click on it shows
    await __t.sleep(60);
    const out = [said(where, cutOff())];
    const lists = () => vis('[role=tablist]', main()).filter((t) => !t.className.includes('items-end'));
    if (depth) for (const l of lists().map((t) => t.getAttribute('aria-label') + '|' + [...t.querySelectorAll('[role=tab]')].map((x) => x.textContent.replace(/\\d+/g, '').trim()).join(','))) {
      if (done.has(l)) continue; done.add(l);
      const find = () => lists().find((t) => l === t.getAttribute('aria-label') + '|' + [...t.querySelectorAll('[role=tab]')].map((x) => x.textContent.replace(/\\d+/g, '').trim()).join(','));
      const n = find()?.querySelectorAll('[role=tab]').length ?? 0;
      for (let i = 0; i < n; i++) {
        const t = find()?.querySelectorAll('[role=tab]')[i]; if (!t || !t.getClientRects().length || t.hasAttribute('data-overflow')) continue;
        const name = t.textContent.replace(/\\s+/g, ' ').trim();
        t.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); t.click(); await __t.sleep(280);
        out.push(...(await walk(where + ' ▸ ' + name, depth - 1, done)));
      }
    }
    return out.filter(Boolean);
  };
  const whole = async (where) => { await __t.sleep(400); const f = await walk(where); return f.length ? f.length + ' | ' + f.join(' || ') : 'ok'; };
`;
/** A step's code that sizes the window (the smallest the app allows is 960 x 600). */
const windowSize = (w, h) => `main:const { BrowserWindow } = require('electron'); const w = BrowserWindow.getAllWindows()[0]; w.setContentSize(${w}, ${h}); await new Promise((r) => setTimeout(r, 900)); return 'sized';`;

/* ------------------------------------------------------------------ RAG plans */

/** The Monaco editor inside the element `sel` matches (page code, an expression). */
const EDITOR_IN = (sel) => `(window.__monaco?.editor.getEditors() ?? []).find((e) => e.getDomNode()?.closest(${JSON.stringify(sel)}))`;
/** Chooses the option of a <select> (the expression `el`) whose text starts with `text` (page code, for a step body). */
const setSelect = (el, text) => `{ const sel = ${el}; const opt = [...sel.options].find((o) => o.textContent.trim().startsWith(${JSON.stringify(text)})); if (!opt) return 'NO OPTION ${text}'; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, opt.value); sel.dispatchEvent(new Event('change', { bubbles: true })); }`;

/**
 * Starts the example RAG server (examples/servers/rag-server.mjs) once per runner under `key` (the retry of a plan finds it
 * up); one already up on the port belongs to another runner.
 */
async function ensureRagServer(key, port, grpcPort) {
  if (globalThis[key]) return;
  try {
    const { resolve } = require('node:path');
    const { pathToFileURL } = require('node:url');
    const m = await import(pathToFileURL(resolve(__dirname, '..', '..', '..', 'examples', 'servers', 'rag-server.mjs')).href);
    globalThis[key] = await m.startRagServer({ port, grpcPort });
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
  }
}

module.exports = {
  CUT_OFF,
  windowSize, withExpect, allUnder, DOM, step, stepWith, stepOf, EXCHANGES, waitRunning, run, curl, powershell, closeByCommandLine, mainMemory, OPEN_RECENTLY_DELETED, EDITOR_IN, setSelect, ensureRagServer };
