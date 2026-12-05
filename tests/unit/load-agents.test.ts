import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createServer as createTlsServer, request as httpsRequest } from 'node:https';
import type { ClientRequest } from 'node:http';
import { createHash, X509Certificate } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  agentShareOfUsers,
  checkAgentRun,
  ENGINE_VERSION,
  isThisMachine,
  loadAgentInfo,
  localAddresses,
  newLoadAgentIdentity,
  parseLoadAgent,
  parseLoadAgents,
  runLoadAnywhere,
  runLoadOnAgents,
  spreadFeed,
  startLoadAgent,
  type HttpRequestSpec,
  type LoadAgent,
  type LoadTestConfig,
} from '../../packages/core/src/index.js';

let server: Server;
let base: string;
let hits = 0;
let slow = false;
const agents: LoadAgent[] = [];
const events: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    hits++;
    const end = () => res.writeHead(req.url === '/bad' ? 500 : 200, { 'content-type': 'application/json' }).end('{"ok":true}');
    if (slow) setTimeout(end, 20);
    else end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (let i = 0; i < 2; i++) agents.push(await startLoadAgent({ port: 0, host: '127.0.0.1', maxVus: 40, maxDurationSec: 60, onEvent: (e) => void events.push(`${i}:${e.type}${e.type === 'refused' ? `:${e.why}` : ''}`) }));
}, 60_000);
afterAll(async () => {
  await Promise.all(agents.map((a) => a.close()));
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
});

const ref = (a: LoadAgent) => parseLoadAgent(`127.0.0.1:${a.port}=${a.code}`);
const http = (path = '/x', more: Partial<LoadTestConfig> = {}): LoadTestConfig => ({ target: { kind: 'http', request: { method: 'GET', url: `${base}${path}` } }, virtualUsers: 4, durationSec: 30, iterationsPerUser: 5, ...more });

describe('load agents', () => {
  it('reads how an agent is given', () => {
    const fp = 'ab'.repeat(32);
    expect(parseLoadAgent(`runner-2:7500=${'t'.repeat(20)}.${fp}`)).toEqual({ host: 'runner-2', port: 7500, token: 't'.repeat(20), fingerprint: fp });
    expect(parseLoadAgent(`10.0.0.7=${'t'.repeat(20)}.${fp.toUpperCase()}`)).toMatchObject({ host: '10.0.0.7', port: 7411, fingerprint: fp });
    expect(parseLoadAgents(`a=${'t'.repeat(20)}.${fp}, b:1=${'u'.repeat(20)}.${fp}`).map((a) => a.host)).toEqual(['a', 'b']);
    expect(parseLoadAgents(undefined)).toEqual([]);
    expect(() => parseLoadAgent('runner-2:7500')).toThrow(/host:port=code/);
    expect(() => parseLoadAgents([`a=${'t'.repeat(20)}.${fp}`, `a:7411=${'t'.repeat(20)}.${fp}`])).toThrow(/twice/);
    // the secret is not repeated in the message
    try {
      parseLoadAgent('host=secret-token-value');
    } catch (e) {
      expect((e as Error).message).not.toContain('secret-token-value');
    }
  });

  it('the app and an AI agent give agents as texts whose code may be a variable; the code is masked from then on', async () => {
    const { resolveLoadAgents } = await import('../../packages/core/src/index.js');
    const code = `${'t'.repeat(24)}.${'ab'.repeat(32)}`;
    const masked: string[] = [];
    const got = resolveLoadAgents('10.0.0.5={{CODE}} 10.0.0.6:7500={{CODE}}', (t) => t.replaceAll('{{CODE}}', code), { addSecret: (v) => void masked.push(v) });
    expect(got.map((a) => `${a.host}:${a.port}`)).toEqual(['10.0.0.5:7411', '10.0.0.6:7500']);
    expect(masked).toEqual(['t'.repeat(24), 't'.repeat(24)]);
    expect(resolveLoadAgents(undefined, (t) => t)).toEqual([]);
    expect(resolveLoadAgents('  ', (t) => t)).toEqual([]);
    expect(() => resolveLoadAgents([1], (t) => t)).toThrow(/agents: is a list/);
    expect(() => resolveLoadAgents('10.0.0.5={{CODE}}', (t) => t)).toThrow(/host:port=code/);
  });

  it('an agent says what it has, to whoever has its code only', async () => {
    const a = agents[0]!;
    const info = await loadAgentInfo(ref(a));
    expect(info).toMatchObject({ busy: false, maxVus: 40 });
    expect(info.generators).toBeGreaterThanOrEqual(1);
    await expect(loadAgentInfo({ ...ref(a), token: 'x'.repeat(24) })).rejects.toThrow(/does not know you/);
    // another certificate than the code's: nothing is sent
    await expect(loadAgentInfo({ ...ref(a), fingerprint: '00'.repeat(32) })).rejects.toThrow(/not the agent of this pairing code/);
    await expect(loadAgentInfo({ ...ref(a), port: 1 })).rejects.toThrow(/cannot be reached|did not answer/);
  });

  it('two agents send a test between them and the numbers add up', async () => {
    hits = 0;
    const seen: number[] = [];
    const snap = await runLoadOnAgents(http(), { onSnapshot: (s) => void seen.push(s.requests) }, agents.map(ref));
    expect(snap.done).toBe(true);
    expect(snap.requests).toBe(20);
    expect(hits).toBe(20);
    expect(snap.errors).toBe(0);
    expect(snap.agents).toBe(2);
    expect(snap.generators).toBe(2);
    expect(snap.latency.count).toBe(20);
    expect(events.filter((e) => e.endsWith(':run')).length).toBe(2);
    expect(agents.every((a) => !a.busy())).toBe(true);
  }, 60_000);

  it('a sequence with failures: per request, with the causes', async () => {
    const requests = [
      { name: 'ok', request: { method: 'GET', url: `${base}/a` } },
      { name: 'bad', request: { method: 'GET', url: `${base}/bad` } },
    ];
    const snap = await runLoadAnywhere({ target: { kind: 'sequence', requests }, virtualUsers: 2, durationSec: 30, iterationsPerUser: 3 }, {}, { agents: agents.map(ref) });
    expect(snap.requests).toBe(12);
    expect(snap.errors).toBe(6);
    expect(snap.perRequest?.map((p) => [p.name, p.requests, p.errors])).toEqual([['ok', 6, 0], ['bad', 6, 6]]);
  }, 60_000);

  it('stopping the controller stops the agents, with what was counted', async () => {
    slow = true;
    try {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 700);
      const t0 = Date.now();
      const snap = await runLoadOnAgents(http('/long', { durationSec: 30, iterationsPerUser: undefined }), { signal: ctrl.signal }, agents.map(ref));
      expect(Date.now() - t0).toBeLessThan(8000);
      expect(snap.requests).toBeGreaterThan(0);
      const before = hits;
      await new Promise((r) => setTimeout(r, 300));
      expect(hits - before).toBeLessThanOrEqual(8); // nothing goes on being sent
      expect(agents.every((a) => !a.busy())).toBe(true);
    } finally {
      slow = false;
    }
  }, 60_000);

  it('an agent keeps to its own limits and to plain HTTP', async () => {
    const one = [{ index: 0, count: 2 }];
    expect(() => checkAgentRun({ target: { kind: 'flow', file: 'x.yaml' }, virtualUsers: 1, durationSec: 1 }, one)).toThrow(/HTTP requests/);
    expect(() => checkAgentRun(http('/x', { virtualUsers: 500 }), one, { maxVus: 100 })).toThrow(/at most 100 virtual users/);
    expect(() => checkAgentRun(http('/x', { durationSec: 7200 }), one)).toThrow(/at most 3600 s/);
    expect(() => checkAgentRun(http(), one, { allowHosts: ['api.example.com', '*.test.example.com'] })).toThrow(/does not send to 127.0.0.1/);
    expect(checkAgentRun({ ...http(), target: { kind: 'http', request: { method: 'GET', url: 'https://a.test.example.com/x' } } }, one, { allowHosts: ['*.test.example.com'] }).target.kind).toBe('http');
    expect(() => checkAgentRun({ ...http(), target: { kind: 'http', request: { method: 'POST', url: `${base}/up`, body: { type: 'binary', filePath: '/etc/passwd' } } } }, one)).toThrow(/sends a file/);
    expect(() => checkAgentRun({ ...http(), target: { kind: 'http', request: { method: 'GET', url: `${base}/x`, settings: { clientCert: { certPath: 'a', keyPath: 'b' } } } } }, one)).toThrow(/sends a file/);
    expect(() => checkAgentRun(http(), [{ index: 3, count: 2 }])).toThrow(/no valid share/);
    // what was the controller's own stays there
    const run = checkAgentRun(http('/x', { sourceAddresses: ['10.0.0.1'], abortOn: ['errors > 1'], startDelaySec: 5 }), one);
    expect(run).not.toHaveProperty('sourceAddresses');
    expect(run).not.toHaveProperty('abortOn');
    // more users than the agents take: refused by the agent, and the controller says which
    await expect(runLoadOnAgents(http('/x', { virtualUsers: 200 }), {}, agents.map(ref))).rejects.toThrow(/at most 40 virtual users/);
    expect(agents.every((a) => !a.busy())).toBe(true);
  }, 60_000);

  it('a flow, and more agents than users, are refused before anything is sent', async () => {
    await expect(runLoadOnAgents({ target: { kind: 'flow', file: 'x.yaml' }, virtualUsers: 2, durationSec: 5 }, {}, agents.map(ref))).rejects.toThrow(/machine that has the workspace/);
    await expect(runLoadOnAgents(http('/x', { virtualUsers: 1 }), {}, agents.map(ref))).rejects.toThrow(/cannot be shared out/);
    await expect(runLoadOnAgents(http(), {}, [])).rejects.toThrow(/No load agent/);
  });
  it('an identity keeps the pairing code across starts; an agent that is still starting is waited for', async () => {
    const identity = newLoadAgentIdentity();
    const token = 'a-token-of-twenty-chars';
    const first = await startLoadAgent({ port: 0, host: '127.0.0.1', identity, token });
    const { code, port } = first;
    await first.close();
    await expect(startLoadAgent({ port: 0, identity: 'not a certificate' })).rejects.toThrow(/certificate and its private key/);
    // the controller starts first: the agent comes up a moment later, on the same port, with the same code
    const later = new Promise<LoadAgent>((ok) => setTimeout(() => void startLoadAgent({ port, host: '127.0.0.1', identity, token }).then(ok), 600));
    try {
      await expect(runLoadOnAgents(http('/w', { virtualUsers: 2 }), {}, [parseLoadAgent(`127.0.0.1:${port}=${code}`)])).rejects.toThrow(/cannot be reached/);
      const snap = await runLoadOnAgents(http('/w', { virtualUsers: 2 }), {}, [parseLoadAgent(`127.0.0.1:${port}=${code}`)], { waitSec: 20 });
      expect(snap.requests).toBe(10);
      expect((await later).code).toBe(code);
    } finally {
      await (await later).close();
    }
  }, 60_000);
});

/** A request to an agent by hand (its certificate is not checked: the tests know whose it is). The answer, and the request to end or leave open. */
function byHand(a: LoadAgent, method: string, path: string): { req: ClientRequest; answer: Promise<{ status: number; text: string }> } {
  let req!: ClientRequest;
  const answer = new Promise<{ status: number; text: string }>((ok, fail) => {
    req = httpsRequest({ agent: false, host: '127.0.0.1', port: a.port, method, path, rejectUnauthorized: false, headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/json', ...(method === 'POST' && path === '/run' ? { 'content-length': 5000 } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d));
      res.on('end', () => ok({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', fail);
    });
    req.on('error', fail);
    const watchdog = setTimeout(() => (req.destroy(), fail(new Error('no answer within 8 s'))), 8000);
    watchdog.unref();
    req.on('close', () => clearTimeout(watchdog));
  });
  answer.catch(() => undefined);
  return { req, answer };
}
const until = async (what: () => boolean, ms = 4000): Promise<boolean> => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
    if (what()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return what();
};

describe('load agents: what a controller may ask', () => {
  const one = [{ index: 0, count: 2 }];
  const to = (request: HttpRequestSpec, more: Partial<LoadTestConfig> = {}): LoadTestConfig => ({ target: { kind: 'http', request }, virtualUsers: 2, durationSec: 5, ...more });
  const allowHosts = ['api.example.com'];

  it('with a list of hosts no redirect is followed, in the request and in the rows of a feed', () => {
    const run = checkAgentRun({ ...to({ method: 'GET', url: 'https://api.example.com/a', settings: { followRedirects: true, timeoutMs: 500 } }), target: { kind: 'http', request: { method: 'GET', url: 'https://api.example.com/a', settings: { followRedirects: true, timeoutMs: 500 } }, variants: [{ method: 'GET', url: 'https://api.example.com/b' }] }, feed: {} }, one, { allowHosts });
    const t = run.target as { request: HttpRequestSpec; variants: HttpRequestSpec[] };
    expect(t.request.settings).toEqual({ followRedirects: false, timeoutMs: 500 });
    expect(t.variants[0]!.settings).toEqual({ followRedirects: false });
    const seq = checkAgentRun({ target: { kind: 'sequence', requests: [{ name: 'a', request: { method: 'GET', url: 'https://api.example.com/a' } }] }, virtualUsers: 2, durationSec: 5 }, one, { allowHosts });
    expect((seq.target as { requests: Array<{ request: HttpRequestSpec }> }).requests[0]!.request.settings?.followRedirects).toBe(false);
    // a row of the feed that names another host
    expect(() => checkAgentRun({ target: { kind: 'http', request: { method: 'GET', url: 'https://api.example.com/a' }, variants: [{ method: 'GET', url: 'http://169.254.169.254/latest' }] }, feed: {}, virtualUsers: 2, durationSec: 5 }, one, { allowHosts })).toThrow(/does not send to 169\.254\.169\.254/);
    // without a list the request is as it was written
    expect((checkAgentRun(to({ method: 'GET', url: 'https://api.example.com/a' }), one).target as { request: HttpRequestSpec }).request.settings).toBeUndefined();
    expect(() => checkAgentRun(to({ method: 'GET', url: 'ftp://api.example.com/a' }), one)).toThrow(/without a full URL/);
  });

  it('a proxy of the request is refused, with or without a list of hosts', () => {
    const viaProxy = to({ method: 'GET', url: 'https://api.example.com/a', settings: { proxy: 'http://10.0.0.9:3128' } });
    expect(() => checkAgentRun(viaProxy, one, { allowHosts })).toThrow(/proxy of its own/);
    expect(() => checkAgentRun(viaProxy, one)).toThrow(/proxy of its own/);
  });

  it('a sign-in that calls a URL (OAuth 2.0) must name an allowed host when there is a list', () => {
    const oauth = (tokenUrl: string, more: object = {}): LoadTestConfig => to({ method: 'GET', url: 'https://api.example.com/a', auth: { type: 'oauth2', grantType: 'client_credentials', tokenUrl, clientId: 'c', ...more } });
    expect(() => checkAgentRun(oauth('http://169.254.169.254/token'), one, { allowHosts })).toThrow(/does not ask 169\.254\.169\.254 for an OAuth 2\.0 token/);
    expect(() => checkAgentRun(oauth('not a url'), one, { allowHosts })).toThrow(/OAuth 2\.0 token/);
    expect(() => checkAgentRun(oauth('https://api.example.com/token', { grantType: 'authorization_code', authUrl: 'https://login.other.example/auth' }), one, { allowHosts })).toThrow(/does not ask login\.other\.example/);
    expect(checkAgentRun(oauth('https://api.example.com/token'), one, { allowHosts }).target.kind).toBe('http');
    // an issuer would name the token URL itself: with a list, the URL must be given
    expect(() => checkAgentRun(oauth('', { issuer: 'https://api.example.com/realm' }), one, { allowHosts })).toThrow(/does not read an OAuth 2\.0 token URL from an issuer/);
    // a device code needs a person
    expect(() => checkAgentRun(oauth('https://api.example.com/token', { grantType: 'device_code' }), one)).toThrow(/nobody is there to approve the code/);
    // no list: any host the agent's network policy allows, as for the requests
    expect(checkAgentRun(oauth('https://login.example.org/token'), one).target.kind).toBe('http');
  });

  it('the users an agent runs are counted over its real shares', () => {
    expect(agentShareOfUsers(7, [{ index: 0, count: 3 }])).toBe(3);
    expect(agentShareOfUsers(7, [{ index: 0, count: 3 }, { index: 1, count: 3 }])).toBe(5);
    expect(agentShareOfUsers(7, [{ index: 2, count: 3 }])).toBe(2);
    // shares of two different cuts: 100000 users would have passed as one
    expect(() => checkAgentRun(http('/x', { virtualUsers: 100_000 }), [{ index: 0, count: 1_000_000 }, { index: 0, count: 1 }], { maxVus: 100 })).toThrow(/no valid share/);
    expect(() => checkAgentRun(http('/x'), [{ index: 0, count: 2 }, { index: 0, count: 2 }])).toThrow(/no valid share/);
    expect(() => checkAgentRun(http('/x'), [{ index: 0, count: 1_000_000 }])).toThrow(/no valid share/);
    expect(() => checkAgentRun(http('/x'), [{ index: 0.5, count: 2 }])).toThrow(/no valid share/);
    expect(() => checkAgentRun(http('/x', { virtualUsers: 7 }), [{ index: 0, count: 3 }, { index: 1, count: 3 }], { maxVus: 4 })).toThrow(/at most 4 virtual users.*share of the test is 5/);
    expect(checkAgentRun(http('/x', { virtualUsers: 7 }), [{ index: 0, count: 3 }, { index: 1, count: 3 }], { maxVus: 5 }).virtualUsers).toBe(7);
    // the plan's peak counts, not the users written beside it
    expect(() => checkAgentRun(http('/x', { virtualUsers: 2, stages: [{ durationSec: 5, target: 5000 }] }), one, { maxVus: 100 })).toThrow(/share of the test is 2500/);
  });

  it('numbers that are not numbers are refused, and the controller’s limit on users is not the agent’s', () => {
    for (const bad of [{ virtualUsers: 2.5 }, { virtualUsers: -1 }, { virtualUsers: '5' as unknown as number }, { virtualUsers: 1e400 }, { durationSec: Number.NaN }, { durationSec: -5 }, { iterationsPerUser: 1.5 }, { maxIterations: -1 }, { requestsPerSecond: -1 }, { rampUpSec: Infinity }, { thinkTimeMs: -1 }, { maxUsers: 0 }])
      expect(() => checkAgentRun(http('/x', bad), one), JSON.stringify(bad)).toThrow(/whole number|number of/);
    expect(() => checkAgentRun(http('/x', { stages: [{ durationSec: 5, target: Number.NaN }] }), one)).toThrow(/stages’ target/);
    expect(() => checkAgentRun(http('/x', { stages: [{ durationSec: -5, target: 2 }] }), one)).toThrow(/stages’ length/);
    expect(() => checkAgentRun(http('/x', { stages: 'x' as unknown as [] }), one)).toThrow(/list of at most 1000 stages/);
    expect(() => checkAgentRun(http('/x', { rateStages: [{ durationSec: 5, target: -1 }] }), one)).toThrow(/rate stages’ target/);
    expect(() => checkAgentRun({ target: { kind: 'http' } as never, virtualUsers: 1, durationSec: 1 }, one)).toThrow(/without its requests/);
    expect(() => checkAgentRun({ target: { kind: 'sequence', requests: 'x' } as never, virtualUsers: 1, durationSec: 1 }, one)).toThrow(/without its requests/);
    // the controller's limit is left behind (the agent's own --max-vus is what holds)
    expect(checkAgentRun(http('/x', { maxVirtualUsers: 1_000_000 }), one)).not.toHaveProperty('maxVirtualUsers');
    // arrivals: the users in all are written down, so they are the same on every agent whatever limit the controller had
    const arrivals = checkAgentRun(http('/x', { model: 'arrivals', stages: [{ durationSec: 5, target: 10 }], maxVirtualUsers: 60 }), one);
    expect(arrivals.maxUsers).toBe(60);
    expect(() => checkAgentRun(http('/x', { model: 'arrivals', stages: [{ durationSec: 5, target: 1e300 }] }), one)).toThrow(/at most 1000 virtual users|number of users it can count/);
  });

  it('a token no controller could read is refused when the agent starts', async () => {
    await expect(startLoadAgent({ port: 0, host: '127.0.0.1', token: 'abcd+efgh/ijkl=mnopqrst' })).rejects.toThrow(/letters, digits, - and _/);
    await expect(startLoadAgent({ port: 0, host: '127.0.0.1', token: 'short' })).rejects.toThrow(/at least 16/);
  });
});

describe('load agents: the controller’s side', () => {
  it('“this machine” is a loopback name or one of its own addresses, not any private address', async () => {
    expect(isThisMachine('localhost')).toBe(true);
    expect(isThisMachine('127.0.0.1')).toBe(true);
    expect(isThisMachine('[::1]')).toBe(true);
    expect(isThisMachine('192.168.1.20', ['192.168.1.5'])).toBe(false);
    expect(isThisMachine('192.168.1.5', ['192.168.1.5'])).toBe(true);
    expect(isThisMachine('build-box.local', ['192.168.1.5'])).toBe(false);
    // an agent on another machine of the private network, a target on "localhost": refused before anything is sent
    const mine = localAddresses();
    const other = ['10.255.254.253', '10.255.254.252', '192.168.254.253'].find((a) => !mine.includes(a))!;
    const far = parseLoadAgent(`${other}:7411=${'t'.repeat(20)}.${'ab'.repeat(32)}`);
    await expect(runLoadOnAgents({ target: { kind: 'http', request: { method: 'GET', url: 'http://localhost:3000/x' } }, virtualUsers: 2, durationSec: 5 }, {}, [far])).rejects.toThrow(/agent’s own machine/);
  }, 20_000);

  it('Send from with agents is refused with a clear message, before anything else', async () => {
    await expect(runLoadOnAgents(http('/x', { sourceAddresses: ['203.0.113.7'] }), {}, agents.map(ref))).rejects.toThrow(/Send from is for this computer’s own addresses; with agents each agent sends from its own address/);
    await expect(runLoadAnywhere(http('/x', { sourceAddresses: ['127.0.0.1'] }), {}, { agents: agents.map(ref) })).rejects.toThrow(/Send from/);
    expect(events.filter((e) => e.includes('refused') && e.includes('Send from'))).toEqual([]);
  }, 20_000);

  it('a feed with fewer rows than generators leaves no generator without a row', async () => {
    const row = (n: number): HttpRequestSpec => ({ method: 'GET', url: `${base}/row${n}` });
    const fed = (rows: number, feed: LoadTestConfig['feed'] = {}): LoadTestConfig => ({ target: { kind: 'http', request: row(0), variants: Array.from({ length: rows }, (_, n) => row(n)) }, feed, virtualUsers: 6, durationSec: 5 });
    const rowsOf = (cfg: LoadTestConfig, k: number, count: number) => (cfg.target as { variants: HttpRequestSpec[] }).variants.filter((_, r) => r % count === k).map((v) => v.url.slice(-4));
    // two rows, three generators: each has both rows, starting at another one
    const three = spreadFeed(fed(2), 3);
    expect([0, 1, 2].map((k) => rowsOf(three, k, 3))).toEqual([['row0', 'row1'], ['row1', 'row0'], ['row0', 'row1']]);
    // two rows, four generators (not the same as "rows modulo generators": all rows for each)
    expect([0, 1, 2, 3].map((k) => rowsOf(spreadFeed(fed(2), 4), k, 4).sort().join())).toEqual(['row0,row1', 'row0,row1', 'row0,row1', 'row0,row1']);
    // a collection: every request's rows the same way, and the rows of data with them
    const seq = spreadFeed({ target: { kind: 'sequence', requests: [{ name: 'a', request: row(0), variants: [row(0), row(1)] }, { name: 'b', request: row(0), variants: [row(2), row(3)] }] }, feed: { rows: [{ n: 0 }, { n: 1 }] }, virtualUsers: 6, durationSec: 5 }, 3);
    const s = seq.target as { requests: Array<{ variants: HttpRequestSpec[] }> };
    expect(s.requests.map((r) => r.variants.length)).toEqual([6, 6]);
    expect(s.requests[1]!.variants[1]!.url).toBe(`${base}/row3`);
    expect(seq.feed?.rows?.length).toBe(6);
    // left as they are: enough rows, a feed that ends the test (each row once), a row for each user, one generator
    for (const same of [fed(3), fed(2, { atEnd: 'stop' }), fed(2, { per: 'user' })]) expect(spreadFeed(same, 3)).toBe(same);
    expect(spreadFeed(fed(2), 1).target).toEqual(fed(2).target);
    // many generators: the list stays short, and still every generator has a row
    const many = spreadFeed(fed(70), 100);
    expect((many.target as { variants: unknown[] }).variants.length).toBe(140);
    expect(Array.from({ length: 100 }, (_, k) => rowsOf(many, k, 100).length).every((n) => n >= 1)).toBe(true);
    // two agents, one row: both send (the second had no row and sent nothing)
    hits = 0;
    const snap = await runLoadOnAgents({ target: { kind: 'http', request: row(0), variants: [row(0)] }, feed: {}, virtualUsers: 2, durationSec: 30, iterationsPerUser: 3 }, {}, agents.map(ref));
    expect(snap.requests).toBe(6);
    expect(hits).toBe(6);
  }, 60_000);

  it('an agent that answers nothing is not waited for without end, and a stop ends the wait', async () => {
    // a machine with the agent's certificate that takes /info and /run and says nothing
    const identity = newLoadAgentIdentity();
    const cert = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(identity)![0];
    const fingerprint = createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');
    let mode: 'silent' | 'info' = 'silent';
    let runAsked = 0;
    let runClosed = 0;
    const silent = createTlsServer({ cert, key: identity.slice(identity.indexOf('-----BEGIN', 10)) }, (req, res) => {
      if (req.url === '/run') {
        runAsked++;
        req.resume();
        res.on('close', () => runClosed++);
        return;
      }
      if (mode === 'info' && req.url === '/info') res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: ENGINE_VERSION, generators: 1, busy: false, maxVus: 1000 }));
    });
    await new Promise<void>((ok) => silent.listen(0, '127.0.0.1', ok));
    const mute = parseLoadAgent(`127.0.0.1:${(silent.address() as AddressInfo).port}=${'t'.repeat(20)}.${fingerprint}`);
    try {
      let t0 = Date.now();
      await expect(loadAgentInfo(mute, { timeoutMs: 400 })).rejects.toThrow(/did not answer within 0\.4 s/);
      expect(Date.now() - t0).toBeLessThan(5000);
      // a stop while it is being asked
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 200);
      t0 = Date.now();
      await expect(loadAgentInfo(mute, { signal: ctrl.signal })).rejects.toThrow(/Stopped before the load agent/);
      expect(Date.now() - t0).toBeLessThan(5000);
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 200);
      t0 = Date.now();
      await expect(runLoadOnAgents(http('/x', { virtualUsers: 1 }), { signal: stop.signal }, [mute], { waitSec: 30 })).rejects.toThrow(/Stopped before the load agent/);
      expect(Date.now() - t0).toBeLessThan(5000);
      // /run: the answer never begins; after the silence the request itself is ended, nothing is left open
      mode = 'info';
      t0 = Date.now();
      await expect(runLoadOnAgents(http('/x', { virtualUsers: 1 }), {}, [mute], { silenceSec: 1 })).rejects.toThrow(/has said nothing for 1 s/);
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(runAsked).toBe(1);
      expect(await until(() => runClosed === 1)).toBe(true);
    } finally {
      silent.closeAllConnections();
      await new Promise((ok) => silent.close(ok));
    }
  }, 40_000);
});

describe('load agents: a test that does not start', () => {
  it('a controller that stalls while it sends, stops, or leaves does not keep the agent busy', async () => {
    const a = await startLoadAgent({ port: 0, host: '127.0.0.1', bodyTimeoutMs: 400 });
    try {
      // it sends a part of the test and then nothing: 408, and the agent is free again
      const stalled = byHand(a, 'POST', '/run');
      stalled.req.write('{"version":');
      expect(await until(() => a.busy())).toBe(true);
      const said = await stalled.answer;
      expect(said.status).toBe(408);
      expect(said.text).toMatch(/got no more of the test/);
      expect(await until(() => !a.busy())).toBe(true);
      const info = byHand(a, 'GET', '/info');
      info.req.end();
      expect(JSON.parse((await info.answer).text)).toMatchObject({ busy: false, redirects: true });
    } finally {
      await a.close();
    }
    const b = await startLoadAgent({ port: 0, host: '127.0.0.1', bodyTimeoutMs: 20_000 });
    try {
      // /stop while the test is still being sent: the start is given up
      const first = byHand(b, 'POST', '/run');
      first.req.write('{"version":');
      expect(await until(() => b.busy())).toBe(true);
      const stop = byHand(b, 'POST', '/stop');
      stop.req.end();
      expect((await stop.answer).status).toBe(200);
      const said = await first.answer;
      expect(said.status).toBe(409);
      expect(said.text).toMatch(/was stopped while it was being sent/);
      expect(await until(() => !b.busy())).toBe(true);
      // the controller goes away in the middle: noticed at once, not after the time limit
      const second = byHand(b, 'POST', '/run');
      second.req.write('{"version":');
      expect(await until(() => b.busy())).toBe(true);
      second.req.destroy();
      expect(await until(() => !b.busy(), 3000)).toBe(true);
      // and it takes a test again
      const snap = await runLoadOnAgents(http('/again', { virtualUsers: 1, iterationsPerUser: 2 }), {}, [parseLoadAgent(`127.0.0.1:${b.port}=${b.code}`)]);
      expect(snap.requests).toBe(2);
    } finally {
      await b.close();
    }
  }, 60_000);
});
