/**
 * RPC handlers: simulations (mocks/<name>.simulation.yaml), the mocks an application needs, started and stopped together.
 * One runs per workspace session; it is in the status bar's Running list and is closed with the workspace (extra-mocks.ts).
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ApsError, atomicWriteAsync, collectMockRoutes, listSimulations, parseSimulation, setEnvironmentVariables, simulationText, startSimulation, type RunningSimulation } from '@testpion/core';
import type { Backend, Handlers } from '../backend.js';
import { recordIncoming } from './debugger.js';

interface State {
  running?: { file: string; sim: RunningSimulation };
  /** Starts and stops, one after the other (two at once would each keep a simulation of their own). */
  turn: Promise<unknown>;
  tell?: ReturnType<typeof setTimeout>;
}

const state = new WeakMap<Backend, State>(); // bounded: weak, one entry per live backend
const of = (be: Backend): State => {
  let s = state.get(be);
  if (!s) state.set(be, (s = { turn: Promise.resolve() }));
  return s;
};
function inTurn<T>(be: Backend, fn: () => Promise<T>): Promise<T> {
  const s = of(be);
  const mine = s.turn.then(fn, fn);
  s.turn = mine.catch(() => undefined);
  return mine;
}

/** The environment the addresses go into ("Use in an environment"). */
const ENVIRONMENT = 'Simulation';
const FILE = /^mocks\/[^/\\]+\.simulation\.(ya?ml|json)$/i;
/** The window hears of the requests a few times a second, not of each. */
const EVENT_MS = 250;

const stopNow = async (s: State): Promise<void> => {
  const was = s.running;
  s.running = undefined;
  clearTimeout(s.tell);
  s.tell = undefined;
  await was?.sim.close();
};

/** The running one, for the status bar's list. */
export function simulationItems(be: Backend): Array<{ kind: 'simulation'; id: string; label: string; detail: string }> {
  const r = state.get(be)?.running;
  return r ? [{ kind: 'simulation', id: 'simulation', label: `Simulation ${r.sim.name}`, detail: `${r.sim.services().length} services` }] : [];
}

/** Its mocks follow their collections: new or edited examples are served straight away. */
export function refreshSimulation(be: Backend, collectionId: string): void {
  const r = state.get(be)?.running;
  if (!r) return;
  try {
    r.sim.update(be.ws.getCollection(collectionId));
  } catch {
    /* the collection was deleted: its last examples are served until the simulation is stopped */
  }
}

export async function closeSimulation(be: Backend): Promise<void> {
  if (state.has(be)) await inTurn(be, () => stopNow(of(be)));
}

const checkedFile = (file: string): string => {
  if (!FILE.test(file ?? '')) throw new ApsError('ValidationError', `Not a simulation of this workspace: ${file ?? ''}`);
  return file;
};

export function simulationHandlers(be: Backend): Handlers {
  const status = () => {
    const r = of(be).running;
    return r ? { file: r.file, name: r.sim.name, services: r.sim.services(), variables: r.sim.variables } : null;
  };
  const read = (file: string): string | undefined => {
    const full = be.ws.safePath(checkedFile(file));
    return existsSync(full) ? readFileSync(full, 'utf8') : undefined;
  };
  return {
    'mock.simulation.list': () => listSimulations(be.ws).map(({ file, name, services, problem }) => ({ file, name, services: services.length, ...(problem ? { problem } : {}) })),
    'mock.simulation.status': status,
    /** A definition's text; without a file, what a new one starts as: every collection that has saved examples. */
    'mock.simulation.read': ({ file }: { file?: string }) => {
      if (file) {
        const text = read(file);
        if (text === undefined) throw new ApsError('ConfigurationError', `${file} is not there any more`);
        return { file, text };
      }
      const withExamples = be.ws.listCollections().filter((c) => {
        try {
          return !c.problem && collectMockRoutes(be.ws.getCollection(c.id)).length > 0;
        } catch {
          return false;
        }
      });
      return { text: simulationText('New simulation', withExamples.length ? withExamples : [{ name: 'My collection' }]) };
    },
    /** A definition checked without starting anything: what the dialog shows while it is typed. */
    'mock.simulation.check': ({ text }: { text: string }) => {
      const d = parseSimulation(text);
      return { name: d.name, services: d.services.map(({ name, kind, variable }) => ({ name, kind, variable })) };
    },
    /**
     * Keep a definition: a new one in a file named after it. `was` is the text the window read: a file that was changed
     * by someone else since (git, an agent, an editor) is not overwritten.
     */
    'mock.simulation.save': async ({ file, text, was }: { file?: string; text: string; was?: string }) => {
      const d = parseSimulation(text);
      let to = file && checkedFile(file);
      if (to) {
        const now = read(to);
        if (now !== undefined && was !== undefined && now !== was && now !== text) throw new ApsError('ConflictError', `${to} was changed outside this window`, { suggestions: ['Copy what you typed, open the simulation again and make the change there.'] });
      } else {
        const slug = d.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'simulation';
        const taken = new Set(listSimulations(be.ws).map((s) => s.file.toLowerCase()));
        for (let n = 1; !to || taken.has(to); n++) to = `mocks/${slug}${n > 1 ? `-${n}` : ''}.simulation.yaml`;
      }
      const full = be.ws.safePath(to);
      mkdirSync(dirname(full), { recursive: true });
      await atomicWriteAsync(full, text);
      return { file: to };
    },
    /** Start every service of a saved simulation, or none. A running one is stopped first (the next may use its ports). */
    'mock.simulation.start': ({ file }: { file: string }) =>
      inTurn(be, async () => {
        const text = read(file);
        if (text === undefined) throw new ApsError('ConfigurationError', `${file} is not there any more`);
        const def = parseSimulation(text);
        const s = of(be);
        await stopNow(s);
        const tell = () => {
          s.tell ??= setTimeout(() => {
            s.tell = undefined;
            be.host.emit('simulation.event', {});
          }, EVENT_MS);
          s.tell.unref?.();
        };
        const sim = await startSimulation(be.ws, def, {
          onActivity: tell,
          onRequest: (service, e, at) =>
            recordIncoming(be, { collectionId: at.collectionId ?? '', server: `${def.name}: ${service.name}`, base: at.url, method: e.method, path: e.path, status: e.status, example: e.example, forwarded: e.forwarded, query: e.query, headers: e.headers, body: e.body, responseHeaders: e.responseHeaders, responseBody: e.responseBody, ms: e.ms }),
        });
        s.running = { file, sim };
        be.logger.info(`Simulation ${sim.name} started`, { services: sim.services().length });
        return status();
      }),
    'mock.simulation.stop': () => inTurn(be, async () => (await stopNow(of(be)), true)),
    /** The addresses as variables of the environment "Simulation" (made when missing): requests and tests that use them go to the mocks. */
    'mock.simulation.useInEnvironment': () => {
      const r = of(be).running;
      if (!r) throw new ApsError('ValidationError', 'The simulation is not running');
      if (be.ws.getEnvironment(ENVIRONMENT)?.isProduction) throw new ApsError('ConfigurationError', `"${ENVIRONMENT}" is a production environment: rename it first`);
      return { environment: setEnvironmentVariables(be.ws, ENVIRONMENT, r.sim.variables, { create: true }).name };
    },
  };
}
