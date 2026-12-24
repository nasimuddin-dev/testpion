// An agent that speaks A2A as a provider: chosen as a kind in AI Quality ▸ Models and Keys (no model fields), Test connection names the
// agent, and a chat goes to it.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf, setSelect } = require('../lib.cjs');

const PORT = 47431;
const step = stepOf(`
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const button = (t) => vis('main button').find((b) => b.textContent.trim() === t);
  const field = (label) => vis('main label').find((l) => l.textContent.trim().startsWith(label));
  const inputOf = (label) => { const l = field(label); return l && (l.control ?? l.parentElement.querySelector('input, select')); };
`);

const steps = [
  [
    'start-an-agent',
    `main:
      const card = { protocolVersion: '0.3.0', name: 'Clinic agent', description: 'Books visits.', version: '1.0.0', url: 'http://127.0.0.1:${PORT}/', capabilities: {}, defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: [] };
      const server = require('http').createServer((q, r) => { let raw = ''; q.on('data', (c) => (raw += c)); q.on('end', () => {
        r.setHeader('content-type', 'application/json');
        if (q.method === 'GET') return r.end(JSON.stringify(card));
        const j = JSON.parse(raw);
        r.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { kind: 'message', messageId: 'm', role: 'agent', parts: [{ kind: 'text', text: 'You said ' + j.params.message.parts[0].text }] } }));
      }); });
      await new Promise((ok, no) => { server.once('error', no); server.listen(${PORT}, '127.0.0.1', ok); });
      global.__a2aAgent = server;
      return 'listening';`,
    false,
  ],
  step(
    'the-provider-kind',
    `await __t.view('AI Lab'); await __t.sleep(600); await __t.tab('Models and Keys'); await __t.sleep(500);
     const more = await __t.waitFor(() => vis('main button').find((b) => b.getAttribute('aria-label') === 'More actions for Providers'), 6000); if (!more) return 'NO MENU BUTTON';
     await __t.real.click(more); await __t.sleep(300);
     const item = await __t.waitFor(() => vis('[role=menuitem]').find((m) => /Add provider/.test(m.textContent)), 3000); if (!item) return 'NO ADD PROVIDER'; item.click();
     if (!(await __t.waitFor(() => inputOf('Name')?.value === 'New provider', 5000))) return 'NO NEW PROVIDER';
     ${setSelect("inputOf('Kind')", 'A2A agent')}
     await __t.sleep(300);
     const url = inputOf('Base URL'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(url, 'http://127.0.0.1:${PORT}'); url.dispatchEvent(new Event('input', { bubbles: true }));
     await __t.sleep(200);
     const model = !!field('Default model');
     button('Test connection').click();
     const toast = await __t.waitFor(() => /Connected to Clinic agent/.test(document.body.innerText), 8000);
     const saved = (await window.aps.invoke('ai.providers', {})).find((p) => p.kind === 'a2a');
     const said = await window.aps.invoke('ai.chat', { provider: saved.id, model: 'agent', prompt: 'hello' });
     return 'model field: ' + model + ' | connected: ' + !!toast + ' | needs a key: ' + !!saved.needsKey + ' | answered: ' + /You said hello/.test(JSON.stringify(said));`,
  ),
  ['stop-the-agent', `main: global.__a2aAgent.closeAllConnections(); global.__a2aAgent.close(); return 'closed';`, false],
];

module.exports = withExpect(steps, { 'the-provider-kind': /^model field: false \| connected: true \| needs a key: false \| answered: true$/ });
