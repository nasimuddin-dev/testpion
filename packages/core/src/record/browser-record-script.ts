/**
 * What the browser recorder runs inside every page: it hears what the person does and says it as the actions of a browser
 * step. It runs in a world of its own, so the page's scripts can neither read it nor make up actions; and what is typed
 * into a password or another secret field never leaves the page. Text, because it is sent to the browser.
 */
import { PAGE_SCRIPT } from '../samplers/browser-page-script.js';

export const RECORD_BINDING = 'tpRecord';

export const RECORD_SCRIPT = `(() => {
  // the page and its frames of the same site (a step reaches those); another site's frames are not heard
  try { if (!window.top.document) return; } catch { return; }
  if (globalThis.tpListening) return;
  globalThis.tpListening = true;
  const tp = ${PAGE_SCRIPT};
  ${String.raw`const send = (o) => { try { globalThis.tpRecord(JSON.stringify(o)); } catch { /* the recording ended */ } };
  const CLICKABLE = 'button, a[href], summary, label, input, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=switch], [role=radio], [role=option], [onclick]';
  const SECRET = /pass(word|code|phrase|wort)?|kennwort|contrase|mot de passe|senha|secret|token|api.?key|security (code|answer)|card ?number|cvv|cvc|\bpin\b|one.?time|otp/i;
  const ids = new WeakMap();
  let last = 0;
  const idOf = (e) => { if (!ids.has(e)) ids.set(e, location.href.length + ':' + performance.timeOrigin + ':' + ++last); return ids.get(e); };
  const named = new WeakMap();
  const nameOf = (e) => { if (!named.has(e)) named.set(e, tp.describe(e, 'field')); return named.get(e); };
  // a field that was ever a password field stays one: a "show password" button only changes how it looks
  const passwords = new WeakSet();
  const mark = (e) => { if (e && e.type === 'password') passwords.add(e); };
  const secret = (e) => passwords.has(e) || e.type === 'password' || /password|cc-|one-time-code/i.test(e.getAttribute('autocomplete') || '') || tp.names(e).some((n) => SECRET.test(n));
  const box = (e) => e.matches('input[type=checkbox], input[type=radio]');
  const button = (e) => e.matches('input[type=submit], input[type=button], input[type=reset], input[type=image]');
  const typed = (e) => e.matches('textarea, [contenteditable=""], [contenteditable=true]') || (e.matches('input') && !box(e) && !button(e) && e.type !== 'file');
  const at = (ev) => { const e = ev.composedPath()[0]; return e && e.nodeType === 1 ? e : null; };
  const active = () => { let e = document.activeElement; while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement; return e; };
  const selected = () => String(getSelection()).trim();
  const on = (type, handle) => addEventListener(type, (ev) => { if (ev.isTrusted) { try { handle(ev, at(ev)); } catch { /* a page that breaks the search is not recorded there */ } } }, true);

  addEventListener('focus', (ev) => mark(ev.composedPath()[0]), true);
  addEventListener('mousedown', () => document.querySelectorAll('input[type=password]').forEach(mark), true);
  on('input', (ev, e) => {
    mark(e);
    if (!e || !typed(e)) return;
    const hidden = secret(e);
    send({ a: 'fill', id: idOf(e), field: nameOf(e), secret: hidden, value: hidden ? undefined : String(e.value === undefined ? e.innerText : e.value).slice(0, 5000) });
  });
  on('change', (ev, e) => {
    if (!e) return;
    if (e.tagName === 'SELECT') send({ a: 'select', field: nameOf(e), value: ((e.options[e.selectedIndex] || {}).text || e.value).trim() });
    else if (box(e)) send({ a: e.checked ? 'check' : 'uncheck', field: nameOf(e) });
    else if (e.matches('input[type=file]') && e.files.length) send({ a: 'upload', field: nameOf(e), value: [...e.files].slice(0, 20).map((f) => f.name).join('\n') });
  });
  on('click', (ev, e) => {
    if (!e) return;
    // Enter in a field "clicks" the form's button: the key is what was pressed
    if (ev.detail === 0 && e !== active()) return;
    let hit = e;
    for (const p of ev.composedPath()) if (p.nodeType === 1 && p.matches(CLICKABLE)) { hit = p; break; }
    const file = (x) => !!x && x.matches('input[type=file]');
    if (file(hit) || file(hit.control)) return; // opening the file chooser: the files chosen are the action
    if (box(hit) || hit.tagName === 'SELECT' || hit.tagName === 'OPTION' || hit.tagName === 'BODY' || hit.tagName === 'HTML' || typed(hit)) return;
    if (hit.tagName === 'LABEL' && hit.control && (box(hit.control) || typed(hit.control) || hit.control.tagName === 'SELECT')) return;
    if (selected() && !hit.matches('button, a[href], [role=button]')) return; // text was being selected
    send({ a: 'click', field: tp.describe(hit, 'click') });
  });
  on('keydown', (ev, e) => {
    if (!e || ev.isComposing || ev.repeat) return;
    if (ev.key === 'Escape') send({ a: 'press', value: 'Escape' });
    else if (ev.key === 'Enter' && e.matches('input') && typed(e)) send({ a: 'press', value: 'Enter' });
  });
  // selecting a text of the page says "this must be there": it becomes a waitFor
  on('mouseup', (ev, e) => {
    if (!e || typed(e)) return;
    const text = selected();
    if (text.length >= 3 && text.length <= 80 && text.indexOf('\n') < 0 && text.indexOf('{{') < 0) send({ a: 'expect', value: text });
  });`}
})()`;
