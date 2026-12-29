// The Headers tab lists the headers TestPion adds and leaves out the ones without a tick; selected text of an answer
// goes to a variable with a line in the test script that finds it again.
const { withExpect, step } = require('../lib.cjs');

const H = `
  const setVal = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  const tabIn = async (list, name) => { [...document.querySelectorAll('[role=tablist][aria-label="' + list + '"] [role=tab]')].find((t) => t.textContent.trim().startsWith(name))?.click(); await __t.sleep(300); };
  const rows = () => vis('main [data-automatic-header]').map((r) => r.dataset.automaticHeader + '=' + r.dataset.state).join(' ');
  const tick = async (name) => { vis('main input[aria-label="Send ' + name + '"]')[0]?.click(); await __t.sleep(200); };
  const send = async () => { vis('main button').find((b) => b.textContent.trim() === 'Send')?.click(); await __t.sleep(1500); await tabIn('Response', 'Body'); };
  const bodyMode = async (name) => { vis('main [aria-label="Body view"] button, main [aria-label="Body view"] [role=radio]').find((b) => b.textContent.trim() === name)?.click(); await __t.sleep(400); };
  const selectIn = (root, text) => {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const i = n.data.indexOf(text); if (i < 0) continue;
      const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + text.length);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      const b = r.getBoundingClientRect();
      n.parentElement.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.left + 2, clientY: b.top + 2 }));
      return true;
    }
    return false;
  };
  const saveSelected = async (name) => {
    const items = await __t.waitFor(() => vis('[role=menuitem]').length ? vis('[role=menuitem]') : undefined, 3000); if (!items) return 'NO MENU';
    const labels = items.map((m) => m.textContent.trim()).join(' | ');
    items.find((m) => m.textContent.includes('Save to variable'))?.click();
    const input = await __t.waitFor(() => vis('[role=dialog] input')[0], 3000); if (!input) return 'NO DIALOG';
    const proposed = input.value;
    setVal(input, name); await __t.sleep(100);
    vis('[role=dialog] button').find((b) => b.textContent.trim() === 'Save')?.click(); await __t.sleep(600);
    return labels + ' | proposed ' + proposed;
  };
`;
const s = (name, body) => step(name, body, true, { extra: H });

const steps = [
  s(
    'lists-them',
    `await __t.newTab('HTTP request');
     const u = vis('main input[aria-label="Request URL"]')[0]; if (!u) return 'NO URL';
     setVal(u, 'http://127.0.0.1:4010/echo?order=no-4711-x'); await __t.sleep(300);
     await tabIn('Request', 'Headers');
     const ua = vis('main [data-automatic-header="User-Agent"]')[0];
     return rows() + ' | ' + ua?.querySelectorAll('td')[2].textContent.replace(/\\d+\\.\\d+\\.\\d+/, 'V') + ' | host fixed: ' + vis('main input[aria-label="Send Host"]')[0]?.disabled;`,
  ),
  s('leaves-out', `await tick('User-Agent'); await tick('Accept-Language'); return rows();`),
  s(
    'is-not-sent',
    `await send(); const pane = await __t.waitFor(() => vis('main [data-output="response.body"]')[0], 5000); if (!pane) return 'NO BODY';
     await bodyMode('Raw'); const t = vis('main [data-output="response.body"]')[0].textContent.toLowerCase();
     return 'user-agent: ' + t.includes('user-agent') + ' | accept-language: ' + t.includes('accept-language') + ' | accept-encoding: ' + t.includes('accept-encoding');`,
  ),
  s('comes-back', `await tick('User-Agent'); await tick('Accept-Language'); return rows();`),
  s(
    'selected-body-text',
    `const pane = vis('main [data-output="response.body"]')[0]; if (!selectIn(pane, '4711')) return 'NO TEXT';
     const r = await saveSelected('orderNo');
     await tabIn('Request', 'Scripts'); await __t.sleep(800);
     return r;`,
  ),
  s(
    'selected-header',
    `await tabIn('Response', 'Headers');
     const cell = vis('main [data-text-of="header"][data-text-name="content-type"]')[0]; if (!cell) return 'NO CELL';
     if (!selectIn(cell, 'json')) return 'NO TEXT';
     return await saveSelected('kind');`,
  ),
  s(
    'the-script-finds-it-again',
    `const u = vis('main input[aria-label="Request URL"]')[0]; setVal(u, 'http://127.0.0.1:4010/echo?order=no-5822-x&seen={{kind}}'); await __t.sleep(300);
     await send(); await __t.sleep(300);
     setVal(vis('main input[aria-label="Request URL"]')[0], 'http://127.0.0.1:4010/echo?was={{orderNo}}&kind={{kind}}'); await __t.sleep(300);
     await send(); await bodyMode('Raw');
     const t = vis('main [data-output="response.body"] [data-line-text]').map((l) => l.textContent).join('');
     return 'order ' + (/was[^0-9]*(\\d+)/.exec(t)?.[1]) + ' | kind ' + (/kind=(\\w+)/.exec(t)?.[1] ?? /"kind"\\s*:\\s*"(\\w+)/.exec(t)?.[1]);`,
  ),
];

module.exports = withExpect(steps, {
  'lists-them': /^User-Agent=sent Accept=sent Accept-Encoding=sent Accept-Language=sent Sec-Fetch-Mode=sent Host=sent Connection=sent \| TestPion\/V \| host fixed: true$/,
  'leaves-out': /^User-Agent=left-out Accept=sent Accept-Encoding=sent Accept-Language=left-out/,
  'is-not-sent': /^user-agent: false \| accept-language: false \| accept-encoding: true$/,
  'comes-back': /^User-Agent=sent Accept=sent Accept-Encoding=sent Accept-Language=sent/,
  'selected-body-text': /^Copy \| Save to variable… \| proposed /,
  'selected-header': /^Copy \| Save to variable… \| proposed /,
  'the-script-finds-it-again': /^order 5822 \| kind json$/,
});
