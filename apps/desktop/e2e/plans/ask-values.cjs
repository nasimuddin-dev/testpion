// {{?Label}} in a request: a dialog asks for the values when it is sent, a list where it gives choices; Cancel sends nothing, and the
// second send starts from the last answers (a secret one does not).
const { withExpect, step } = require('../lib.cjs');

const H = `
  const setVal = (el, v) => { const p = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(p, 'value').set.call(el, v); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); };
  const press = async () => { vis('main button').find((b) => b.textContent.trim() === 'Send')?.click(); };
  const askDialog = () => __t.waitFor(() => vis('[role=dialog] [data-ask-values]')[0]?.closest('[role=dialog]'), 5000);
  const fields = (d) => [...d.querySelectorAll('input, select')].map((f) => f.getAttribute('aria-label') + ':' + (f.tagName === 'SELECT' ? 'list' : f.type) + '=' + f.value).join(' ');
  const dlgButton = (d, name) => [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === name);
  const body = async () => {
    await __t.sleep(1200);
    vis('main [aria-label="Body view"] button, main [aria-label="Body view"] [role=radio]').find((b) => b.textContent.trim() === 'Raw')?.click(); await __t.sleep(400);
    return vis('main [data-output="response.body"] [data-line-text]').map((l) => l.textContent).join('');
  };
  const asked = (t) => /"query":\\{[^}]*\\}/.exec(t)?.[0].replace(/"/g, '') ?? 'NO ANSWER';
`;
const s = (name, body) => step(name, body, true, { extra: H });

const steps = [
  s(
    'marked-in-the-address',
    `await __t.newTab('HTTP request');
     const u = vis('main input[aria-label="Request URL"]')[0]; if (!u) return 'NO URL';
     setVal(u, 'http://127.0.0.1:4010/echo?order={{?Order}}&country={{?Country|NL|DE}}&code={{?One-time code}}'); await __t.sleep(700);
     const box = u.closest('[data-var-input]');
     return 'marked ' + box.querySelectorAll('.var-token').length + ' missing ' + box.querySelectorAll('.var-missing').length + ' | ' + box.title.split('\\n').join(' / ');`,
  ),
  s('asks', `await press(); const d = await askDialog(); if (!d) return 'NO DIALOG'; return fields(d) + ' | focus ' + document.activeElement?.getAttribute('aria-label');`),
  s('cancel-sends-nothing', `const d = await askDialog(); dlgButton(d, 'Cancel').click(); await __t.sleep(600); return 'dialog ' + !!vis('[data-ask-values]')[0] + ' | answer ' + !!vis('main [data-output="response.body"]')[0] + ' | can send ' + !!vis('main button').find((b) => b.textContent.trim() === 'Send');`),
  s(
    'sends-the-answers',
    `await press(); const d = await askDialog(); if (!d) return 'NO DIALOG';
     const f = (n) => d.querySelector('[aria-label="' + n + '"]');
     setVal(f('Order'), '4711'); setVal(f('Country'), 'DE'); setVal(f('One-time code'), '99887766'); await __t.sleep(200);
     dlgButton(d, 'Send').click();
     return asked(await body());`,
  ),
  s('starts-from-the-last', `await press(); const d = await askDialog(); if (!d) return 'NO DIALOG'; const t = fields(d); dlgButton(d, 'Cancel').click(); await __t.sleep(300); return t;`),
  s(
    'asks-nothing-else',
    `const u = vis('main input[aria-label="Request URL"]')[0]; setVal(u, 'http://127.0.0.1:4010/echo?plain=1'); await __t.sleep(400);
     await press(); const t = asked(await body());
     return t + ' | dialog ' + !!vis('[data-ask-values]')[0];`,
  ),
];

module.exports = withExpect(steps, {
  'marked-in-the-address': /^marked 3 missing 0 \| Order: asked for when the request is sent \/ Country: asked for when the request is sent \(NL, DE\) \/ One-time code: asked for/,
  asks: /^Order:text= Country:list=NL One-time code:password= \| focus Order$/,
  'cancel-sends-nothing': /^dialog false \| answer false \| can send true$/,
  'sends-the-answers': /^query:\{order:4711,country:DE,code:99887766\}$/,
  'starts-from-the-last': /^Order:text=4711 Country:list=DE One-time code:password=$/,
  'asks-nothing-else': /^query:\{plain:1\} \| dialog false$/,
});
