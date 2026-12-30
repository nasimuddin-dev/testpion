import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { recordingTools } from '../../packages/core/src/mcp-server/tools/recording-tools.js';
import { Redactor } from '../../packages/core/src/index.js';
import { tempDir, waitFor } from '../helpers.js';

// Several requests of the History become one flow, and that flow runs by itself later (a monitor): the History keeps
// a request's authorization and form fields beside its headers and masks its secrets, so what a step needs is put back.
const tmp = tempDir('tp-history-flow-');
const events: Array<{ channel: string; payload: { runId?: string } }> = [];
const be = new Backend({ appDir: join(tmp.dir, 'app'), emit: (channel, payload) => void events.push({ channel, payload: payload as { runId?: string } }), noMonitors: true });
let server: Server;
let base = '';
let signIns = 0;
const live = new Set<string>();

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const answer = (status: number, data: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      const signedIn = live.has(String(req.headers.authorization ?? '').replace(/^Bearer /, ''));
      if (req.url === '/token') {
        if (JSON.parse(body).password !== 'paws-2026') return answer(401, {});
        const token = `tok-${++signIns}-0123456789abcdef`;
        live.clear(); // a new sign-in ends the one before: a token kept in the flow would not work
        live.add(token);
        return answer(200, { access_token: token, id_token: `id-${signIns}-0123456789` });
      }
      if (req.url === '/basic') return answer(req.headers.authorization === `Basic ${Buffer.from('vet:paws-2026').toString('base64')}` ? 200 : 401, {});
      if (req.url === '/one' || req.url === '/two') return answer(200, { url: req.url });
      if (!signedIn) return answer(401, {});
      if (req.url === '/orders?limit=2' && req.method === 'GET') return answer(200, { orders: [{ id: 'ord-778812' }] });
      if (req.url === '/orders/ord-778812/note' && new URLSearchParams(body).get('text') === 'call first') return answer(201, {});
      if (req.url === '/graphql' && JSON.parse(body).variables?.id === 'ord-778812') return answer(200, { data: { order: { id: 'ord-778812' } } });
      answer(400, { url: req.url, body });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await be.dispose();
  server.close();
  tmp.cleanup();
});

type Flow = { path: string; text: string; steps: Array<{ url: string; method: string }>; links: Array<{ source: string; target: string; toIndex: number }>; secrets: string[]; notes: string[]; written: boolean };
const send = async (request: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const r = (await be.invoke('http.send', { id: `s${Math.random()}`, request: { method: 'GET', headers: [], ...request }, ...extra })) as { historyId: string; response: { status: number; bodyPreview: string } };
  return { id: r.historyId, status: r.response.status, body: r.response.bodyPreview };
};

describe('a flow of History entries', () => {
  it('runs by itself: it signs in again, passes the token and the id along, sends the query and the form', async () => {
    const login = await send({ method: 'POST', url: `${base}/token`, body: { type: 'json', content: '{"username":"vet","password":"paws-2026"}' } });
    const bearer = { type: 'bearer', token: JSON.parse(login.body).access_token as string };
    const orders = await send({ url: `${base}/orders`, params: [{ key: 'limit', value: '2', enabled: true }], auth: bearer });
    const note = await send({ method: 'POST', url: `${base}/orders/ord-778812/note`, auth: bearer, body: { type: 'form-urlencoded', fields: [{ key: 'text', value: 'call first', enabled: true }, { key: 'off', value: 'x', enabled: false }] } });
    const basic = await send({ url: `${base}/basic`, auth: { type: 'basic', username: 'vet', password: 'paws-2026' } });
    expect([login, orders, note, basic].map((x) => x.status)).toEqual([200, 200, 201, 200]);

    // given in any order, made in the order they were sent
    const flow = (await be.invoke('history.createFlow', { history: [basic.id, note.id, orders.id, login.id], name: 'Orders' })) as Flow;
    expect(flow.written).toBe(true);
    expect(flow.steps.map((s) => `${s.method} ${s.url}`)).toEqual(['POST {{baseUrl}}/token', 'GET {{baseUrl}}/orders?limit=2', expect.stringMatching(/^POST \{\{baseUrl\}\}\/orders\/\{\{\w+\}\}\/note$/), 'GET {{baseUrl}}/basic']);
    expect(flow.links.filter((l) => l.source === '$.access_token').map((l) => l.toIndex)).toEqual([2, 3]);
    expect(flow.secrets).toEqual(['password', 'password2']); // the body's, and the masked one of the sign-in with a name
    expect(flow.text).toMatch(/^# Recorded from the History/);
    expect(flow.text).not.toMatch(/paws-2026|tok-1-|\[REDACTED\]/);

    await be.invoke('env.save', { env: { id: 'e1', name: 'Local', variables: ['password', 'password2'].map((key) => ({ key, value: 'paws-2026', enabled: true })) } });
    const { runId } = (await be.invoke('tests.run', { paths: [flow.path], environment: 'Local' })) as { runId: string };
    const done = () => events.find((e) => e.channel === 'run.finished' && e.payload.runId === runId)?.payload;
    await waitFor(() => !!done(), 20_000, 'the run');
    expect(JSON.stringify(done())).toMatch(/"passed":4\b/);
    expect(signIns).toBe(2);
  });

  it('keeps a {{variable}} by its name, and the authorization a collection gives', async () => {
    be.ws.saveCollection({ id: 'c1', name: 'Shop', auth: { type: 'bearer', token: '{{shopToken}}' }, items: [{ kind: 'http', id: 'r1', name: 'Orders', request: { method: 'GET', url: `${base}/orders`, headers: [], auth: { type: 'inherit' } } }] } as never);
    const inherited = await send({ url: `${base}/orders`, auth: { type: 'inherit' } }, { collectionId: 'c1', requestId: 'r1' });
    const typed = await send({ url: `${base}/orders`, headers: [{ key: 'X-Trace', value: '{{trace}}', enabled: true }] });
    const flow = (await be.invoke('history.createFlow', { history: [inherited.id, typed.id], dryRun: true })) as Flow;
    expect(flow.written).toBe(false);
    expect(flow.text).toContain('{{shopToken}}');
    expect(flow.text).toContain('{{trace}}');
    expect(flow.secrets).toEqual([]);
  });

  it('two masked secrets of different fields stay two variables', async () => {
    const a = await send({ url: `${base}/basic`, auth: { type: 'basic', username: 'vet', password: 'first-one' } });
    const b = await send({ url: `${base}/basic`, headers: [{ key: 'X-Api-Key', value: 'second-one', enabled: true }] });
    const flow = (await be.invoke('history.createFlow', { history: [a.id, b.id], dryRun: true })) as Flow;
    expect(flow.secrets).toHaveLength(2);
    expect(flow.text).not.toMatch(/first-one|second-one|REDACTED/);
  });

  it('the History keeps an ordinary answer: it can be shown and compared', async () => {
    const [a, b] = [await send({ url: `${base}/one` }), await send({ url: `${base}/two` })];
    const shown = (await be.invoke('history.response', { id: a.id })) as { body?: string; bodyMissing: boolean };
    expect(shown).toMatchObject({ body: a.body, bodyMissing: false });
    const c = (await be.invoke('history.compare', { before: a.id, after: b.id })) as { bodyMissing: boolean; diff: unknown };
    expect(c.bodyMissing).toBe(false);
    expect(JSON.stringify(c.diff)).toContain('/two');
  });

  it('GraphQL too; what cannot be a step is said, and nothing to make is refused', async () => {
    be.ws.meta.addHistory({ id: 'g1', timestamp: '2026-12-30T10:00:00Z', kind: 'graphql', name: 'Order', url: `${base}/graphql`, status: 200, request: { url: `${base}/graphql`, query: 'query($id: ID!) { order(id: $id) { id } }', variables: '{"id":"ord-778812"}' } });
    be.ws.meta.addHistory({ id: 'm1', timestamp: '2026-12-30T10:00:01Z', kind: 'mcp', name: 'a tool', status: 'ok' });
    const before = JSON.stringify(be.ws.meta.getHistory('g1'));
    const flow = (await be.invoke('history.createFlow', { history: ['g1', 'm1', 'gone'], dryRun: true })) as Flow;
    expect(flow.steps).toHaveLength(1);
    expect(flow.text).toMatch(/ord-778812/);
    expect(flow.notes[0]).toMatch(/^2 of the 3 entries are not in the flow/);
    expect(JSON.stringify(be.ws.meta.getHistory('g1'))).toBe(before);
    await expect(be.invoke('history.createFlow', { history: ['m1'] })).rejects.toThrow(/HTTP and GraphQL/);
    await expect(be.invoke('history.createFlow', { history: [] })).rejects.toThrow(/Say which/);
  });

  it('flow_from_exchanges takes History ids', async () => {
    const tool = recordingTools({ store: be.ws, redactor: new Redactor(), session: [] }).find((t) => t.name === 'flow_from_exchanges')!;
    const r = (await tool.run({ history: ['g1'], dry_run: true }, {} as never)) as Flow;
    expect(r.steps).toHaveLength(1);
  });
});
