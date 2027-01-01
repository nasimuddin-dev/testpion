// Answers that come in an unexpected order: the greeting a WebSocket server sends the moment a client connects is in the
// tab's message list, as are all of several quick ones; the History list scrolled to its end has every entry once, and the
// filter typed last decides what is listed.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const btnOf = (label) => vis('main button').find((b) => b.textContent.trim() === label && b.getAttribute('role') !== 'tab');
  const setInput = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
`;
const step = stepOf(H);

const steps = [
  step(
    'a-greeting-is-listed',
    `const m = await window.aps.invoke('mock.ws.start', { text: 'onConnect: [hello-one, hello-two]' + String.fromCharCode(10) + 'echo: true' });
     await __t.newTab('WebSocket'); await __t.sleep(500);
     const url = vis('main input[placeholder^="wss://example.com"], main [contenteditable][data-placeholder^="wss://example.com"]')[0] ?? vis('main input')[0];
     if (!url) return 'NO ADDRESS FIELD';
     setInput(url, m.url); await __t.sleep(300);
     for (let i = 0; i < 3; i++) {
       btnOf('Connect')?.click();
       await __t.waitFor(() => btnOf('Disconnect'), 8000);
       await __t.sleep(500);
       btnOf('Disconnect')?.click();
       await __t.waitFor(() => btnOf('Connect'), 8000);
     }
     const rows = vis('main button').map((b) => b.textContent);
     await window.aps.invoke('mock.ws.stop', {});
     return 'one: ' + rows.filter((t) => /hello-one/.test(t)).length + ' | two: ' + rows.filter((t) => /hello-two/.test(t)).length;`,
  ),
  step(
    'history-lists-each-entry-once',
    `await window.aps.invoke('history.clear', {});
     const send = (i) => window.aps.invoke('http.send', { id: 'la' + i, request: { headers: [], method: 'GET', url: 'http://127.0.0.1:4010/health?n=' + i } }).catch(() => undefined);
     for (let i = 0; i < 260; i += 20) await Promise.all(Array.from({ length: 20 }, (_, k) => send(i + k)));
     await __t.view('History'); await __t.sleep(800);
     const list = vis('[data-output="history"] [role=tree]')[0]; if (!list) return 'NO LIST';
     const scroller = [list, ...list.querySelectorAll('*'), list.parentElement].find((x) => x.scrollHeight > x.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(x).overflowY)); if (!scroller) return 'NO SCROLLER';
     const bottom = () => { scroller.scrollTop = scroller.scrollHeight; scroller.dispatchEvent(new Event('scroll')); };
     bottom(); await __t.sleep(700); bottom(); await __t.sleep(700);
     // (drawn again at the end while nothing is left to read)
     const loaded = /of the (\\d+) loaded/.exec(document.querySelector('[data-output="history"]').textContent)?.[1];
     const total = (await window.aps.invoke('history.list', { limit: 1 })).total;
     return 'loaded all once: ' + (Number(loaded) === total) + ' | more than a page: ' + (total > 200);`,
  ),
  step(
    'the-filter-typed-last-counts',
    `const field = vis('[data-output="history"] input[aria-label="Search history"]')[0]; if (!field) return 'NO FIELD';
     for (const v of ['n=1', 'n=12', 'n=123']) { setInput(field, v); await __t.sleep(210); }
     const text = await __t.waitFor(() => { const r = vis('[data-output="history"] [data-tree-row]'); return r.length === 1 ? r[0].textContent : null; }, 5000);
     const out = 'only: ' + /n=123/.test(text ?? '');
     setInput(field, ''); await __t.sleep(400);
     await window.aps.invoke('history.clear', {});
     return out;`,
  ),
];

module.exports = withExpect(steps, {
  'a-greeting-is-listed': /^one: 3 \| two: 3$/,
  'history-lists-each-entry-once': /^loaded all once: true \| more than a page: true$/,
  'the-filter-typed-last-counts': /^only: true$/,
});
