// A request signed with an HTTP message signature (RFC 9421): the fields of the auth, what goes out, the text that was
// signed under the response's headers, and what is said when a part cannot be signed.
const { withExpect, step } = require('../lib.cjs');

// the example key of RFC 9421, B.1.4: published, good for nothing else
const KEY = JSON.stringify({ kty: 'OKP', crv: 'Ed25519', d: 'n4Ni-HpISpVObnQMW0wOhCKROaIKqKtW_2ZYb2p9KcU', x: 'JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs' });

const H = `
  const setVal = (el, v) => { const p = el.tagName === 'SELECT' ? HTMLSelectElement : HTMLInputElement; Object.getOwnPropertyDescriptor(p.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); };
  const tabIn = async (list, name) => { [...document.querySelectorAll('[role=tablist][aria-label="' + list + '"] [role=tab]')].find((t) => t.textContent.trim().startsWith(name))?.click(); await __t.sleep(300); };
  const field = (id) => vis('main [data-testid="httpsig-' + id + '"]')[0];
  const put = async (id, v) => { const el = field(id); if (!el) return false; setVal(el, v); await __t.sleep(200); return true; };
  const send = async () => { vis('main button').find((b) => b.textContent.trim() === 'Send')?.click(); await __t.sleep(1500); };
  const signed = () => vis('main [data-signature-base] pre')[0]?.textContent.split('\\n').join(' / ') ?? 'NOTHING SIGNED';
`;
const s = (name, body) => step(name, body, true, { extra: H });

const steps = [
  s(
    'fields',
    `await __t.newTab('HTTP request');
     const u = vis('main input[aria-label="Request URL"]')[0]; if (!u) return 'NO URL';
     setVal(u, 'http://127.0.0.1:4010/echo?page=2'); await __t.sleep(300);
     await tabIn('Request', 'Auth');
     const type = vis('main select').find((x) => [...x.options].some((o) => o.value === 'httpsig')); if (!type) return 'NO TYPE';
     setVal(type, 'httpsig'); await __t.sleep(300);
     return [...vis('main [data-testid^="httpsig-"]')].map((e) => e.dataset.testid.slice(8)).join(' ') + ' | ' + field('components').value;`,
  ),
  s(
    'signs',
    `await put('private-key', ${JSON.stringify(KEY)}); await put('key-id', 'key-1'); await put('components', '@method, @path, @query-param;name="page", accept');
     await send(); await tabIn('Response', 'Headers');
     await __t.waitFor(() => vis('main [data-signature-base]')[0], 5000);
     return signed().replace(/created=\\d+/, 'created=T');`,
  ),
  s('is-sent', `await tabIn('Response', 'Body'); const t = vis('main [data-output="response.body"]')[0]?.textContent.toLowerCase() ?? ''; return 'input ' + t.includes('signature-input') + ' | key shown ' + t.includes('n4ni-');`),
  s(
    'shared-secret',
    `await put('algorithm', 'hmac-sha256'); const had = !!field('private-key'); await put('secret', 'not-a-real-one'); await put('components', '@authority');
     await send(); await tabIn('Response', 'Headers'); return 'private key field ' + had + ' | ' + signed().replace(/created=\\d+/, 'created=T');`,
  ),
  s(
    'cannot-be-signed',
    `await put('components', 'x-order'); await send();
     const t = await __t.waitFor(() => /covers the header "x-order"[^.]*/.exec(document.querySelector('main').textContent)?.[0], 5000); return t || 'NO MESSAGE';`,
  ),
];

module.exports = withExpect(steps, {
  fields: /^algorithm key-id private-key digest components expires \| @method, @target-uri$/,
  signs: /^"@method": GET \/ "@path": \/echo \/ "@query-param";name="page": 2 \/ "accept": \*\/\* \/ "@signature-params": \("@method" "@path" "@query-param";name="page" "accept"\);created=T;keyid="key-1"$/,
  'is-sent': /^input true \| key shown false$/,
  'shared-secret': /^private key field false \| "@authority": 127\.0\.0\.1:4010 \/ "@signature-params": \("@authority"\);created=T;keyid="key-1"$/,
  'cannot-be-signed': /^covers the header "x-order", which the request does not have/,
});
