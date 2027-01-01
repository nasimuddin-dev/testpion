/** Simulations: several mocks started together (`mock up`), and for the length of a run (`--simulation` of test, run, run-collection and send). */
import type { Command } from 'commander';
import { ApsError, findSimulation, listSimulations, startSimulation, type RunningService, type RunningSimulation, type SimulationFile } from '@testpion/core';
import { EARLY_RETRY, GAVE_UP, EXIT, green, red, yellow, dim, bold, cyan, CliError, onStopSignals, printJson, withWorkspace, WORKSPACE_OPTION } from '../shared.js';
import { cli, emitEvent } from '../output.js';
import { runChildCommand } from '../child-command.js';

/** The option every command that runs something against the services takes. */
export const SIMULATION_OPTION: [string, string] = ['--simulation <name>', 'start the mocks of this simulation (mocks/<name>.simulation.yaml) first, give the run their addresses as variables, and stop them afterwards'];

/** What the definition gets wrong, or a port in use, is a configuration error (exit 2), not a crash. */
const configError = (e: unknown): unknown => {
  if (!(e instanceof ApsError)) return e;
  return Object.assign(new CliError(e.message, EXIT.CONFIG_ERROR), e.suggestions.length ? { hint: e.suggestions.join(' ') } : {});
};

const sourceOf = (s: { source: string | string[] }) => (Array.isArray(s.source) ? s.source.join(', ') : s.source);

function describe(s: RunningService): string {
  const bits = [s.kind === 'real' ? 'the real service' : `${s.kind === 'collection' ? 'collection ' : ''}${sourceOf(s)}`, s.routes !== undefined ? `${s.routes} example${s.routes === 1 ? '' : 's'}` : '', s.stateful ? 'stateful' : '', s.faults ? yellow(s.faults) : ''];
  return `${s.name}  ${cyan(s.url)}  ${dim(`{{${s.variable}}} · `)}${bits.filter(Boolean).join(dim(' · '))}`;
}

/**
 * Run `fn` while a simulation is up: its addresses are runtime variables, under the ones the person gave with --var.
 * Without --simulation, `fn` runs as it is.
 */
export async function withSimulation<O extends { simulation?: string; workspace?: string; var?: Record<string, string>; quiet?: boolean; json?: boolean }>(o: O, fn: (o: O) => Promise<number>): Promise<number> {
  if (o.simulation === undefined) return fn(o);
  return withWorkspace(o.workspace, async (store) => {
    let sim: RunningSimulation;
    try {
      sim = await startSimulation(store, findSimulation(store, o.simulation!));
    } catch (e) {
      throw configError(e);
    }
    try {
      // (stderr: what the command prints on stdout stays its own)
      if (!o.quiet && !o.json) {
        console.error(bold(`Simulation: ${sim.name}`));
        for (const s of sim.services()) console.error(`  ${describe(s)}`);
      }
      return await fn({ ...o, var: { ...sim.variables, ...o.var } });
    } finally {
      await sim.close();
    }
  });
}

/**
 * The addresses as environment variables of a command: `paymentsUrl` as it is and as `PAYMENTS_URL`. Only names that say
 * they are an address: the file comes with the workspace, and a variable called `NODE_OPTIONS` or `HTTPS_PROXY` would
 * change what the command does. The others are `left`: `{{name}}` in the command still gives them.
 */
export function addressEnvironment(variables: Record<string, string>): { env: Record<string, string>; left: string[] } {
  const env: Record<string, string> = {};
  const left: string[] = [];
  for (const [name, url] of Object.entries(variables)) {
    const upper = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
    if (!/(^|_)(URL|URI|ADDRESS|ADDR|HOST|ENDPOINT)$/.test(upper)) {
      left.push(name);
      continue;
    }
    if (/^\w+$/.test(name)) env[name] = url;
    env[upper] = url;
  }
  return { env, left };
}

/** `mock up <name> -- <command>`: the command runs while the simulation is up. Its output is its own, so what is said here goes to stderr. */
async function runWith(sim: RunningSimulation, command: string[], quiet: boolean, failOnEarlyRetry: boolean): Promise<number> {
  const { env, left } = addressEnvironment(sim.variables);
  if (!quiet) {
    console.error(bold(`Simulation: ${sim.name}`));
    for (const s of sim.services()) console.error(`  ${describe(s)}`);
    console.error(dim(`Environment variables: ${Object.keys(env).filter((k) => k === k.toUpperCase()).join(', ') || 'none'}`));
    if (left.length) console.error(yellow(`Not an environment variable, because the name does not end in Url, Host, Address or Endpoint: ${left.join(', ')}. Write {{${left[0]}}} in the command for its address.`));
  }
  const words = command.map((w) => w.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (all, name: string) => (Object.hasOwn(sim.variables, name) ? sim.variables[name]! : all)));
  cli.canJson = false; // (the exit code is the command's: no hint about TestPion's own errors after it)
  const code = await runChildCommand('mock up', words, env);
  if (!quiet) {
    const counted = sim.services().filter((s) => s.requests !== undefined);
    if (counted.length) console.error(dim(`Simulation: ${counted.map((s) => `${s.name} answered ${s.requests}`).join(', ')}`));
  }
  const early = sim.services().filter((s) => s.earlyRetries);
  for (const s of early) if (!quiet || failOnEarlyRetry) console.error((failOnEarlyRetry ? red : yellow)(`${s.name}: ${s.earlyRetries} request${s.earlyRetries === 1 ? '' : 's'} ${EARLY_RETRY}`));
  for (const s of sim.services()) if (s.gaveUp && !quiet) console.error(yellow(`${s.name}: ${s.gaveUp} request${s.gaveUp === 1 ? '' : 's'} ${GAVE_UP}`));
  return early.length && failOnEarlyRetry && code === 0 ? EXIT.TEST_FAILURE : code;
}

const listed = ({ file, name, description, services, problem }: SimulationFile) => ({ file, name, ...(description ? { description } : {}), services, ...(problem ? { problem } : {}) });

export function registerMockUpCommand(program: Command): void {
  program
    .command('mock-up')
    .description('start the mocks of a simulation together, on localhost until Ctrl+C: the services listed in mocks/<name>.simulation.yaml (collections, GraphQL, gRPC, WebSocket, MCP, and services that stay real), each with the variable that holds its address\nwithout a name: list the simulations of the workspace\nwith a command after --: run it while they are up, with their addresses as environment variables (paymentsUrl and PAYMENTS_URL), then stop them and end with its exit code')
    .argument('[name]', 'simulation: its name or its file')
    .argument('[command...]', 'a command to run while the services are up, e.g. -- npm test ({{paymentsUrl}} in it becomes the address)')
    .option(...WORKSPACE_OPTION)
    .option('-q, --quiet', 'do not log requests')
    .option('--fail-on-early-retry', 'with a command: end with exit code 1 when a request that a rate limit refused came again before the wait of Retry-After was over')
    .option('--json', 'machine-readable output: the services and their variables first, then one line per request to a collection or GraphQL service')
    .action(async (name: string | undefined, command: string[], o: { workspace?: string; quiet?: boolean; json?: boolean; failOnEarlyRetry?: boolean }) => {
      await withWorkspace(o.workspace, async (store, ephemeral) => {
        if (ephemeral) throw new CliError('No workspace found: run inside a workspace folder or pass -w <name|path>', EXIT.CONFIG_ERROR);
        if (!name) {
          const all = listSimulations(store);
          if (o.json) return printJson({ simulations: all.map(listed) });
          if (!all.length) return void console.log('No simulations yet: a file mocks/<name>.simulation.yaml lists the services to start together.');
          for (const s of all) {
            console.log(`${bold(s.name)} ${dim(s.file)}`);
            if (s.problem) console.log(red(`  ${s.problem}`));
            for (const x of s.services) console.log(`  ${x.name}  ${dim(`${x.kind} ${sourceOf(x)} · {{${x.variable}}}${x.port ? ` · port ${x.port}` : ''}`)}`);
          }
          return;
        }
        if (command.length && o.json) throw new CliError('--json and a command cannot be used together: the output is the command\'s own', EXIT.CONFIG_ERROR);
        let sim: RunningSimulation;
        try {
          const found = findSimulation(store, name);
          if (o.failOnEarlyRetry && !command.length) throw new CliError('--fail-on-early-retry needs a command after --: testpion mock up <name> --fail-on-early-retry -- npm test', EXIT.CONFIG_ERROR);
          // (a check that can never fail would look like one that passed)
          if (o.failOnEarlyRetry && !found.services.some((s) => s.kind !== 'grpc' && (s.faults?.rateLimit || s.faults?.retryAfter))) throw new CliError(`--fail-on-early-retry: no collection or GraphQL service of "${found.name}" has a rate limit (faults: { rateLimit: 5/10s }) or asks to wait (faults: { failFirst: 2, retryAfter: 1 })`, EXIT.CONFIG_ERROR);
          sim = await startSimulation(store, found, {
            onRequest: (s, e) => {
              if (command.length) return;
              if (o.json) return emitEvent('request', { service: s.name, method: e.method, path: e.path, status: e.status, ...(e.example ? { example: e.example } : {}), ...(e.forwarded ? { forwarded: true } : {}), ...(e.early ? { early: true } : {}), ms: e.ms });
              if (o.quiet) return;
              const status = e.example === 'fault' ? yellow(e.status ? String(e.status) : 'dropped') : e.status < 400 ? green(String(e.status)) : e.example ? yellow(String(e.status)) : red(String(e.status));
              console.log(`${dim(new Date().toLocaleTimeString())} ${s.name}  ${e.method} ${e.path} ${status} ${e.early ? red(EARLY_RETRY) : e.example ? dim(e.example) : e.forwarded ? cyan('forwarded') : red('no matching example')}`);
            },
          });
        } catch (e) {
          throw configError(e);
        }
        if (command.length) {
          try {
            process.exitCode = await runWith(sim, command, !!o.quiet, !!o.failOnEarlyRetry);
          } finally {
            await sim.close();
          }
          return;
        }
        if (o.json) emitEvent('listening', { simulation: sim.name, services: sim.services(), variables: sim.variables });
        else {
          console.log(bold(`Simulation: ${sim.name}`));
          for (const s of sim.services()) console.log(`  ${describe(s)}`);
          console.log(dim('Press Ctrl+C to stop them all.'));
        }
        await new Promise<void>((done) => {
          const off = onStopSignals(() => {
            off();
            void sim.close().then(done, done);
          });
        });
      });
    });
}
