// Team secrets: a clone whose team shares a secret value in git, encrypted (team-secrets.json). The environment says the team key is
// missing, the key is entered once, and the value is there; the dialog then shows what is shared, and unticking a value takes it out.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { createCipheriv, randomBytes } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { withExpect, step } = require('../lib.cjs');

const RAW = Buffer.alloc(32, 7); // a key of this test only
const KEY = 'tpteam_' + RAW.toString('base64url');
const seal = (name, value) => {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', RAW, iv);
  c.setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(value, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
};

function prepare(ws) {
  const variables = [
    { key: 'apiKey', value: '', secret: true, enabled: true },
    { key: 'pin', value: '', secret: true, enabled: true },
  ];
  writeFileSync(join(ws, 'environments', 'e2e-team.json'), JSON.stringify({ id: 'e2e-team', name: 'E2E team', variables }, null, 2));
  writeFileSync(join(ws, 'team-secrets.json'), JSON.stringify({ schemaVersion: '1.0', check: seal('check', 'team secrets of a workspace'), secrets: { 'env.e2e-team.apiKey': seal('env.e2e-team.apiKey', 'from-the-team') } }, null, 2));
}

const H = `const line = () => document.querySelector('[data-team-secrets]');
  const dialog = () => document.querySelector('[data-team-secrets-dialog]');
  const text = (e) => (e ? e.textContent.replace(/\\s+/g, ' ').trim() : 'NONE');
  const pick = (root, re) => [...root.querySelectorAll('button')].find((b) => re.test(b.textContent));
  const put = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  const modal = () => dialog()?.closest('[role=dialog]');`;

const steps = [
  step(
    'the-environment-says-the-team-key-is-missing',
    `${H} await __t.view('Environments'); await __t.sleep(800);
     const row = await __t.waitFor(() => [...document.querySelectorAll('main button, main [role=button], main [role=treeitem], main [role=option]')].find((b) => b.offsetParent && /^E2E team/.test(b.textContent.trim())), 8000); if (!row) return 'NO ENVIRONMENT';
     row.click(); await __t.waitFor(line, 8000);
     return line()?.dataset.teamSecrets + ' | ' + text(line());`,
  ),
  step(
    'a-wrong-key-is-refused-and-the-right-one-opens-the-values',
    `${H} pick(line(), /Enter the team key/).click(); await __t.waitFor(dialog, 5000);
     const box = dialog().querySelector('input'); put(box, 'tpteam_' + 'A'.repeat(43)); pick(modal(), /Use this key/).click(); await __t.sleep(900);
     const still = !!dialog();
     put(box, '${KEY}'); pick(modal(), /Use this key/).click();
     await __t.waitFor(() => !dialog() && line()?.dataset.teamSecrets === 'ok', 8000);
     const banner = await __t.waitFor(() => { const b = document.querySelector('[data-missing-secrets]'); return b && /1 secret/.test(b.textContent) ? b : undefined; }, 5000);
     return 'refused: ' + still + ' | ' + text(line()) + ' | ' + text(banner).slice(0, 78);`,
  ),
  step(
    'the-dialog-lists-the-values-and-unticking-keeps-it-here-only',
    `${H} pick(line(), /Team secrets/).click(); await __t.waitFor(dialog, 5000);
     const rows = () => [...dialog().querySelectorAll('label')].map((l) => text(l) + (l.querySelector('input')?.checked ? ' [x]' : ' [ ]')).join(', ');
     const before = rows();
     dialog().querySelector('label input').click(); await __t.waitFor(() => /on this computer only/.test(rows()), 6000);
     return before + ' -> ' + rows();`,
  ),
];

module.exports = withExpect(
  steps,
  {
    'the-environment-says-the-team-key-is-missing': /^none \| The team shares apiKey\. The team key is not on this computer: .*Enter the team key…$/,
    'a-wrong-key-is-refused-and-the-right-one-opens-the-values': /^refused: true \| Shared with the team, encrypted in git: apiKeyTeam secrets… \| 1 secret of this environment has no value on this computer: pin/,
    'the-dialog-lists-the-values-and-unticking-keeps-it-here-only': /^apiKeythe team's value \[x\], pinno value here \[ \] -> apiKeyon this computer only \[ \], pinno value here \[ \]$/,
  },
  { prepare },
);
