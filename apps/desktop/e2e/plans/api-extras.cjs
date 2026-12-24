// What was CLI-only before: an API definition's Overlay tab and the sequence mode of its Fuzz tab, the WebSocket mock
// (a dialog in the WebSocket editor) and the gRPC mock (a button beside the proto files), each also in the Running list.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, step } = require('../lib.cjs');

const PROTO = 'syntax = "proto3";\\npackage vet.v1;\\nmessage PetRequest { string id = 1; }\\nmessage Pet { string id = 1; string name = 2; }\\nservice Pets { rpc GetPet (PetRequest) returns (Pet); }\\n';

const steps = [
  step(
    'the-overlay-tab-applies-the-sample',
    `await __t.requests(); await __t.find('petstore.json'); await __t.sleep(800);
     const shown = await __t.tab('Overlay'); await __t.sleep(600);
     const panel = await __t.waitFor(() => document.querySelector('main [data-api-overlay]'), 6000); if (!panel) return 'NO PANEL (tab: ' + shown + ')';
     await __t.waitFor(() => (window.__monaco?.editor.getEditors() ?? []).some((e) => /overlay: 1\\.0\\.0/.test(e.getValue())), 6000);
     [...panel.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Apply')?.click();
     const rows = await __t.waitFor(() => { const r = [...document.querySelectorAll('main [data-overlay-actions] li')]; return r.length ? r : null; }, 6000);
     const saveResult = [...panel.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save result');
     const specs = await window.aps.invoke('openapi.specs', {});
     return 'actions: ' + (rows ?? []).map((r) => r.querySelector('span')?.textContent.trim()).join(',') + ' | description added: ' + /Public operations only\\./.test(panel.textContent) + ' | can save: ' + (saveResult ? !saveResult.disabled : 'NO BUTTON') + ' | nothing written: ' + !specs.some((s) => /overlaid/.test(s));`,
  ),
  step(
    'the-fuzz-tab-has-sequences',
    `await __t.tab('Fuzz'); await __t.sleep(500);
     const panel = await __t.waitFor(() => document.querySelector('main [data-api-fuzz]'), 6000); if (!panel) return 'NO PANEL';
     const before = panel.querySelector('[data-fuzz-mode]')?.getAttribute('data-fuzz-mode') + ' / delete toggle: ' + /Include DELETE/.test(panel.textContent);
     [...panel.querySelectorAll('[role=radio]')].find((b) => /Sequences per resource/.test(b.textContent))?.click(); await __t.sleep(400);
     const after = panel.querySelector('[data-fuzz-mode]')?.getAttribute('data-fuzz-mode') + ' / delete toggle: ' + /Include DELETE/.test(panel.textContent);
     // a public host: a sequence creates and deletes, so it is refused without the opt-in (nothing is sent)
     const refused = await window.aps.invoke('openapi.fuzzStateful', { path: 'specs/petstore.json', baseUrl: 'https://petstore3.swagger.io/api/v3' }).then(() => 'RAN', (e) => /needs explicit opt-in|remote host/.test(String(e.message ?? e)));
     return before + ' | ' + after + ' | remote refused: ' + refused;`,
  ),
  step(
    'the-websocket-mock-dialog',
    `const r = await __t.newTab('WebSocket'); if (r !== 'ok') return r; await __t.sleep(600);
     const open = await __t.waitFor(() => [...document.querySelectorAll('main [data-ws-mock-open]')].find((b) => b.offsetParent), 6000); if (!open) return 'NO MOCK BUTTON';
     open.click();
     const dlg = await __t.waitFor(() => document.querySelector('[role=dialog] [data-ws-mock]'), 6000); if (!dlg) return 'NO DIALOG';
     const summary = await __t.waitFor(() => { const t = dlg.querySelector('[data-ws-mock-summary]')?.textContent ?? ''; return /rules/.test(t) ? t.trim() : null; }, 6000);
     const dialog = dlg.closest('[role=dialog]');
     [...dialog.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Start')?.click();
     const url = await __t.waitFor(() => dlg.querySelector('[data-ws-mock-url]')?.textContent.trim(), 8000);
     const running = (await window.aps.invoke('app.running', {})).filter((i) => i.kind === 'ws-mock').map((i) => i.label).join(',');
     // the app's own WebSocket client talks to it: the welcome on connect, then the rule that answers ping
     const c = await window.aps.invoke('wsock.connect', { url });
     await __t.sleep(600);
     await window.aps.invoke('wsock.send', { id: c.id, data: 'ping' });
     const log = await __t.waitFor(() => { const t = dlg.querySelector('[data-ws-mock-log]')?.textContent ?? ''; return /pong/.test(t) ? t : null; }, 6000);
     await window.aps.invoke('wsock.close', { id: c.id }).catch(() => undefined);
     [...dialog.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Stop')?.click(); await __t.sleep(600);
     const stopped = (await window.aps.invoke('mock.ws.status', {})) === null;
     await __t.esc();
     return 'summary: ' + summary + ' | url: ' + /^ws:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(url ?? '') + ' | running: ' + running + ' | answered ping: ' + !!log + ' | stopped: ' + stopped;`,
  ),
  step(
    'the-websocket-mock-from-an-asyncapi-document',
    `const doc = ['asyncapi: 2.6.0', 'info: { title: Chat, version: "1" }', 'servers: { s: { url: "chat.example.com", protocol: ws } }', 'channels:', '  chat:', '    publish: { message: { name: say, payload: { type: string, example: hello } } }', '    subscribe: { message: { name: heard, payload: { type: string, example: welcome } } }'].join(String.fromCharCode(10));
     await window.aps.invoke('col.import', { text: doc, fileName: 'chat.asyncapi.yaml' });
     const specs = (await window.aps.invoke('openapi.specs', { includeAsync: true })).filter((s) => /asyncapi/.test(s));
     const open = await __t.waitFor(() => [...document.querySelectorAll('main [data-ws-mock-open]')].find((b) => b.offsetParent), 6000); if (!open) return 'NO MOCK BUTTON';
     open.click();
     const sel = await __t.waitFor(() => document.querySelector('[role=dialog] [data-ws-mock-from]'), 6000); if (!sel) return 'NO CHOICE, specs: ' + specs.join(',');
     const select = sel.matches('select') ? sel : sel.querySelector('select');
     Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, specs[0]); select.dispatchEvent(new Event('change', { bubbles: true }));
     const summary = await __t.waitFor(() => { const t = document.querySelector('[role=dialog] [data-ws-mock-summary]')?.textContent ?? ''; return /path/.test(t) ? t.trim() : null; }, 6000);
     const dialog = document.querySelector('[role=dialog] [data-ws-mock]').closest('[role=dialog]');
     [...dialog.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Start')?.click();
     const url = await __t.waitFor(() => dialog.querySelector('[data-ws-mock-url]')?.textContent.trim(), 8000);
     const c = await window.aps.invoke('wsock.connect', { url: url + '/chat' });
     const log = await __t.waitFor(() => { const t = dialog.querySelector('[data-ws-mock-log]')?.textContent ?? ''; return /welcome/.test(t) ? t : null; }, 6000);
     await window.aps.invoke('wsock.close', { id: c.id }).catch(() => undefined);
     [...dialog.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Stop')?.click(); await __t.sleep(600);
     await __t.esc();
     return 'summary: ' + summary + ' | welcomed: ' + !!log;`,
  ),
  step(
    'the-grpc-mock',
    `const m = await window.aps.invoke('mock.grpc.start', { protos: [{ name: 'vet.proto', text: '${PROTO}' }] });
     const running = (await window.aps.invoke('app.running', {})).filter((i) => i.kind === 'grpc-mock').map((i) => i.label + ' ' + (i.detail === m.address)).join(',');
     const sent = await window.aps.invoke('grpc.send', { target: m.address, method: 'vet.v1.Pets/GetPet', message: '{"id":"p-1"}', metadata: [], protoFiles: [{ name: 'vet.proto', text: '${PROTO}' }] });
     // the gRPC editor shows it running beside the proto files, and stops it
     const r = await __t.newTab('gRPC'); if (r !== 'ok') return r; await __t.sleep(600);
     await __t.tab('Proto Files'); await __t.sleep(500);
     const btn = await __t.waitFor(() => [...document.querySelectorAll('main [data-grpc-mock]')].find((b) => b.offsetParent), 6000); if (!btn) return 'NO MOCK BUTTON';
     const label = btn.textContent.trim().replace(/\\d+$/, 'PORT');
     btn.click();
     const stopped = await __t.waitFor(async () => (await window.aps.invoke('mock.grpc.status', {})) === null, 6000);
     return 'methods: ' + m.methods.map((x) => x.name).join(',') + ' | running: ' + running + ' | echoed the id: ' + /p-1/.test(JSON.stringify(sent)) + ' | button: ' + label + ' | stopped: ' + !!stopped;`,
  ),
];

module.exports = withExpect(steps, {
  'the-overlay-tab-applies-the-sample': /^actions: updated 1,nothing \| description added: true \| can save: true \| nothing written: true$/,
  'the-fuzz-tab-has-sequences': /^requests \/ delete toggle: true \| sequences \/ delete toggle: false \| remote refused: true$/,
  'the-websocket-mock-dialog': /^summary: 3 rules, 1 on connect, a push every 5000 ms, the rest echoed \| url: true \| running: WebSocket mock \| answered ping: true \| stopped: true$/,
  'the-websocket-mock-from-an-asyncapi-document': /^summary: 1 path: \/chat \| welcomed: true$/,
  'the-grpc-mock': /^methods: vet\.v1\.Pets\/GetPet \| running: gRPC mock true \| echoed the id: true \| button: Mock on · 127\.0\.0\.1:PORT \| stopped: true$/,
});
