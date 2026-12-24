// Bundles the Electron main + preload scripts (and the dev web bridge) with esbuild.
import { build } from 'esbuild';
import { copyFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildLazyModules, engineBundlePlugins, lazyModulesPlugin, nodeBundleOptions, preloadBundleOptions } from './esbuild-options.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist-electron');
// (dynamic imports of the lazy files become require(): a native import() of a CommonJS file loses the named exports Node cannot see)
const mainOptions = { ...nodeBundleOptions, plugins: [lazyModulesPlugin], supported: { 'dynamic-import': false } };
// a bundle with the whole engine in it also leaves out the engine's own groups (the workers hold a small part of the engine as it is)
const engineOptions = { ...mainOptions, plugins: engineBundlePlugins() };

await build({ ...engineOptions, entryPoints: [join(root, 'electron/main.ts')], outfile: join(out, 'main.cjs') });
// the entry (package.json "main"): turns on V8's compile cache, then loads main.cjs
copyFileSync(join(root, 'electron/boot.cjs'), join(out, 'boot.cjs'));
// portable mode (a `data` folder next to the program), decided by boot.cjs before anything reads a path
copyFileSync(join(root, 'electron/portable-data.cjs'), join(out, 'portable-data.cjs'));
// `TestPion --cli …` (the `testpion` command of the Terminal panel): the CLI, loaded only in that mode
await build({ ...engineOptions, entryPoints: [join(root, '../../packages/cli/src/index.ts')], outfile: join(out, 'cli.cjs') });
// the script engine in a worker thread (TESTPION_SCRIPT_WORKERS=1; core scripts/script-runner-workers.ts finds it next to main.cjs)
await build({ ...mainOptions, entryPoints: [join(root, '../../packages/core/src/scripts/script-worker.ts')], outfile: join(out, 'script-worker.cjs') });
// a load generator in a worker thread (core load/parallel.ts finds it next to main.cjs and cli.cjs)
await build({ ...mainOptions, entryPoints: [join(root, '../../packages/core/src/load/load-worker.ts')], outfile: join(out, 'load-worker.cjs') });
await build({ ...preloadBundleOptions, entryPoints: [join(root, 'electron/preload.ts')], outfile: join(out, 'preload.cjs') });
await build({ ...engineOptions, entryPoints: [join(root, 'backend/web-server.ts')], outfile: join(out, 'web-server.cjs') });
// drivers loaded on first use (see LAZY_MODULES): beside the bundles, in dist-electron/lazy
await buildLazyModules(build, out, root);

// a size budget for what every start has to read and compile (17.4 MB before the lazy libraries moved out, 6.9 MB after the updater, QR code and acorn moved too)
// (7.5 until 2026-12-05: the engine's own code reached it (eval 1.0 MB, mcp-server 0.65, runner 0.6, ai 0.5, import 0.5 …; the only
// libraries inside are grpc-js and protobufjs, 0.8 MB together). No dependency was added; the gate still catches one.)
// (7.7 until the protocol steps of 2026-12-05: redis, nats, amqp, stomp, kafka with the schema registry, ftp, ldap, mail, the XML Schema
// validator and the JMeter export are 0.5 MB of the engine's own code, all hand-written clients with no library. Measured with esbuild's
// metafile: still no dependency inside but grpc-js and protobufjs. If start-up time matters more than one file, these load on first use next.)
const MAIN_BUDGET_MB = 8.2;
const mb = (f) => statSync(join(out, f)).size / 1048576;
console.log(`built electron main (${mb('main.cjs').toFixed(1)} MB), CLI (${mb('cli.cjs').toFixed(1)} MB), preload and web bridge`);
if (mb('main.cjs') > MAIN_BUDGET_MB) {
  console.error(`dist-electron/main.cjs is ${mb('main.cjs').toFixed(1)} MB, over the ${MAIN_BUDGET_MB} MB budget: a new dependency was bundled eagerly (add it to LAZY_MODULES in scripts/esbuild-options.mjs if it is loaded on first use)`);
  process.exit(1);
}
