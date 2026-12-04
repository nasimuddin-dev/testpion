import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkAgentRun, loadAgentInfo, newLoadAgentIdentity, parseLoadAgent, parseLoadAgents, runLoadAnywhere, runLoadOnAgents, startLoadAgent, type LoadAgent, type LoadTestConfig } from '../../packages/core/src/index.js';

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
