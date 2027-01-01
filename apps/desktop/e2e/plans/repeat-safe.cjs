// "Safe to send twice": the check sends the request again and finds a create that runs twice.
const { withExpect, step } = require('../lib.cjs');

const H = `
  const set = (el, v) => { Object.getOwnPropertyDescriptor((el.tagName === 'SELECT' ? HTMLSelectElement : HTMLInputElement).prototype, 'value').set.call(el, v); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); };
  const send = async () => {
    vis('main button').find((b) => b.textContent.trim() === 'Send').click();
    await __t.sleep(400);
    return (await __t.waitFor(() => vis('main *').map((e) => (e.children.length ? '' : e.textContent)).find((t) => /sent twice|second request|first answer was/.test(t) && !/^The request is/.test(t)), 15000)) ?? 'NO RESULT';
  };
`;
const s = (name, body) => step(name, body, true, { extra: H });

const steps = [
  s(
    'a-create-that-runs-twice-is-found',
    `await __t.requests();
     const url = await __t.waitFor(() => vis('main input[aria-label="Request URL"]')[0], 8000); if (!url) return 'NO URL FIELD';
     set(url, 'http://127.0.0.1:4010/jobs'); await __t.sleep(300);
     await __t.real.click(vis('button[aria-label="Method"]')[0]); await __t.sleep(300);
     await __t.real.click(vis('[role=menuitem]').find((m) => m.textContent.trim() === 'POST')); await __t.sleep(300);
     vis('main [role=tablist][aria-label="Request"] [role=tab]').find((t) => /^Tests/.test(t.textContent.trim())).click(); await __t.sleep(400);
     vis('main button').find((b) => b.textContent.trim() === 'Add check').click(); await __t.sleep(300);
     set(vis('select[aria-label="Check type"]').at(-1), 'repeat-safe'); await __t.sleep(300);
     const what = vis('[data-check-what="repeat-safe"]')[0]?.textContent ?? 'NO SENTENCE';
     return what.slice(0, 40) + ' | ' + (await send());`,
  ),
  s(
    'paths-that-may-change-are-left-out',
    `const f = vis('input[aria-label="Paths not compared"]').at(-1); if (!f) return 'NO FIELD';
     f.focus(); set(f, '$.id'); f.blur(); await __t.sleep(400);
     vis('main button').find((b) => b.textContent.trim() === 'Send').click(); await __t.sleep(400);
     return (await __t.waitFor(() => /sent twice, the answer is the same/.test(document.querySelector('main').textContent) || vis('main *').some((e) => !e.children.length && /^\\d+ passed$/.test(e.textContent.trim())), 15000)) ? 'passes' : 'STILL FAILS';`,
  ),
];

module.exports = withExpect(steps, {
  'a-create-that-runs-twice-is-found': /^The request is sent a second time, and t \| .*sent twice, the second answer is another one: \$\.id is "job-\d+", was "job-\d+"\. It may have been carried out twice/,
  'paths-that-may-change-are-left-out': 'passes',
});
