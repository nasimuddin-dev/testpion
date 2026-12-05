// A command step whose program is not allowed yet (planning/jmeter-gap-backlog.md, JM-505): the run says so with an Allow… action,
// the question shows exactly what would run, and after the answer the same run passes. The decision is listed with the others.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, step } = require('../lib.cjs');

const FILE = 'e2e-command-allow.yaml';
const YAML = `tests:\n  - name: says hello\n    type: command\n    command: node\n    args: ["-e", "console.log('hello from a program')"]\n    env: { E2E_WHO: plan }\n    assertions:\n      - { type: contains, expected: hello from a program }\n`;

const H = `
  const runOnce = async () => {
    let fin; const off = window.aps.on('run.finished', (e) => (fin = e ?? {}));
    await window.aps.invoke('tests.run', { paths: [${JSON.stringify(FILE)}], name: 'E2E command allow' });
    await __t.waitFor(() => fin, 20000); off();
    const s = fin?.summary ?? fin ?? {};
    return 'passed ' + (s.passed ?? '?') + ' failed ' + ((s.failed ?? 0) + (s.errors ?? 0));
  };
`;
const s = (name, body) => step(name, body, true, { extra: H });

const steps = [
  s(
    'a-program-that-is-not-allowed-is-refused-with-a-way-to-allow-it',
    `await window.aps.invoke('scripts.forget', { all: true });
     await window.aps.invoke('tests.write', { path: ${JSON.stringify(FILE)}, content: ${JSON.stringify(YAML)} });
     const first = await runOnce();
     const allow = await __t.waitFor(() => vis('button').find((b) => b.textContent.trim() === 'Allow…' && /command step wants to run node/.test(b.closest('li, [role=status], div')?.parentElement?.textContent ?? '')) ?? vis('button').find((b) => b.textContent.trim() === 'Allow…'), 6000);
     if (!allow) return first + ' | NO ALLOW ACTION';
     allow.click();
     const dialog = await __t.waitFor(() => vis('[role=dialog], [role=alertdialog]').find((d) => /Let this workspace run a program\\?/.test(d.textContent)), 4000);
     if (!dialog) return first + ' | NO QUESTION';
     const text = dialog.textContent;
     const shows = /node -e/.test(text) && /E2E_WHO=plan/.test(text);
     [...dialog.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Allow on this computer')?.click(); await __t.sleep(800);
     const t = await window.aps.invoke('scripts.trust');
     return first + ' | question shows the program and its variables: ' + shows + ' | allowed: ' + t.commands.length;`,
  ),
  s('the-same-run-passes-after-the-answer', `return await runOnce();`),
  s(
    'clean-up',
    `await window.aps.invoke('scripts.forget', { all: true });
     return 'commands: ' + (await window.aps.invoke('scripts.trust')).commands.length;`,
  ),
];

module.exports = withExpect(steps, {
  'a-program-that-is-not-allowed-is-refused-with-a-way-to-allow-it': /^passed 0 failed 1 \| question shows the program and its variables: true \| allowed: 1$/,
  'the-same-run-passes-after-the-answer': /^passed 1 failed 0$/,
  'clean-up': /^commands: 0$/,
});
