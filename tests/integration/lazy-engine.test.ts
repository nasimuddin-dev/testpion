import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
// @ts-expect-error - plain JS build config
import { buildLazyModules, engineBundlePlugins, nodeBundleOptions } from '../../apps/desktop/scripts/esbuild-options.mjs';

/**
 * Parts of the engine are files of their own, read at first use (apps/desktop/scripts/lazy-engine.mjs). This builds a bundle as the app is
 * built and looks at the two things that can go wrong: a group read at every start (it would save nothing), and a second copy of the engine
 * in it (its errors would not be the app's errors, its network policy not the app's).
 */
let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tp-lazy-engine-'));
  const core = JSON.stringify(resolve('packages/core/dist/index.js'));
  writeFileSync(
    join(dir, 'entry.ts'),
    `import { ApsError, createTestPionMcpServer, defaultSettings, EnvSecretStore, importIntoWorkspace, parseCurl, setNetworkPolicy, fetchImportText, WorkspaceManager } from ${core};
     import { Backend } from ${JSON.stringify(resolve('apps/desktop/backend/backend.ts'))};
     const loaded = () => Object.keys(require.cache).filter((f) => /engine-\\w+\\.cjs$/.test(f)).length;
     (async () => {
       const out: Record<string, unknown> = {};
       const be = new Backend({ appDir: ${JSON.stringify(join(dir, 'app'))}, emit: () => undefined, noMonitors: true } as never);
       const ws = new WorkspaceManager(${JSON.stringify(join(dir, 'home'))}).create('lazy');
       createTestPionMcpServer({ store: ws, secrets: new EnvSecretStore(), settings: defaultSettings() });
       out.atStart = loaded();
       out.curl = parseCurl("curl -X PUT http://127.0.0.1/x").method;
       out.afterUse = loaded();
       try { importIntoWorkspace(ws, 'nonsense' as never); out.error = 'none'; } catch (e) { out.error = e instanceof ApsError; }
       setNetworkPolicy({ blockPrivateNetworks: true });
       out.policy = await fetchImportText('http://127.0.0.1:9/x').then(() => 'sent', (e) => (e instanceof ApsError) + ' ' + e.message);
       console.log(JSON.stringify(out));
       process.exit(0);
     })().catch((e) => { console.error(e); process.exit(1); });`,
  );
  await build({ ...nodeBundleOptions, plugins: engineBundlePlugins(), supported: { 'dynamic-import': false }, sourcemap: false, entryPoints: [join(dir, 'entry.ts')], outfile: join(dir, 'out.cjs') });
  await buildLazyModules(build, dir, process.cwd());
}, 180_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('a group is not read at the start, works when used, and shares the engine of the bundle', () => {
  const r = spawnSync(process.execPath, [join(dir, 'out.cjs')], { encoding: 'utf8' });
  expect(r.stderr).toBe('');
  expect(JSON.parse(r.stdout.trim().split('\n').pop()!)).toMatchObject({ atStart: 0, curl: 'PUT', afterUse: 1, error: true, policy: expect.stringMatching(/^true .*network policy/) });
}, 60_000);
