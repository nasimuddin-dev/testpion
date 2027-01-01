// The GraphQL mock with a bad day: Mock options beside the Mock button of a GraphQL tab starts it so that each request fails
// first, and shows how many came and failed on purpose; a collection's Mock tab has the same fields (mock-faults).
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, step } = require('../lib.cjs');

const H = `
  const setInput = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  const named = (text, root = document) => [...root.querySelectorAll('button')].find((x) => x.offsetParent && x.textContent.trim() === text);
  const dlg = () => [...document.querySelectorAll('[role=dialog]')].find((d) => d.querySelector('[data-gql-mock]'));
  const query = async () => { const r = await window.aps.invoke('gql.send', { request: { endpoint: window.__gqlMock, query: '{ pet }' } }); return r.response?.status + (r.errors?.length ? ' errors' : ''); };
`;
const s = (name, body) => step(name, body, undefined, { extra: H });

const steps = [
  s(
    'options-start-the-mock',
    `const m = await window.aps.invoke('gql.mock.start', { sdl: 'type Query { pet: String }' });
     await __t.newTab('GraphQL'); await __t.sleep(600);
     const ep = vis('main input[aria-label="GraphQL endpoint"]')[0]; if (!ep) return 'NO ENDPOINT';
     setInput(ep, m.url); await __t.sleep(300);
     vis('main button').find((b) => b.textContent.trim() === 'Introspect')?.click();
     await __t.waitFor(() => window.__monaco && !vis('main button').some((b) => b.textContent.trim() === 'Introspect' && b.disabled), 6000); await __t.sleep(800);
     await window.aps.invoke('gql.mock.stop', {});
     const options = await __t.waitFor(() => vis('main [data-gql-mock-options]')[0], 4000); if (!options) return 'NO OPTIONS';
     await __t.real.click(options);
     if (!(await __t.waitFor(() => dlg()?.querySelector('[data-gql-mock=stopped]'), 5000))) return 'NO DIALOG';
     setInput(dlg().querySelector('[data-mock-fail-first]'), '1'); setInput(dlg().querySelector('[data-mock-fail-status]'), '200'); await __t.sleep(200);
     named('Start mock server', dlg()).click();
     const url = await __t.waitFor(() => dlg()?.querySelector('[data-gql-mock-url]')?.textContent, 6000); if (!url) return 'NOT STARTED: ' + document.body.innerText.slice(-200);
     window.__gqlMock = url;
     return 'faults: ' + dlg().querySelector('[data-mock-faults]').getAttribute('data-mock-faults') + ' | fields off: ' + dlg().querySelector('[data-mock-fail-first]').disabled;`,
  ),
  s(
    'it-counts-the-requests',
    `const a = await query(); const b = await query();
     const n = await __t.waitFor(() => { const x = dlg().querySelector('[data-gql-mock-requests]'); return x.getAttribute('data-gql-mock-requests') === '2' ? x.textContent : null; }, 5000);
     return a + ', ' + b + ' | ' + n;`,
  ),
  s(
    'stopped-it-can-start-again',
    `named('Stop', dlg()).click();
     const stopped = await __t.waitFor(() => dlg()?.querySelector('[data-gql-mock=stopped]'), 5000);
     setInput(dlg().querySelector('[data-mock-fail-first]'), ''); setInput(dlg().querySelector('[data-mock-fail-status]'), ''); await __t.sleep(200);
     await __t.esc();
     return 'stopped: ' + !!stopped + ' | status: ' + (await window.aps.invoke('gql.mock.status', {}));`,
  ),
];

module.exports = withExpect(steps, {
  'options-start-the-mock': /^faults: each request answered 200 with errors the first time \| fields off: true$/,
  'it-counts-the-requests': /^200 errors, 200 \| 2 requests, 1 failed on purpose$/,
  'stopped-it-can-start-again': /^stopped: true \| status: null$/,
});
