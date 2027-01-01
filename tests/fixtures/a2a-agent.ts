import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

type Json = Record<string, any>;
export interface AgentOptions {
  version: '1.0' | '0.3';
  binding?: 'JSONRPC' | 'HTTP+JSON';
  streaming?: boolean;
  card?: Json;
  /** The address the card names (default: this server). */
  url?: string;
  token?: string;
}
export interface FakeAgent {
  url: string;
  calls: Array<{ op: string; path: string; body: Json; headers: IncomingHttpHeaders }>;
  close(): Promise<void>;
}

/**
 * A small agent that speaks A2A as the specification describes it. It answers "book" with a question (input-required) and the answer to
 * that with a finished task, "slow" with a task that is done at the second look, "fail" with a failed task, "hi" with a message, and
 * anything else with a task whose artifact says how many messages the conversation has.
 */
export async function startA2aAgent(o: AgentOptions): Promise<FakeAgent> {
  const v1 = o.version === '1.0';
  const rpc = (o.binding ?? 'JSONRPC') === 'JSONRPC';
  const calls: FakeAgent['calls'] = [];
  const contexts = new Map<string, number>();
  const looks = new Map<string, number>();
  let n = 0;
  const state = (s: string) => (v1 ? `TASK_STATE_${s.toUpperCase().replace(/-/g, '_')}` : s);
  const text = (t: string) => (v1 ? { text: t } : { kind: 'text', text: t });
  const task = (t: Json) => (v1 ? { task: t } : { kind: 'task', ...t });
  const message = (parts: Json[], contextId: string) => ({ messageId: `m${n}`, role: v1 ? 'ROLE_AGENT' : 'agent', parts, contextId });

  const answer = (m: Json): Json => {
    const said = String(m.parts?.[0]?.text ?? '');
    const contextId = m.contextId ?? `c${++n}`;
    contexts.set(contextId, (contexts.get(contextId) ?? 0) + 1);
    const id = m.taskId ?? `t${++n}`;
    if (said === 'hi') return v1 ? { message: message([text('Hello')], contextId) } : { kind: 'message', ...message([text('Hello')], contextId) };
    if (said === 'book') return task({ id, contextId, status: { state: state('input-required'), message: message([text('Which day?')], contextId) } });
    if (said === 'slow') return task({ id, contextId, status: { state: state('working') } });
    if (said === 'fail') return task({ id, contextId, status: { state: state('failed'), message: message([text('No room')], contextId) } });
    if (said === 'data')
      return task({ id, contextId, status: { state: state('completed') }, artifacts: [{ artifactId: 'a', parts: [v1 ? { data: { free: 2 } } : { kind: 'data', data: { free: 2 } }] }] });
    return task({ id, contextId, status: { state: state('completed') }, artifacts: [{ artifactId: 'a', parts: [text(`${contexts.get(contextId)}: ${said}`)] }] });
  };

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0]!;
      const json = (v: unknown, status = 200) => (res.writeHead(status, { 'content-type': rpc ? 'application/json' : 'application/a2a+json' }), res.end(JSON.stringify(v)));
      if (path.endsWith('/.well-known/agent-card.json')) {
        const at = o.url ?? `http://127.0.0.1:${(server.address() as AddressInfo).port}/agent`;
        const common = {
          name: 'Clinic agent',
          description: 'Books visits.',
          version: '2.1.0',
          capabilities: { streaming: o.streaming === true },
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [{ id: 'book', name: 'Book a visit', description: 'Finds a slot.', tags: ['visits'] }],
        };
        const where = v1
          ? {
              supportedInterfaces: [
                { url: at, protocolBinding: 'GRPC', protocolVersion: '1.0' },
                { url: at, protocolBinding: rpc ? 'JSONRPC' : 'HTTP+JSON', protocolVersion: '1.0' },
              ],
            }
          : { protocolVersion: '0.3.0', url: at, preferredTransport: rpc ? 'JSONRPC' : 'HTTP+JSON' };
        return json({ ...common, ...where, ...o.card });
      }
      const body = (raw ? JSON.parse(raw) : {}) as Json;
      const op = rpc ? String(body.method) : `${req.method} ${path.replace(/^\/agent/, '')}`;
      const params = (rpc ? body.params : body) as Json;
      calls.push({ op, path, body, headers: req.headers });
      if (o.token && req.headers.authorization !== `Bearer ${o.token}`) return json({ error: { code: 401, message: 'sign in' } }, 401);
      const ok = (result: Json) => json(rpc ? { jsonrpc: '2.0', id: body.id, result } : result);
      if (/tasks\/get|GetTask|GET .*\/tasks\//.test(op)) {
        const id = rpc ? params.id : op.split('/').pop()!;
        if (id === 'none')
          return rpc ? json({ jsonrpc: '2.0', id: body.id, error: { code: -32001, message: 'Task not found' } }) : json({ error: { code: 404, status: 'NOT_FOUND', message: 'Task not found' } }, 404);
        const seen = (looks.get(id) ?? 0) + 1;
        looks.set(id, seen);
        const t = { id, contextId: 'c', status: { state: state(seen > 1 ? 'completed' : 'working') }, ...(seen > 1 ? { artifacts: [{ artifactId: 'a', parts: [text('done')] }] } : {}) };
        return ok(v1 ? t : { kind: 'task', ...t });
      }
      if (/tasks\/cancel|CancelTask|:cancel/.test(op)) return ok({ ...(v1 ? {} : { kind: 'task' }), id: 't', contextId: 'c', status: { state: state('canceled') } });
      const m = params.message as Json;
      if (/stream/i.test(op)) return stream(res, body.id, m);
      ok(answer(m));
    });
  });

  /** "one two three" comes as chunks of one artifact; "cut" ends in the middle, the rest is there when asked for. */
  const stream = (res: ServerResponse, id: unknown, m: Json) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (e: Json) => res.write(`data: ${JSON.stringify(rpc ? { jsonrpc: '2.0', id, result: e } : e)}\n\n`);
    const said = String(m.parts?.[0]?.text ?? '');
    const ids = { taskId: 't9', contextId: m.contextId ?? 'c9' };
    const status = (s: string, final: boolean) => (v1 ? { statusUpdate: { ...ids, status: { state: state(s) } } } : { kind: 'status-update', ...ids, status: { state: state(s) }, final });
    if (said !== 'cut' && said.split(' ').length < 2) return void (send(answer(m)), res.end());
    send(task({ id: 't9', contextId: ids.contextId, status: { state: state('submitted') } }));
    send(status('working', false));
    if (said === 'cut') return void res.end();
    said.split(/(?<= )/).forEach((w, i) => {
      const u = { ...ids, artifact: { artifactId: 'a', parts: [text(w)] }, append: i > 0 };
      send(v1 ? { artifactUpdate: u } : { kind: 'artifact-update', ...u });
    });
    send(status('completed', true));
    // (the connection stays open: the client ends it)
    setTimeout(() => res.end(), 3000).unref();
  };

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}
