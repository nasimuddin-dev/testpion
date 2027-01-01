// Simulations: several mocks started together. From the Mock tab of a collection the dialog opens with a definition made of the
// collections that have examples; a mistake in it is said and nothing can start; Start all saves it, lists each service with its
// address and variable and counts requests; "Use in an environment" makes them variables that a request uses; the status bar's list
// has it; Stop all stops them. Engine, command line and MCP tool: tests/unit/simulation*.test.ts. Part of the UI regression suite.
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const dlg = () => document.querySelector('[role=dialog] [data-simulations]')?.closest('[role=dialog]');
  const editor = () => (window.__monaco?.editor.getEditors() ?? []).find((e) => dlg()?.contains(e.getDomNode()));
  const summary = (re) => __t.waitFor(() => { const t = dlg()?.querySelector('[data-simulation-summary]')?.textContent.trim() ?? ''; return re.test(t) ? t : null; }, 6000);
  const get = async (url) => { const r = await window.aps.invoke('http.send', { request: { method: 'GET', url, headers: [] } }).catch(() => null); const res = r?.response ?? r; return res?.status ? String(res.status) : 'no answer'; };
  const col = (id, name, path) => ({ schemaVersion: '1.0', id, name, version: 0, variables: [], updatedAt: '', items: [{ kind: 'http', id: id + '-r', name: 'Read ' + name, request: { method: 'GET', url: '{{baseUrl}}' + path }, examples: [{ id: 'x', name: 'Found', status: 200, headers: [], body: '{"from":"' + name + '"}' }] }] });
`;
const step = stepOf(H);

const steps = [
  step(
    'the-mock-tab-opens-the-dialog-with-a-definition',
    `await window.aps.invoke('col.save', col('e2e-sim-pay', 'Simpay', '/payments')); await window.aps.invoke('col.save', col('e2e-sim-cat', 'Simcat', '/items'));
     await __t.requests(); await __t.sleep(600);
     await __t.expand('Simpay'); const opened = await __t.open('Read Simpay'); if (opened !== 'ok') return opened;
     const crumb = await __t.waitFor(() => [...document.querySelectorAll('nav[aria-label="Where this request is saved"] button')].find((x) => x.offsetParent), 6000); if (!crumb) return 'NO CRUMB'; await __t.real.click(crumb); await __t.sleep(1200);
     await __t.tab('Mock');
     const link = await __t.waitFor(() => [...document.querySelectorAll('[data-open-simulations]')].find((x) => x.offsetParent), 6000); if (!link) return 'NO LINK';
     await __t.real.click(link);
     if (!(await __t.waitFor(() => editor(), 10000))) return 'NO EDITOR';
     // (the workspace has an example simulation, which is shown first)
     const file = dlg().querySelector('[data-simulation-file]'); await __t.waitFor(() => file.value, 5000);
     Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(file, ''); file.dispatchEvent(new Event('change', { bubbles: true }));
     const s = await summary(/Simpay/) ?? '';
     return 'services of both: ' + (/Simpay \\(Collection\\)/.test(s) && /Simcat \\(Collection\\)/.test(s)) + ' | says where it is saved: ' + /saves it in mocks/.test(s);`,
  ),
  step(
    'a-mistake-is-said-and-nothing-starts',
    `editor().setValue('name: E2E shop\\nservices:\\n  - { name: pay, colection: Simpay }\\n');
     const s = await summary(/names nothing/); const b = dlg().querySelector('[data-simulation-start]');
     return (s ? 'said' : 'NOT SAID') + ' | start disabled: ' + (b.disabled || b.getAttribute('aria-disabled') === 'true');`,
  ),
  step(
    'start-all-lists-the-services',
    `editor().setValue('name: E2E shop\\nservices:\\n  - { name: pay, collection: Simpay, faults: { jitterMs: 5 } }\\n  - { name: catalog, collection: Simcat }\\n  - { name: ship, real: "https://ship.example.com" }\\n');
     if (!(await summary(/^3 services/))) return 'NOT READ';
     await __t.waitFor(() => !dlg().querySelector('[data-simulation-start]').disabled, 3000);
     await __t.real.click(dlg().querySelector('[data-simulation-start]'));
     const run = await __t.waitFor(() => dlg()?.querySelector('[data-simulation-running]'), 10000); if (!run) return 'NOT RUNNING: ' + document.body.innerText.slice(-300);
     const rows = [...run.querySelectorAll('[data-simulation-service]')].map((r) => r.dataset.simulationService + ' ' + r.querySelector('[data-simulation-url]').textContent.replace(/:\\d+$/, ':PORT') + ' ' + /\\{\\{\\w+\\}\\}/.exec(r.textContent)?.[0]);
     const fits = dlg().scrollWidth <= dlg().clientWidth + 1;
     return rows.join(', ') + ' | file: ' + dlg().querySelector('[data-simulation-file]').value + ' | fits: ' + fits;`,
  ),
  step(
    'requests-are-counted-while-it-is-open',
    `const url = dlg().querySelector('[data-simulation-service="catalog"] [data-simulation-url]').textContent;
     const a = await get(url + '/items'); const b = await get(url + '/items');
     const n = await __t.waitFor(() => { const t = dlg().querySelector('[data-simulation-service="catalog"] [data-simulation-requests]').textContent.trim(); return t === '2' ? t : null; }, 5000);
     return a + ' ' + b + ' | counted: ' + n + ' | the real one: ' + dlg().querySelector('[data-simulation-service="ship"] [data-simulation-requests]').textContent.trim();`,
  ),
  step(
    'the-addresses-become-an-environment-a-request-uses',
    `await __t.real.click(dlg().querySelector('[data-simulation-use]'));
     const env = await __t.waitFor(async () => (await window.aps.invoke('app.state').catch(() => null), [...document.querySelectorAll('button')].some((x) => x.offsetParent && x.textContent.trim() === 'Simulation')) || /now active/.test(document.body.innerText), 6000);
     const r = await window.aps.invoke('http.send', { request: { method: 'GET', url: '{{payUrl}}/payments', headers: [] }, environment: 'Simulation' }).catch((e) => ({ status: String(e.message ?? e) }));
     return 'active: ' + !!env + ' | sent through {{payUrl}}: ' + ((r.response ?? r).status);`,
  ),
  step(
    'it-is-in-the-running-list-and-stop-all-stops-it',
    `const url = dlg().querySelector('[data-simulation-service="pay"] [data-simulation-url]').textContent;
     const listed = (await window.aps.invoke('app.running')).filter((i) => i.kind === 'simulation').map((i) => i.label).join();
     await __t.real.click(dlg().querySelector('[data-simulation-stop]'));
     const gone = await __t.waitFor(() => !dlg().querySelector('[data-simulation-running]'), 6000);
     const after = await get(url + '/payments');
     await __t.esc(); await __t.sleep(400);
     for (const id of ['e2e-sim-pay', 'e2e-sim-cat']) await window.aps.invoke('col.delete', { id }).catch(() => undefined);
     return listed + ' | gone: ' + !!gone + ' | after: ' + after + ' | dialog closed: ' + !dlg();`,
  ),
];

module.exports = withExpect(steps, {
  'the-mock-tab-opens-the-dialog-with-a-definition': /^services of both: true \| says where it is saved: true$/,
  'a-mistake-is-said-and-nothing-starts': /^said \| start disabled: true$/,
  'start-all-lists-the-services': /^pay http:\/\/127\.0\.0\.1:PORT \{\{payUrl\}\}, catalog http:\/\/127\.0\.0\.1:PORT \{\{catalogUrl\}\}, ship https:\/\/ship\.example\.com \{\{shipUrl\}\} \| file: mocks\/e2e-shop\.simulation\.yaml \| fits: true$/,
  'requests-are-counted-while-it-is-open': /^200 200 \| counted: 2 \| the real one: —$/,
  'the-addresses-become-an-environment-a-request-uses': /^active: true \| sent through \{\{payUrl\}\}: 200$/,
  'it-is-in-the-running-list-and-stop-all-stops-it': /^Simulation E2E shop \| gone: true \| after: no answer \| dialog closed: true$/,
});
