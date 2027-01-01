import { readFileSync } from 'node:fs';
import { ApsError } from '../../errors.js';
import { findSimulation, listSimulations, startSimulation, type RunningSimulation } from '../../mock/simulation.js';
import { setEnvironmentVariables } from '../../storage/env-edit.js';
import type { WorkspaceStore } from '../../storage/workspace.js';
import { loadMcpMock, mockServeCommands, mockToolsList } from '../mcp-mock.js';
import { str, type Tool } from '../tool.js';

/**
 * MCP mocks as toolsets: an agent designs the tools of a server that does not exist yet in a `*.mcp-mock.yaml` file
 * (the app's Tools tab does the same), and reads them back from here. A simulation starts several mocks together; it runs
 * in this server until it is stopped or the client is gone.
 */
export function mockTools(d: { store: WorkspaceStore; onClose?(stop: () => Promise<unknown>): void }): Tool[] {
  let running: { file: string; sim: RunningSimulation } | undefined;
  /** Starts and stops, one after the other: two at once would each keep a simulation of their own. */
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const mine = turn.then(fn, fn);
    turn = mine.catch(() => undefined);
    return mine;
  };
  const stop = async () => {
    const was = running;
    running = undefined;
    await was?.sim.close();
  };
  d.onClose?.(() => inTurn(stop));
  const status = () => (running ? { running: running.sim.name, file: running.file, services: running.sim.services(), variables: running.sim.variables } : { running: false });
  return [
    {
      name: 'mock_tools',
      description:
        'The tools of an MCP mock definition (a *.mcp-mock.yaml file in the workspace, usually under mocks/): name, description, arguments (required ones marked *), input schema and how each answers (text, json, content or a script), plus the commands that serve the file (stdio and HTTP). list_mcp_servers shows the mock servers with their file.',
      inputSchema: { type: 'object', properties: { file: str('The mock file, relative to the workspace (e.g. mocks/weather.mcp-mock.yaml)') }, required: ['file'] },
      run: (a) => {
        const file = String(a.file ?? '');
        const def = loadMcpMock(readFileSync(d.store.safePath(file), 'utf8'));
        return {
          file,
          name: def.name,
          instructions: def.instructions,
          tools: mockToolsList(def),
          resources: (def.resources ?? []).map((r) => r.uri),
          prompts: (def.prompts ?? []).map((p) => p.name),
          serve: mockServeCommands(file),
        };
      },
    },
    {
      name: 'simulation',
      write: true,
      description:
        'Start, on localhost, the mocks a file mocks/<name>.simulation.yaml lists. File: name, services: [{name, one of collection (its saved examples) | graphql | grpc | websocket | mcp (a file) | real (URL), variable, port, delayMs, stateful, fallback, faults {errorRate, errorStatus, dropRate, jitterMs, failFirst: n, retryAfter: s, rateLimit: 60/min | 100 total [per client | path | header x]}}]. Answers addresses by variable; status counts earlyRetries (again before Retry-After), gaveUp.',
      inputSchema: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['list', 'start', 'status', 'stop'] }, name: str('With start: its name or file'), environment: str('With start: put the addresses in this environment (made when missing), to run with') },
        required: ['action'],
      },
      run: (a) => {
        if (a.action === 'list') return { simulations: listSimulations(d.store), ...status() };
        if (a.action === 'status') return status();
        if (a.action === 'stop') return inTurn(async () => (await stop(), status()));
        if (a.action !== 'start') throw new ApsError('ValidationError', 'action is list, start, status or stop');
        const found = findSimulation(d.store, String(a.name ?? ''));
        const environment = a.environment ? String(a.environment) : undefined;
        // addresses on this computer never go into the settings of a real deployment
        if (environment && d.store.getEnvironment(environment)?.isProduction) throw new ApsError('ConfigurationError', `"${environment}" is a production environment: give another one for the addresses of a simulation`);
        return inTurn(async () => {
          await stop(); // first: the next one may use the same ports
          running = { file: found.file, sim: await startSimulation(d.store, found) };
          if (environment) {
            try {
              setEnvironmentVariables(d.store, environment, running.sim.variables, { create: true });
            } catch (e) {
              await stop();
              throw e;
            }
          }
          return { ...status(), ...(environment ? { environment } : {}) };
        });
      },
    },
  ];
}
