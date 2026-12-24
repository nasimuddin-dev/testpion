// The extension in a real VS Code, by hand (not in CI): node apps/vscode/test/run.mjs [path to Code]
// A window opens for a few seconds, with a profile, settings and extensions folder of its own in a temporary folder.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const code = process.argv[2] ?? (process.platform === 'win32' ? 'C:/Program Files/Microsoft VS Code/Code.exe' : 'code');
const dir = mkdtempSync(join(tmpdir(), 'tp-vscode-'));
const ws = join(dir, 'ws');
mkdirSync(join(ws, 'tests'), { recursive: true });
mkdirSync(join(ws, 'environments'), { recursive: true });
mkdirSync(join(dir, 'user', 'User'), { recursive: true });
writeFileSync(join(ws, 'workspace.json'), JSON.stringify({ schemaVersion: '1.0', id: 'vs', name: 'VS', variables: [] }));
writeFileSync(join(ws, 'environments', 'dev.json'), JSON.stringify({ id: 'dev', name: 'Dev', variables: [] }));
writeFileSync(
  join(dir, 'user', 'User', 'settings.json'),
  JSON.stringify({
    'testpion.path': resolve(here, '../../../packages/cli/bin/testpion.js'),
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false,
  }),
);
const env = { ...process.env, TESTPION_HOME: join(dir, 'home') };
delete env.ELECTRON_RUN_AS_NODE;
const r = spawnSync(
  code,
  [
    ws,
    `--extensionDevelopmentPath=${resolve(here, '..')}`,
    `--extensionTestsPath=${join(here, 'suite.js')}`,
    `--user-data-dir=${join(dir, 'user')}`,
    `--extensions-dir=${join(dir, 'ext')}`,
    '--disable-extensions',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-workspace-trust',
    '--disable-updates',
  ],
  { encoding: 'utf8', env, timeout: 120_000 },
);
const said = `${r.stdout}\n${r.stderr}`.split('\n').filter((l) => /SUITE|Error|exit/i.test(l));
console.log(said.join('\n').slice(0, 6000));
console.log(r.status === 0 ? 'PASS' : `FAIL (${r.status ?? r.error?.message})`);
rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
process.exitCode = r.status === 0 ? 0 : 1;
