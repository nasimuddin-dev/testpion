/** Simulations: several mocks started together (`mock up`), and for the length of a run (`--simulation` of test, run, run-collection and send). */
import type { Command } from 'commander';
import { ApsError, findSimulation, listSimulations, startSimulation, type RunningService, type RunningSimulation, type SimulationFile } from '@testpion/core';
import { EXIT, green, red, yellow, dim, bold, cyan, CliError, onStopSignals, printJson, withWorkspace, WORKSPACE_OPTION } from '../shared.js';
import { emitEvent } from '../output.js';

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

const listed = ({ file, name, description, services, problem }: SimulationFile) => ({ file, name, ...(description ? { description } : {}), services, ...(problem ? { problem } : {}) });

export function registerMockUpCommand(program: Command): void {
  program
    .command('mock-up')
    .description('start the mocks of a simulation together, on localhost until Ctrl+C: the services listed in mocks/<name>.simulation.yaml (collections, GraphQL, gRPC, WebSocket, MCP, and services that stay real), each with the variable that holds its address\nwithout a name: list the simulations of the workspace')
    .argument('[name]', 'simulation: its name or its file')
    .option(...WORKSPACE_OPTION)
    .option('-q, --quiet', 'do not log requests')
    .option('--json', 'machine-readable output: the services and their variables first, then one line per request to a collection')
    .action(async (name: string | undefined, o: { workspace?: string; quiet?: boolean; json?: boolean }) => {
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
        let sim: RunningSimulation;
        try {
          sim = await startSimulation(store, findSimulation(store, name), {
            onRequest: (s, e) => {
              if (o.json) return emitEvent('request', { service: s.name, method: e.method, path: e.path, status: e.status, ...(e.example ? { example: e.example } : {}), ...(e.forwarded ? { forwarded: true } : {}), ms: e.ms });
              if (o.quiet) return;
              const status = e.example === 'fault' ? yellow(e.status ? String(e.status) : 'dropped') : e.status < 400 ? green(String(e.status)) : e.example ? yellow(String(e.status)) : red(String(e.status));
              console.log(`${dim(new Date().toLocaleTimeString())} ${s.name}  ${e.method} ${e.path} ${status} ${e.example ? dim(e.example) : e.forwarded ? cyan('forwarded') : red('no matching example')}`);
            },
          });
        } catch (e) {
          throw configError(e);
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
