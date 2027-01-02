import { readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Parts of the engine that most sessions never use, built into one file a group (dist-electron/lazy/engine-<group>.cjs) and read at
 * first use instead of at every start. Nothing changes in the source: a module of a group is imported as always, and the bundle gets a
 * stand-in whose exports load the file when one of them is used.
 *
 * The rest of the engine must stay ONE instance (an ApsError made in a group is `instanceof` the app's ApsError, the network policy is
 * the app's), so a group's imports from outside it are not bundled into its file: they are the running bundle's modules, which the
 * bundle's entry hands over (`globalThis[Symbol.for('testpion.engine')]`).
 *
 * A module belongs in a group when it is used as functions, on demand. One whose exports are read while the app starts would load the
 * file at every start and save nothing: tests/unit/lazy-engine.test.ts starts the bundle and says so.
 */
const core = fileURLToPath(new URL('../../../packages/core/dist/', import.meta.url));
const dirModules = (dir, except = []) => readdirSync(join(core, dir)).filter((f) => f.endsWith('.js') && !except.includes(f)).map((f) => `${dir}/${f}`);

export const LAZY_ENGINE = {
  // importing and exporting other tools' files
  // (convert-api.js stays: the MCP server lists its tool names in a schema at the start)
  import: dirModules('import', ['convert-api.js']),
  // a load test as a JMeter plan
  jmx: ['load/jmx-export.js', 'load/jmx-export-load.js'],
  // what is made from an API definition when somebody asks for it: fuzzing, tests, flows, an overlay applied, a collection described
  openapi: ['fuzz', 'fuzz-stateful', 'tests-from-spec', 'flows-from-spec', 'overlay', 'from-collection'].map((f) => `openapi/${f}.js`),
  // the Debugger's sessions as files: Fiddler's, a bundle to share, a failed run to reproduce, two sessions compared
  sessions: ['farx', 'saz', 'saz-export', 'bundle', 'share-bundle', 'repro', 'session-diff', 'har-annotate'].map((f) => `debugger/${f}.js`),
  // jq filters: a check, an extractor or `send --jq` that has one
  jq: ['util/jq.js'],
  // mock servers that are started by hand (a collection's own mock stays: generated flows are checked against it)
  mocks: ['simulation', 'grpc-mock', 'graphql-mock', 'ws-mock', 'asyncapi-mock'].map((f) => `mock/${f}.js`),
  // what one kind of step speaks: reading a mailbox, NATS streams, agents over A2A
  wire: ['samplers/mail-imap.js', 'samplers/mail-pop3.js', 'samplers/nats-jetstream.js', 'protocols/a2a/client.js'],
  // load tests from several machines
  agents: ['load/agents.js'],
  // recording a browser into a flow (its page script is the step's, which stays)
  record: ['record/browser-record.js', 'record/browser-record-script.js'],
};

const HOST = "globalThis[Symbol.for('testpion.engine')]";
const slash = (p) => p.replaceAll('\\', '/');
const idOf = (path) => slash(path).slice(slash(core).length);
const inCore = (path) => slash(path).startsWith(slash(core));
const groupOf = new Map(Object.entries(LAZY_ENGINE).flatMap(([g, list]) => list.map((m) => [m, g])));

/** The build of one group's file. `lazyModules`: names of the libraries that are lazy files themselves (beside this one). */
function groupBuild(group, options, lazyModules, hosts) {
  return {
    ...options,
    sourcemap: false,
    stdin: { contents: `module.exports = {\n${LAZY_ENGINE[group].map((m) => `  ${JSON.stringify(m)}: require(${JSON.stringify(slash(join(core, m)))}),`).join('\n')}\n};`, resolveDir: core, loader: 'js' },
    plugins: [
      {
        name: 'engine-group',
        setup(build) {
          const host = (id) => (hosts.add(id), { path: id, namespace: 'engine-host' });
          build.onResolve({ filter: /^@testpion\/shared$/ }, () => host('@testpion/shared'));
          build.onResolve({ filter: /^\.\.?\// }, (args) => {
            const path = resolve(dirname(args.importer), args.path);
            return inCore(path) && groupOf.get(idOf(path)) !== group ? host(idOf(path)) : undefined;
          });
          build.onLoad({ filter: /.*/, namespace: 'engine-host' }, (args) => ({ contents: `module.exports = ${HOST}[${JSON.stringify(args.path)}];`, loader: 'js' }));
          build.onResolve({ filter: /^[^./]/ }, (args) => (lazyModules.has(args.path) ? { path: `./${lazyModules.get(args.path)}`, external: true } : undefined));
        },
      },
    ],
  };
}

/** What the groups take from the rest of the engine (found by building them once, without writing). */
let hostsFound;
const hostModules = (build, options, lazyModules) =>
  (hostsFound ??= (async () => {
    const hosts = new Set();
    for (const g of Object.keys(LAZY_ENGINE)) await build({ ...groupBuild(g, options, lazyModules, hosts), write: false });
    // (a module of another group is reached through its stand-in)
    return [...hosts].sort();
  })());

/** esbuild plugin for a bundle that holds the whole engine (the app, its CLI, the web bridge). */
export function lazyEnginePlugin(options, lazyModules) {
  return {
    name: 'lazy-engine',
    async setup(build) {
      const hosts = await hostModules(build.esbuild.build, options, lazyModules);
      build.onResolve({ filter: /^\.\.?\/.*\.js$/ }, (args) => {
        const path = resolve(args.resolveDir, args.path);
        return inCore(path) && groupOf.has(idOf(path)) ? { path: idOf(path), namespace: 'lazy-engine' } : undefined;
      });
      build.onLoad({ filter: /.*/, namespace: 'lazy-engine' }, async (args) => {
        const names = Object.keys(await import(pathToFileURL(join(core, args.path)).href));
        const load = `require(${JSON.stringify(`./lazy/engine-${groupOf.get(args.path)}.cjs`)})[${JSON.stringify(args.path)}]`;
        return { contents: `const m = () => ${load};\nmodule.exports = {\n${names.map((n) => `  get ${n}() { return m().${n}; },`).join('\n')}\n};`, loader: 'js', resolveDir: core };
      });
      build.onResolve({ filter: /^\.\/lazy\/engine-[\w-]+\.cjs$/ }, (args) => ({ path: args.path, external: true }));
      // the entry hands the shared modules over; the imports for it come last, so the order the engine is evaluated in stays the same
      // (esbuild names a file by its real path: a folder reached through a link, as macOS's /var, is still the entry)
      const entries = new Set([build.initialOptions.entryPoints].flat().map((p) => slash(realpathSync(resolve(p)))));
      build.onLoad({ filter: /\.ts$/ }, async (args) => {
        if (!entries.has(slash(realpathSync(args.path)))) return undefined;
        const { readFile } = await import('node:fs/promises');
        const from = (id) => slash(id === '@testpion/shared' ? fileURLToPath(new URL('../../../packages/shared/dist/index.js', import.meta.url)) : join(core, id));
        const imports = hosts.map((id, i) => `import * as __engine${i} from ${JSON.stringify(from(id))};`).join('\n');
        const handOver = `${HOST} = { ${hosts.map((id, i) => `${JSON.stringify(id)}: __engine${i}`).join(', ')} };`;
        // before the entry's own first statement (which may use a group), on the same line so line numbers stay; a #! line stays first
        const [, shebang, source] = /^(#!.*\n)?([\s\S]*)$/.exec(await readFile(args.path, 'utf8'));
        return { contents: `${shebang ?? ''}${handOver} ${source}\n${imports}\n`, loader: 'ts' };
      });
    },
  };
}

/** Builds every group into `<outDir>/lazy/`. */
export const buildLazyEngine = (build, outDir, options, lazyModules) => Promise.all(Object.keys(LAZY_ENGINE).map((g) => build({ ...groupBuild(g, options, lazyModules, new Set()), outfile: `${outDir}/lazy/engine-${g}.cjs` })));
