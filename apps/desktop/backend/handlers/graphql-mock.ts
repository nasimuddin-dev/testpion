/**
 * RPC handlers: the GraphQL mock of the app (the **Mock** button of a GraphQL tab). One runs per workspace session, for all
 * tabs; its requests are in the Debugger's list like those of the other mocks, and the window hears when it changes.
 */
import { describeMockFaults, parseMockFaults, schemaFromText, startGraphQLMockServer, type GraphQLMockServer, type MockFaults } from '@testpion/core';
import type { Backend, Handlers } from '../backend.js';
import { recordIncoming } from './debugger.js';

interface State {
  /** The server the numbers are of: another one starts from nothing. */
  server?: GraphQLMockServer;
  faults?: MockFaults;
  requests: number;
  faulted: number;
  /** Starts and stops, one after the other (two at once would each keep a mock of their own). */
  turn: Promise<unknown>;
  tell?: ReturnType<typeof setTimeout>;
}

const state = new WeakMap<Backend, State>(); // bounded: weak, one entry per live backend
const of = (be: Backend): State => {
  let s = state.get(be);
  if (!s) state.set(be, (s = { turn: Promise.resolve(), requests: 0, faulted: 0 }));
  return s;
};
function inTurn<T>(be: Backend, fn: () => Promise<T>): Promise<T> {
  const s = of(be);
  const mine = s.turn.then(fn, fn);
  s.turn = mine.catch(() => undefined);
  return mine;
}
/** The window hears of the requests a few times a second, not of each. */
const EVENT_MS = 250;

export function graphqlMockHandlers(be: Backend): Handlers {
  const status = () => {
    const m = be.gqlMock;
    if (!m) return null;
    const s = of(be);
    const mine = s.server === m ? s : undefined;
    return { url: m.url, port: m.port, requests: mine?.requests ?? 0, faulted: mine?.faulted ?? 0, ...(mine?.faults ? { faults: describeMockFaults(mine.faults) } : {}), ...(m.earlyRetries ? { earlyRetries: m.earlyRetries } : {}), ...(m.gaveUp ? { gaveUp: m.gaveUp } : {}) };
  };
  const changed = () => be.host.emit('gql.mock.changed', {});
  return {
    /** Serve fake data for a schema on localhost. One that runs takes the new schema, and keeps its address and its faults. */
    'gql.mock.start': ({ sdl, port, overrides, faults }: { sdl: string; port?: number; overrides?: Record<string, Record<string, unknown>>; faults?: Record<string, unknown> }) =>
      inTurn(be, async () => {
        const schema = schemaFromText(sdl);
        if (be.gqlMock) {
          be.gqlMock.update(schema, { overrides });
          changed();
          return status();
        }
        const bad = parseMockFaults(faults, true);
        const s = of(be);
        Object.assign(s, { server: undefined, faults: bad, requests: 0, faulted: 0 });
        const server: GraphQLMockServer = await startGraphQLMockServer(schema, {
          port: port ?? 0,
          overrides,
          faults: bad,
          onRequest: (e) => {
            if (be.gqlMock !== server) return;
            s.requests++;
            if (e.example === 'fault') s.faulted++;
            recordIncoming(be, { collectionId: '', server: 'GraphQL mock', base: server.url, method: e.method, path: e.path, status: e.status, example: e.example, query: e.query, headers: e.headers, body: e.body, responseHeaders: e.responseHeaders, responseBody: e.responseBody, ms: e.ms });
            s.tell ??= setTimeout(() => ((s.tell = undefined), changed()), EVENT_MS);
            s.tell.unref?.();
          },
        });
        s.server = be.gqlMock = server;
        changed();
        return status();
      }),
    'gql.mock.stop': () =>
      inTurn(be, async () => {
        const was = be.gqlMock;
        be.gqlMock = undefined;
        await was?.close();
        changed();
      }),
    'gql.mock.status': status,
  };
}
