/**
 * A client for agents that speak A2A (Agent2Agent, a2a-protocol.org), 1.0 and 0.3, over JSON-RPC and over HTTP+JSON. The agent's card
 * says which: 1.0 lists `supportedInterfaces`, 0.3 has `url` and `preferredTransport`. The two versions write the same things with other
 * names (SendMessage and message/send, ROLE_USER and user, TASK_STATE_COMPLETED and completed); what comes out of here has one form.
 * gRPC, push notifications and signed cards are not spoken.
 */
import { randomUUID } from 'node:crypto';
import { ApsError } from '../../errors.js';
import { doFetch, sseEvents } from '../../ai/http.js';
import type { Redactor } from '../../util/redact.js';

type Json = Record<string, any>;

/** The states of a task, in the words of 0.3 (`input-required`); 1.0's TASK_STATE_INPUT_REQUIRED is the same. */
export type A2aState = 'submitted' | 'working' | 'input-required' | 'auth-required' | 'completed' | 'canceled' | 'failed' | 'rejected' | 'unknown';
const TERMINAL = new Set<string>(['completed', 'canceled', 'failed', 'rejected']);
const WAITS = new Set<string>(['input-required', 'auth-required']);

export interface A2aPart {
  text?: string;
  data?: unknown;
  url?: string;
  /** A file's bytes, base64. */
  raw?: string;
  filename?: string;
  mediaType?: string;
}
export interface A2aArtifact {
  id: string;
  name?: string;
  parts: A2aPart[];
}
export interface A2aResult {
  /** Of the task; undefined when the agent answered with a message and made no task. */
  state?: A2aState;
  /** What the agent said: the text of its artifacts, else of its message. */
  text: string;
  contextId?: string;
  taskId?: string;
  /** The message that came with the last status, or the answer when there is no task. */
  message?: A2aPart[];
  artifacts: A2aArtifact[];
  /** How many events came (a streamed call). */
  events?: number;
}
export interface A2aAgent {
  name: string;
  description?: string;
  version?: string;
  protocol: '1.0' | '0.3';
  binding: 'JSONRPC' | 'HTTP+JSON';
  /** Where calls go. */
  url: string;
  tenant?: string;
  streaming: boolean;
  skills: Array<{ id: string; name: string; description?: string; tags?: string[] }>;
  /** What the card lacks or says wrong. */
  problems: string[];
  card: Json;
}
export interface A2aOptions {
  headers?: Record<string, string>;
  /** Sent the way the card asks: in the header of its API key scheme, else as a bearer token. */
  apiKey?: string;
  /** Also send the headers and the key when the card names an address on another host. */
  trustInterface?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  redactor?: Redactor;
  /** The name used in messages. */
  name?: string;
}
export interface A2aSend {
  text?: string;
  parts?: A2aPart[];
  contextId?: string;
  taskId?: string;
  metadata?: Json;
  /** Ask for a stream (used when the card says the agent streams). */
  stream?: boolean;
  /** The agent's words as they come. */
  onText?: (text: string) => void;
}

const WELL_KNOWN = '/.well-known/agent-card.json';
const POLL_MS = 1000;
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** Where a card is: the address itself when it names a .json file, else the well-known path below it. */
export function a2aCardUrl(address: string): string {
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    throw new ApsError('ConfigurationError', `"${address}" is not the address of an agent (http://… or https://…)`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new ApsError('ConfigurationError', `An A2A agent is called over http or https, not ${u.protocol.replace(':', '')}`);
  if (!/\.json$/i.test(u.pathname)) u.pathname = u.pathname.replace(/\/+$/, '') + WELL_KNOWN;
  return u.href;
}

/** A card as this client uses it, with what is wrong with it. An agent that cannot be called at all throws. */
export function readA2aCard(card: unknown, cardUrl: string): A2aAgent {
  if (!card || typeof card !== 'object' || Array.isArray(card)) throw new ApsError('ProtocolError', `${cardUrl} is not an agent card (a JSON object)`);
  const c = card as Json;
  const problems: string[] = [];
  const v1 = Array.isArray(c.supportedInterfaces);
  const all = v1
    ? list(c.supportedInterfaces).map((i) => ({ url: str(i.url), binding: String(i.protocolBinding ?? '').toUpperCase(), version: String(i.protocolVersion ?? '1.0'), tenant: str(i.tenant) }))
    : [
        ...(str(c.url) ? [{ url: str(c.url), binding: String(c.preferredTransport ?? 'JSONRPC').toUpperCase(), version: '0.3', tenant: undefined }] : []),
        ...list(c.additionalInterfaces).map((i) => ({ url: str(i.url), binding: String(i.transport ?? '').toUpperCase(), version: '0.3', tenant: undefined })),
      ];
  if (!v1 && !str(c.url)) throw new ApsError('ProtocolError', `The agent card at ${cardUrl} does not say where the agent is called (no supportedInterfaces, no url)`);
  const use = all.find((i) => i.url && (i.binding === 'JSONRPC' || i.binding === 'HTTP+JSON'));
  if (!use)
    throw new ApsError('ConfigurationError', `This agent offers ${all.map((i) => i.binding || 'an unnamed binding').join(', ') || 'no interface'}: TestPion calls agents over JSONRPC and HTTP+JSON`);
  for (const k of ['name', 'description', 'version'] as const) if (!str(c[k])) problems.push(`${k} is missing`);
  if (!c.capabilities || typeof c.capabilities !== 'object') problems.push('capabilities is missing');
  for (const k of ['defaultInputModes', 'defaultOutputModes'] as const) if (!Array.isArray(c[k]) || !c[k].length) problems.push(`${k} is missing or empty`);
  const skills = list(c.skills);
  if (!Array.isArray(c.skills)) problems.push('skills is missing');
  else if (!skills.length) problems.push('skills is empty: other agents cannot tell what this one does');
  const ids = new Set<string>();
  skills.forEach((s, i) => {
    const which = `skill ${str(s.id) ?? str(s.name) ?? i + 1}`;
    for (const k of ['id', 'name', 'description'] as const) if (!str(s[k])) problems.push(`${which}: ${k} is missing`);
    if (!Array.isArray(s.tags)) problems.push(`${which}: tags is missing`);
    if (str(s.id) && ids.has(s.id)) problems.push(`${which}: another skill has the same id`);
    ids.add(String(s.id));
  });
  if (v1) list(c.supportedInterfaces).forEach((i, n) => ['url', 'protocolBinding', 'protocolVersion'].forEach((k) => str(i[k]) || problems.push(`supportedInterfaces[${n}]: ${k} is missing`)));
  else if (!str(c.protocolVersion)) problems.push('protocolVersion is missing');
  const url = new URL(use.url!, cardUrl);
  if (url.protocol === 'http:' && !loopback(url.hostname)) problems.push(`the agent is called over http, not https (${url.host})`);
  // (a server that listens on every address often writes that address in its card)
  if (url.hostname === '0.0.0.0') url.hostname = new URL(cardUrl).hostname;
  return {
    name: str(c.name) ?? url.host,
    description: str(c.description),
    version: str(c.version),
    protocol: v1 && !use.version.startsWith('0.') ? '1.0' : '0.3',
    binding: use.binding as A2aAgent['binding'],
    url: url.href,
    tenant: use.tenant,
    streaming: c.capabilities?.streaming === true,
    skills: skills.map((s) => ({ id: String(s.id ?? ''), name: String(s.name ?? s.id ?? ''), description: str(s.description), ...(Array.isArray(s.tags) ? { tags: s.tags.map(String) } : {}) })),
    problems,
    card: c,
  };
}

const loopback = (host: string) => host === 'localhost' || host === '[::1]' || host === '0.0.0.0' || /^127\./.test(host);
/** The same server: the same origin, or this computer under two of its names on one port. */
const sameServer = (a: URL, b: URL) => a.origin === b.origin || (a.protocol === b.protocol && a.port === b.port && loopback(a.hostname) && loopback(b.hostname));

const stateOf = (s: unknown): A2aState => {
  const t = String(s ?? '')
    .replace(/^TASK_STATE_/, '')
    .toLowerCase()
    .replace(/_/g, '-');
  return t === 'cancelled' ? 'canceled' : TERMINAL.has(t) || WAITS.has(t) || t === 'submitted' || t === 'working' ? (t as A2aState) : 'unknown';
};

const partIn = (p: Json): A2aPart => {
  const f = p.file as Json | undefined;
  const o: A2aPart = f
    ? { url: str(f.uri), raw: str(f.bytes), filename: str(f.name), mediaType: str(f.mimeType) }
    : { text: typeof p.text === 'string' ? p.text : undefined, data: p.data, url: str(p.url), raw: str(p.raw), filename: str(p.filename), mediaType: str(p.mediaType) };
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
};
const partOut = (p: A2aPart, v1: boolean): Json => {
  if (v1) return { ...p };
  if (p.text !== undefined) return { kind: 'text', text: p.text };
  if (p.data !== undefined) return { kind: 'data', data: p.data };
  return { kind: 'file', file: { ...(p.url ? { uri: p.url } : { bytes: p.raw }), ...(p.filename ? { name: p.filename } : {}), ...(p.mediaType ? { mimeType: p.mediaType } : {}) } };
};
const partsIn = (v: unknown): A2aPart[] => list(v).map(partIn);
const textOf = (parts: A2aPart[] | undefined): string =>
  (parts ?? [])
    .filter((p) => p.text !== undefined)
    .map((p) => p.text)
    .join('\n');
const dataOf = (parts: A2aPart[]): string =>
  parts
    .filter((p) => p.data !== undefined)
    .map((p) => JSON.stringify(p.data))
    .join('\n');

/** What has come of the answer so far. */
class Answer {
  state?: A2aState;
  contextId?: string;
  taskId?: string;
  message?: A2aPart[];
  artifacts: A2aArtifact[] = [];
  events = 0;

  constructor(private onText?: (t: string) => void) {}

  /** One result or event, of either version. True: nothing more comes. */
  take(raw: unknown): boolean {
    this.events++;
    if (!raw || typeof raw !== 'object') throw new ApsError('ProtocolError', 'The agent answered with something that is no message and no task');
    const r = raw as Json;
    const kind = r.kind ?? (r.task ? 'task' : r.message && !r.status ? 'message' : r.statusUpdate ? 'status-update' : r.artifactUpdate ? 'artifact-update' : r.status && r.id ? 'task' : undefined);
    const v = (r.kind ? r : (r.task ?? r.message ?? r.statusUpdate ?? r.artifactUpdate ?? r)) as Json;
    this.contextId = str(v.contextId) ?? this.contextId;
    if (kind === 'message') {
      this.message = partsIn(v.parts);
      this.taskId = str(v.taskId) ?? this.taskId;
      this.say(this.message);
      return true;
    }
    if (kind === 'task') {
      this.taskId = str(v.id) ?? this.taskId;
      // (a task in a stream may repeat the artifacts that came before it)
      if (Array.isArray(v.artifacts)) {
        const had = this.artifacts.length;
        this.artifacts = list(v.artifacts).map((a) => this.artifact(a));
        if (!had) for (const a of this.artifacts) this.say(a.parts);
      }
      return this.status(v.status);
    }
    if (kind === 'status-update') {
      this.taskId = str(v.taskId) ?? this.taskId;
      return this.status(v.status) || v.final === true;
    }
    if (kind === 'artifact-update') {
      this.taskId = str(v.taskId) ?? this.taskId;
      const a = this.artifact((v.artifact ?? {}) as Json);
      const at = this.artifacts.findIndex((x) => x.id === a.id);
      if (at < 0) this.artifacts.push({ ...a, parts: a.parts.map((p) => ({ ...p })) });
      else if (v.append) {
        const parts = this.artifacts[at]!.parts;
        const last = parts.at(-1);
        // a chunk goes on where the text before it stopped
        const [first, ...rest] = a.parts;
        if (last?.text !== undefined && first?.text !== undefined) last.text += first.text;
        else if (first) parts.push({ ...first });
        parts.push(...rest);
      } else this.artifacts[at] = a;
      this.say(a.parts);
      return false;
    }
    throw new ApsError('ProtocolError', `The agent answered with something that is no message and no task: ${JSON.stringify(raw).slice(0, 200)}`);
  }

  private artifact = (a: Json): A2aArtifact => ({ id: String(a.artifactId ?? ''), ...(str(a.name) ? { name: a.name } : {}), parts: partsIn(a.parts) });
  private say(parts: A2aPart[]): void {
    const t = textOf(parts);
    if (t) this.onText?.(t);
  }
  private status(s: Json | undefined): boolean {
    this.state = stateOf(s?.state);
    if (s?.message) this.message = partsIn(s.message.parts);
    return TERMINAL.has(this.state) || WAITS.has(this.state);
  }
  get open(): boolean {
    return this.state !== undefined && !TERMINAL.has(this.state) && !WAITS.has(this.state);
  }
  result(streamed: boolean): A2aResult {
    const made = this.artifacts
      .map((a) => textOf(a.parts) || dataOf(a.parts))
      .filter(Boolean)
      .join('\n');
    // an agent that asks something says it in its status, whatever it has made so far
    const said = textOf(this.message) || dataOf(this.message ?? []);
    return {
      ...(this.state ? { state: this.state } : {}),
      text: this.state && (WAITS.has(this.state) || this.state === 'failed' || this.state === 'rejected') ? said || made : made || said,
      ...(this.contextId ? { contextId: this.contextId } : {}),
      ...(this.taskId ? { taskId: this.taskId } : {}),
      ...(this.message ? { message: this.message } : {}),
      artifacts: this.artifacts,
      ...(streamed ? { events: this.events } : {}),
    };
  }
}

export class A2aClient {
  private constructor(
    readonly agent: A2aAgent,
    private opts: A2aOptions,
    private auth: Record<string, string>,
  ) {}

  /** Read the card at an address and be ready to call the agent. */
  static async open(address: string, opts: A2aOptions = {}): Promise<A2aClient> {
    const cardUrl = a2aCardUrl(address);
    const own = { ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}), ...opts.headers };
    let text: string;
    try {
      const res = await doFetch(cardUrl, undefined, { accept: 'application/json', ...own }, { ...wire(opts, new URL(cardUrl).host), method: 'GET' });
      text = await res.text();
    } catch (e) {
      const status = statusOf(e);
      if (status === undefined) throw e;
      throw new ApsError((e as ApsError).kind, `No agent card at ${cardUrl}: HTTP ${status}`, {
        details: { status },
        suggestions:
          status === 401 || status === 403
            ? ["The card asks for a sign-in: give the agent's key or header."]
            : ['Give the address the agent runs at (its card is read from /.well-known/agent-card.json below it), or the address of the card itself.'],
      });
    }
    let card: unknown;
    try {
      card = JSON.parse(text);
    } catch {
      throw new ApsError('ProtocolError', `${cardUrl} is not an agent card: the answer is not JSON`);
    }
    const agent = readA2aCard(card, cardUrl);
    if (Object.keys(own).length && !opts.trustInterface && !sameServer(new URL(cardUrl), new URL(agent.url)))
      throw new ApsError('ConfigurationError', `The card of ${agent.name} sends calls to another server (${new URL(agent.url).host}): your key and headers are not sent there`, {
        suggestions: [
          "Is that server the agent's? Then allow it: trustInterface: true in a step, --trust-interface on the command line. For a provider, use an address on that server as its base URL.",
        ],
      });
    return new A2aClient(agent, opts, authFor(agent.card, opts));
  }

  /** Send a message and wait for what comes of it: an answer, or a task that ends or asks something. */
  async send(m: A2aSend): Promise<A2aResult> {
    const { agent } = this;
    const v1 = agent.protocol === '1.0';
    const parts = m.parts ?? [{ text: m.text ?? '' }];
    const message = {
      ...(v1 ? {} : { kind: 'message' }),
      messageId: randomUUID(),
      role: v1 ? 'ROLE_USER' : 'user',
      parts: parts.map((p) => partOut(p, v1)),
      ...(m.contextId ? { contextId: m.contextId } : {}),
      ...(m.taskId ? { taskId: m.taskId } : {}),
    };
    const params = { ...this.tenant(), message, configuration: v1 ? { returnImmediately: false } : { blocking: true }, ...(m.metadata ? { metadata: m.metadata } : {}) };
    const answer = new Answer(m.onText);
    const deadline = Date.now() + (this.opts.timeoutMs ?? 120_000);
    const stream = !!m.stream && agent.streaming;
    if (stream) {
      const ctl = new AbortController();
      const signal = this.opts.signal ? AbortSignal.any([this.opts.signal, ctl.signal]) : ctl.signal;
      const timer = setTimeout(() => ctl.abort(), Math.max(1, deadline - Date.now()));
      try {
        const res = await this.call('stream', params, signal, 'text/event-stream');
        if (!/event-stream/i.test(res.headers.get('content-type') ?? '')) answer.take(this.unwrap(await jsonOf(res, agent.name)));
        else
          for await (const ev of sseEvents(res, { idleMs: this.opts.timeoutMs ?? 120_000 })) {
            if (!ev.data.trim()) continue;
            let j: unknown;
            try {
              j = JSON.parse(ev.data);
            } catch {
              throw new ApsError('ProtocolError', `${agent.name} sent an event that is not JSON: ${ev.data.slice(0, 200)}`);
            }
            if (answer.take(this.unwrap(j))) break;
          }
        if (!answer.events) throw new ApsError('ProtocolError', `${agent.name} ended the stream without an answer`);
      } catch (e) {
        if (ctl.signal.aborted && !this.opts.signal?.aborted) throw this.late(answer);
        throw e;
      } finally {
        clearTimeout(timer);
        ctl.abort();
      }
    } else answer.take(this.unwrap(await jsonOf(await this.call('send', params), agent.name)));
    // a task that is still being worked on (the agent did not wait, or its stream ended early) is asked for until it is done
    while (answer.open && answer.taskId) {
      if (Date.now() + POLL_MS > deadline) throw this.late(answer);
      await pause(POLL_MS, this.opts.signal);
      answer.take(await this.task(answer.taskId));
    }
    return answer.result(stream);
  }

  /** A task as the agent has it now. */
  async get(taskId: string): Promise<A2aResult> {
    const a = new Answer();
    a.take(await this.task(taskId));
    return a.result(false);
  }

  async cancel(taskId: string): Promise<A2aResult> {
    const a = new Answer();
    a.take(this.unwrap(await jsonOf(await this.call('cancel', { ...this.tenant(), id: taskId }), this.agent.name)));
    return a.result(false);
  }

  private task = async (id: string) => this.unwrap(await jsonOf(await this.call('get', { ...this.tenant(), id }), this.agent.name));
  private tenant = () => (this.agent.tenant ? { tenant: this.agent.tenant } : {});
  private late(a: Answer): ApsError {
    return new ApsError('TimeoutError', `${this.agent.name} did not finish within ${Math.round((this.opts.timeoutMs ?? 120_000) / 1000)} s${a.state ? ` (the task is ${a.state})` : ''}`, {
      details: { taskId: a.taskId, contextId: a.contextId },
    });
  }

  private async call(op: 'send' | 'stream' | 'get' | 'cancel', params: Json, signal = this.opts.signal, accept?: string): Promise<Response> {
    const { agent } = this;
    const v1 = agent.protocol === '1.0';
    const headers = { ...this.auth, ...(v1 ? { 'a2a-version': '1.0' } : {}) };
    const wired = { ...wire({ ...this.opts, signal }, agent.name) };
    try {
      if (agent.binding === 'JSONRPC') {
        const method = v1
          ? { send: 'SendMessage', stream: 'SendStreamingMessage', get: 'GetTask', cancel: 'CancelTask' }[op]
          : { send: 'message/send', stream: 'message/stream', get: 'tasks/get', cancel: 'tasks/cancel' }[op];
        return await doFetch(agent.url, { jsonrpc: '2.0', id: randomUUID(), method, params }, { accept: accept ?? 'application/json', ...headers }, wired);
      }
      const { tenant, id, ...rest } = params as { tenant?: string; id?: string };
      const base = `${agent.url.replace(/\/+$/, '')}${v1 ? (tenant ? `/${encodeURIComponent(tenant)}` : '') : /\/v1\/?$/.test(agent.url) ? '' : '/v1'}`;
      const path = { send: '/message:send', stream: '/message:stream', get: `/tasks/${encodeURIComponent(id ?? '')}`, cancel: `/tasks/${encodeURIComponent(id ?? '')}:cancel` }[op];
      const type = v1 ? 'application/a2a+json' : 'application/json';
      return await doFetch(
        base + path,
        op === 'get' ? undefined : op === 'cancel' ? {} : rest,
        { accept: accept ?? type, 'content-type': type, ...headers },
        { ...wired, method: op === 'get' ? 'GET' : 'POST' },
      );
    } catch (e) {
      const status = statusOf(e);
      if (status === undefined) throw e;
      // (the advice of the AI providers is about models and keys of a provider: not true of an agent)
      throw new ApsError((e as ApsError).kind, (e as ApsError).message, {
        details: { status },
        suggestions: status === 401 || status === 403 ? [`The agent asks for a sign-in${schemesOf(agent.card)}.`] : [],
      });
    }
  }

  /** The result inside a JSON-RPC answer; its error is thrown. */
  private unwrap(j: unknown): unknown {
    const e = (j as Json)?.error;
    if (e) {
      const message = typeof e === 'string' ? e : String(e.message ?? 'no reason was given');
      throw new ApsError(
        e.code === -32001 || e.code === -32602 ? 'ValidationError' : 'ServerError',
        `${this.agent.name} answered with an error: ${(this.opts.redactor?.redactString(message) ?? message).slice(0, 500)}${e.code !== undefined ? ` (${e.code})` : ''}`,
        { details: { code: e.code } },
      );
    }
    return this.agent.binding === 'JSONRPC' ? (j as Json)?.result : j;
  }
}

const statusOf = (e: unknown): number | undefined => (e instanceof ApsError ? ((e.details as { status?: number } | undefined)?.status ?? undefined) : undefined);
const wire = (o: A2aOptions, host: string) => ({ signal: o.signal, redactor: o.redactor, provider: o.name ?? host, timeoutMs: o.timeoutMs });

async function jsonOf(res: Response, name: string): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new ApsError('ProtocolError', `${name} answered with something that is not JSON`, { details: { body: text.slice(0, 1000) } });
  }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((ok, no) => {
    const stop = () => (clearTimeout(t), no(new ApsError('CancelledError', 'Cancelled')));
    const t = setTimeout(() => (signal?.removeEventListener('abort', stop), ok()), ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

/** The sign-in schemes of a card, both versions: name → its kind and, for a key, the header it goes in. */
function schemes(card: Json): Array<{ name: string; kind: string; header?: string }> {
  return Object.entries((card.securitySchemes as Json) ?? {}).map(([name, s]) => {
    const k = (s?.apiKeySecurityScheme ?? (s?.type === 'apiKey' ? s : undefined)) as Json | undefined;
    if (k) return { name, kind: 'API key', ...((k.location ?? k.in) === 'header' && str(k.name) ? { header: String(k.name) } : {}) };
    return { name, kind: String(s?.type ?? Object.keys(s ?? {})[0] ?? 'unknown').replace(/SecurityScheme$/, '') };
  });
}
const schemesOf = (card: Json) => {
  const all = schemes(card);
  return all.length ? `: ${all.map((s) => `${s.name} (${s.kind}${s.header ? ` in ${s.header}` : ''})`).join(', ')}` : '';
};
function authFor(card: Json, o: A2aOptions): Record<string, string> {
  if (!o.apiKey) return { ...o.headers };
  const all = schemes(card);
  const key = all.find((s) => s.header);
  const bearer = all.some((s) => s.kind !== 'API key');
  return { ...(key && !bearer ? { [key.header!]: o.apiKey } : { authorization: `Bearer ${o.apiKey}` }), ...o.headers };
}
