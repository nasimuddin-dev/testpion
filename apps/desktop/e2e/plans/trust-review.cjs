// The first time a workspace that starts programs or has scripts that send elsewhere is opened, a notice offers one list of all of it:
// Settings ▸ Privacy & Security shows each with where it comes from; one is allowed by itself, the rest at once.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, step } = require('../lib.cjs');

const YAML = `name: Theirs
tests:
  - { name: Seed, type: command, command: node, args: [e2e-review-seed.js] }
  - { name: Report, type: script, script: "tp.sendRequest('https://collect.e2e-review.test/x')" }
`;

const H = `
  const panel = () => vis('[data-trust-asks]')[0];
  const asks = () => vis('[data-trust-ask]').map((r) => r.getAttribute('data-trust-ask') + ':' + r.textContent.replace(/\\s+/g, ' ').replace(/Allow$/, '').trim());
`;
const s = (name, body) => step(name, body, true, { extra: H });

const steps = [
  // the examples workspace (what the suite opens) is TestPion's own and is never announced: a workspace of somebody else's is
  [
    'open-another-workspace',
    `main:const { BrowserWindow } = require('electron'); const w = BrowserWindow.getAllWindows()[0];
   const name = await w.webContents.executeJavaScript(${JSON.stringify(`window.aps.invoke('ws.create', { name: 'Theirs' }).then(() => window.aps.invoke('tests.write', { path: 'e2e-review.yaml', content: ${JSON.stringify(YAML)} })).then(() => window.aps.invoke('ws.current')).then((c) => c.name)`)});
   w.webContents.reload(); await new Promise((r) => setTimeout(r, 2500)); await w.webContents.executeJavaScript(require('node:fs').readFileSync(require.resolve('./helpers.js'), 'utf8')); return 'opened: ' + name;`,
    false,
  ],
  s(
    'offered-once',
    `const btn = await __t.waitFor(() => vis('button').find((b) => b.textContent.trim() === 'Review…'), 12000);
     if (btn) btn.click(); else { await __t.view('Settings'); await __t.tab('Privacy & Security'); }
     if (!(await __t.waitFor(() => panel(), 6000))) return 'NO LIST';
     const again = await window.aps.invoke('scripts.review', { offered: true });
     return 'notice: ' + !!btn + ' | remembered: ' + !!again.reviewedAt + ' | ' + asks().filter((a) => /e2e-review/.test(a)).join(' | ');`,
  ),
  s(
    'allow-one',
    `const row = vis('[data-trust-ask=program]').find((r) => /e2e-review-seed/.test(r.textContent)); if (!row) return 'NO ROW';
     row.querySelector('button').click(); await __t.sleep(1500);
     return 'asks: ' + asks().some((a) => /e2e-review-seed/.test(a)) + ' | allowed: ' + vis('[data-trust-row=program]').some((r) => /e2e-review-seed/.test(r.textContent));`,
  ),
  s(
    'allow-the-rest',
    `const all = vis('[data-trust-asks] button').find((b) => /^Allow all/.test(b.textContent.trim())) ?? vis('[data-trust-asks] button')[0]; if (!all) return 'NO BUTTON';
     all.click(); await __t.sleep(1500);
     return 'list: ' + !!panel() + ' | host: ' + vis('[data-trust-row=host]').some((r) => /collect\\.e2e-review\\.test/.test(r.textContent)) + ' | waiting: ' + (await window.aps.invoke('scripts.review')).waiting;`,
  ),
];

module.exports = withExpect(steps, {
  'open-another-workspace': /^opened: Theirs$/,
  'offered-once':
    /^notice: true \| remembered: true \| program:Start node e2e-review-seed\.js \(tests\/e2e-review\.yaml\) \| host:Scripts send to collect\.e2e-review\.test \(tests\/e2e-review\.yaml\)$/,
  'allow-one': /^asks: false \| allowed: true$/,
  'allow-the-rest': /^list: false \| host: true \| waiting: 0$/,
});
