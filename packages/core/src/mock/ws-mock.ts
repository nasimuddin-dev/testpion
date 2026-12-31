import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { ApsError } from '../errors.js';
import { encodeFrame } from '../debugger/ws-relay.js';
import { isLoopbackHostHeader, isLoopbackOrigin } from '../net/local-guard.js';
import { compileUserRegex, safeTest } from '../util/safe-regex.js';
import { dynamicValue } from '../vars/dynamic.js';
import { parseYaml } from '../util/lazy-yaml.js';

/**
 * WebSocket mock: a server on localhost that plays the other side of a conversation from a short definition, so a client
 * (or a test) can work before the real server exists.
 *
 * ```yaml
 * name: Chat
 * onConnect:                      # sent to every client when it connects
 *   - '{"type":"welcome","id":"{{$guid}}"}'
 * rules:                          # the first rule whose `when` matches a message answers it
 *   - when: { json: { type: subscribe } }
 *     reply: '{"type":"subscribed","channel":"{{json.channel}}"}'
 *   - when: { contains: bye }
 *     reply: goodbye
 *     close: { code: 1000, reason: done }
 * every: { ms: 1000, send: '{"type":"tick","at":{{$timestamp}}}' }   # pushed to every client
 * echo: true                      # a message no rule matches comes back as it was sent
 * paths:                          # other conversations by the path a client connects to ({name}: any segment)
 *   /rooms/{id}: { onConnect: [hello] }
 * origins: [https://app.example]  # pages that may connect, besides the ones served from this computer ('*': any page)
 * ```
 *
 * A page of another site is refused (its Origin header): any site a person visits can open a WebSocket to localhost.
 * A client that is not a browser sends no Origin and connects as before.
 */
export interface WsMockRule {
  /** What a message must be: `equals`, `contains`, `matches` (a regular expression), or `json` (fields the JSON message has). No `when`: every message. */
  when?: { equals?: string; contains?: string; matches?: string; json?: Record<string, unknown> };
  /** What is sent back: one message or several, in order. `{{message}}`, `{{json.field}}` and dynamic variables (`{{$guid}}`) are filled in. */
  reply?: string | string[];
  /** Wait before answering, in ms. */
  delayMs?: number;
  /** Close the connection after the reply. */
  close?: { code?: number; reason?: string } | boolean;
}

export interface WsMockDefinition {
  name?: string;
  onConnect?: string[];
  rules?: WsMockRule[];
  every?: { ms: number; send: string };
  echo?: boolean;
  /** Conversations of their own by path (`/rooms/{id}`); any other path has the one above, or is refused when there is none. */
  paths?: Record<string, Omit<WsMockDefinition, 'paths' | 'origins'>>;
  /** Origins of web pages that may connect besides pages served from this computer (`https://app.example`; `*`: any). */
  origins?: string[];
}

export interface WsMockServer {
  /** `ws://127.0.0.1:8090`: what a client connects to (any path). */
  url: string;
  port: number;
  /** Clients connected now. */
  clients(): number;
  /** Send a message to every client (a push from a test). */
  broadcast(text: string): number;
  close(): Promise<void>;
}

export interface WsMockOptions {
  port?: number;
  /** Only loopback addresses are allowed: a mock server is a development tool. */
  host?: string;
  onEvent?: (e: { kind: 'open' | 'message' | 'reply' | 'close'; client: number; text?: string; rule?: number; code?: number }) => void;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_MESSAGE = 1024 * 1024;
const MAX_CLIENTS = 200;
/** How long a client has to close its side after a close frame, before the connection is cut. */
const CLOSE_GRACE_MS = 2000;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const asList = (v: unknown, what: string): string[] => {
  if (v === undefined || v === null) return [];
  const list = Array.isArray(v) ? v : [v];
  return list.map((x) => {
    if (typeof x === 'string') return x;
    if (typeof x === 'object' && x !== null) return JSON.stringify(x); // a message written as YAML is sent as JSON
    if (typeof x === 'number' || typeof x === 'boolean') return String(x);
    throw new ApsError('ValidationError', `${what} must be text (or an object, sent as JSON)`);
  });
};

/** A WebSocket mock definition from YAML or JSON text, checked. */
export function loadWsMock(text: string): WsMockDefinition {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new ApsError('ValidationError', `The WebSocket mock can't be read: ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ApsError('ValidationError', 'A WebSocket mock is an object with `onConnect`, `rules`, `every` and `echo`');
  return checked(raw as Record<string, unknown>);
}

function checked(d: Record<string, unknown>, ofPath = false): WsMockDefinition {
  const fields = ['name', 'onConnect', 'rules', 'every', 'echo', ...(ofPath ? [] : ['paths', 'origins'])];
  const unknown = Object.keys(d).filter((k) => !fields.includes(k));
  if (unknown.length) throw new ApsError('ValidationError', `A WebSocket mock has no "${unknown[0]}"${ofPath ? ' in a path' : ''}: its fields are ${fields.join(', ')}`);
  if (d.paths !== undefined && (!d.paths || typeof d.paths !== 'object' || Array.isArray(d.paths))) throw new ApsError('ValidationError', '`paths` is a conversation for each path, e.g. { /rooms/{id}: { onConnect: [hello] } }');
  const paths = Object.entries((d.paths as Record<string, unknown> | undefined) ?? {}).map(([path, v]): [string, WsMockDefinition] => {
    if (!path.startsWith('/')) throw new ApsError('ValidationError', `The path "${path}" starts with /`);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ApsError('ValidationError', `${path}: a conversation is an object with \`onConnect\`, \`rules\`, \`every\` and \`echo\``);
    try {
      return [path, checked(v as Record<string, unknown>, true)];
    } catch (e) {
      throw e instanceof ApsError ? new ApsError(e.kind, `${path}: ${e.message}`) : e;
    }
  });
  if (d.origins !== undefined && !(Array.isArray(d.origins) && d.origins.every((x) => typeof x === 'string' && x.trim())))
    throw new ApsError('ValidationError', '`origins` is a list of the pages that may connect, e.g. [https://app.example], or ["*"] for any page');
  const origins = ((d.origins as string[] | undefined) ?? []).map((x) => x.trim().replace(/\/+$/, '').toLowerCase());
  if (d.rules !== undefined && !Array.isArray(d.rules)) throw new ApsError('ValidationError', '`rules` is a list of { when, reply }');
  const rules = ((d.rules as unknown[] | undefined) ?? []).map((r, i): WsMockRule => {
    const what = `Rule ${i + 1}`;
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new ApsError('ValidationError', `${what} is not an object with \`when\` and \`reply\``);
    const rule = r as Record<string, unknown>;
    const when = rule.when as Record<string, unknown> | undefined;
    if (when !== undefined) {
      if (!when || typeof when !== 'object' || Array.isArray(when)) throw new ApsError('ValidationError', `${what}: \`when\` is one of { equals }, { contains }, { matches }, { json }`);
      const keys = Object.keys(when);
      const bad = keys.find((k) => !['equals', 'contains', 'matches', 'json'].includes(k));
      if (bad || !keys.length) throw new ApsError('ValidationError', `${what}: \`when\` is one of { equals }, { contains }, { matches }, { json }${bad ? `, not "${bad}"` : ''}`);
      if (when.matches !== undefined) compileUserRegex(String(when.matches), '', `${what}: the pattern`);
      if (when.json !== undefined && (typeof when.json !== 'object' || when.json === null || Array.isArray(when.json)))
        throw new ApsError('ValidationError', `${what}: \`when.json\` is the fields the message must have, e.g. { type: subscribe }`);
    }
    if (rule.reply === undefined && rule.close === undefined) throw new ApsError('ValidationError', `${what} does nothing: give it a \`reply\` or \`close\``);
    const delayMs = rule.delayMs === undefined ? undefined : Number(rule.delayMs);
    if (delayMs !== undefined && !(delayMs >= 0 && delayMs <= 60_000)) throw new ApsError('ValidationError', `${what}: \`delayMs\` is 0 to 60000`);
    const reply = asList(rule.reply, `${what}: \`reply\``);
    return {
      ...(when
        ? {
            when: {
              ...(when.equals !== undefined ? { equals: String(when.equals) } : {}),
              ...(when.contains !== undefined ? { contains: String(when.contains) } : {}),
              ...(when.matches !== undefined ? { matches: String(when.matches) } : {}),
              ...(when.json !== undefined ? { json: when.json as Record<string, unknown> } : {}),
            },
          }
        : {}),
      ...(reply.length ? { reply } : {}),
      ...(delayMs ? { delayMs } : {}),
      ...(rule.close ? { close: rule.close === true ? true : (rule.close as { code?: number; reason?: string }) } : {}),
    };
  });
  let every: WsMockDefinition['every'];
  if (d.every !== undefined) {
    const e = d.every as { ms?: unknown; send?: unknown };
    const ms = Number(e?.ms);
    // (`send:` with nothing after it is null, `send: []` is no message: neither is something to push)
    const send = e && typeof e === 'object' ? asList(e.send, '`every.send`')[0] : undefined;
    if (!e || typeof e !== 'object' || !(ms >= 50 && ms <= 3_600_000) || send === undefined || send === '')
      throw new ApsError('ValidationError', '`every` is { ms, send }: a message pushed to every client each `ms` (50 ms to an hour)');
    every = { ms, send };
  }
  return {
    ...(d.name !== undefined ? { name: String(d.name) } : {}),
    onConnect: asList(d.onConnect, '`onConnect`'),
    rules,
    ...(every ? { every } : {}),
    echo: d.echo === true,
    ...(paths.length ? { paths: Object.fromEntries(paths) } : {}),
    ...(origins.length ? { origins } : {}),
  };
}

/** Every field of `part` is in `whole` with the same value (objects recursively). */
function hasFields(whole: unknown, part: unknown): boolean {
  if (typeof part !== 'object' || part === null) return whole === part || String(whole) === String(part);
  if (typeof whole !== 'object' || whole === null) return false;
  if (Array.isArray(part)) return Array.isArray(whole) && part.length === whole.length && part.every((p, i) => hasFields(whole[i], p));
  return Object.entries(part).every(([k, v]) => hasFields((whole as Record<string, unknown>)[k], v));
}

const parseJson = (text: string): unknown => {
  if (!/^\s*[[{"]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The first rule that answers a message (its index), or -1. */
export function matchWsRule(rules: WsMockRule[], text: string): number {
  let json: unknown;
  let parsed = false;
  return rules.findIndex((r) => {
    const w = r.when;
    if (!w) return true;
    if (w.equals !== undefined && text.trim() !== w.equals.trim()) return false;
    if (w.contains !== undefined && !text.includes(w.contains)) return false;
    if (w.matches !== undefined && !safeTest(compileUserRegex(w.matches, '', 'The pattern'), text.slice(0, 16_384)).matched) return false;
    if (w.json !== undefined) {
      if (!parsed) ((json = parseJson(text)), (parsed = true));
      if (json === undefined || !hasFields(json, w.json)) return false;
    }
    return true;
  });
}

/** Whether the end of `before` is inside a JSON string (an odd number of quotes that are not escaped). */
const insideString = (before: string): boolean => (before.match(/\\.|"/gs) ?? []).filter((x) => x === '"').length % 2 === 1;

/**
 * A reply with `{{message}}`, `{{json.path.to.field}}` and dynamic variables filled in; other `{{…}}` text stays. Inside a text
 * of a JSON reply (`{"said":"{{message}}"}`) quotes and line breaks of the message are escaped, so that the reply stays JSON.
 */
export function fillWsReply(template: string, message: string): string {
  if (!template.includes('{{')) return template;
  let json: unknown;
  let parsed = false;
  const isJson = /^\s*[{[]/.test(template) && !/^\s*\{\{/.test(template);
  return template.replace(/\{\{\s*(\$?[\w.$-]+(?:\([^)]*\))?)\s*\}\}/g, (m, name: string, at: number) => {
    const text = (s: string) => (isJson && /["\\\u0000-\u001f]/.test(s) && insideString(template.slice(0, at)) ? JSON.stringify(s).slice(1, -1) : s);
    if (name === 'message') return text(message);
    if (name === 'json' || name.startsWith('json.')) {
      if (!parsed) ((json = parseJson(message)), (parsed = true));
      const v =
        name === 'json'
          ? json
          : name
              .slice(5)
              .split('.')
              .reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), json);
      return v === undefined ? '' : text(typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    if (name.startsWith('$')) {
      const v = dynamicValue(name);
      return v === undefined ? m : String(v);
    }
    return m;
  });
}

interface Client {
  id: number;
  /** The conversation of the path it connected to. */
  def: WsMockDefinition;
  socket: Duplex;
  buffered: Buffer;
  /** A message that comes in pieces (continuation frames). */
  parts: Buffer[];
  partsSize: number;
  /** What the message being read is: 1 text, 2 binary, 0 when none is under way. */
  kind: number;
  closed: boolean;
}

/** The conversation of a path: the one written for it (literal segments first), else the definition's own; undefined: none. */
export function wsConversationFor(def: WsMockDefinition, url: string | undefined): WsMockDefinition | undefined {
  if (!def.paths) return def;
  const segments = (p: string) => p.split('?')[0]!.split('/').filter(Boolean);
  const actual = segments(url ?? '/');
  let best: { def: WsMockDefinition; score: number } | undefined;
  for (const [path, conversation] of Object.entries(def.paths)) {
    const want = segments(path);
    if (want.length !== actual.length) continue;
    const wild = want.map((s) => /^\{.*\}$/.test(s));
    if (!want.every((s, i) => wild[i] || s === actual[i])) continue;
    const score = wild.filter((w) => !w).length;
    if (!best || score > best.score) best = { def: conversation, score };
  }
  return best?.def ?? (def.onConnect?.length || def.rules?.length || def.every || def.echo ? def : undefined);
}

/** Serve a WebSocket mock on localhost. */
export async function startWsMockServer(def: WsMockDefinition, opts: WsMockOptions = {}): Promise<WsMockServer> {
  const host = opts.host ?? '127.0.0.1';
  if (!LOCAL_HOSTS.has(host)) throw new ApsError('ConfigurationError', `The WebSocket mock only listens on localhost, not ${host}`);
  const clients = new Set<Client>();
  // every connection that was upgraded, also one that was told to close and has not gone yet: `close` cuts them all
  const sockets = new Set<Duplex>();
  let nextId = 1;
  const allowedOrigins = new Set((def.origins ?? []).map((o) => o.replace(/\/+$/, '').toLowerCase()));

  const sendText = (c: Client, text: string, rule?: number) => {
    if (c.closed) return;
    c.socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8'), false));
    opts.onEvent?.({ kind: 'reply', client: c.id, text, ...(rule !== undefined ? { rule } : {}) });
  };
  const drop = (c: Client, code?: number) => {
    if (c.closed) return;
    c.closed = true;
    clients.delete(c);
    opts.onEvent?.({ kind: 'close', client: c.id, ...(code !== undefined ? { code } : {}) });
  };
  /** End a connection: our side is closed, and the socket is cut when the other side does not close its own in time (`now`: at once, when what was written has gone out). */
  const hangUp = (socket: Duplex, now = false) => {
    if (socket.destroyed) return;
    if (now) return void ((socket as Socket).destroySoon ? (socket as Socket).destroySoon() : socket.destroy());
    socket.end();
    const t = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS);
    t.unref();
    socket.once('close', () => clearTimeout(t));
  };
  const closeClient = (c: Client, code = 1000, reason = '', now = false) => {
    if (c.closed) return;
    // (a code that cannot be sent, from a definition or from the client's own close frame, is answered as a normal close)
    const sent = Number.isInteger(code) && code >= 1000 && code <= 4999 && ![1004, 1005, 1006, 1015].includes(code) ? code : 1000;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(sent, 0);
    body.write(reason, 2);
    c.socket.write(encodeFrame(0x8, body.subarray(0, 125), false));
    hangUp(c.socket, now);
    drop(c, code);
  };

  const onMessage = async (c: Client, text: string, binary?: Buffer) => {
    opts.onEvent?.({ kind: 'message', client: c.id, text });
    const { def } = c;
    const rules = def.rules ?? [];
    const i = matchWsRule(rules, text);
    if (i < 0) {
      // a binary message comes back as the bytes it was, in a binary frame
      if (def.echo && binary && !c.closed) {
        c.socket.write(encodeFrame(0x2, binary, false));
        opts.onEvent?.({ kind: 'reply', client: c.id, text });
      } else if (def.echo) sendText(c, text);
      return;
    }
    const rule = rules[i]!;
    if (rule.delayMs) await new Promise((ok) => setTimeout(ok, rule.delayMs));
    for (const r of typeof rule.reply === 'string' ? [rule.reply] : (rule.reply ?? [])) sendText(c, fillWsReply(r, text), i);
    if (rule.close) closeClient(c, rule.close === true ? 1000 : (rule.close.code ?? 1000), rule.close === true ? '' : (rule.close.reason ?? ''));
  };

  /** Frames out of the bytes read so far: text and binary messages (pieces joined), ping answered, close answered. */
  const read = (c: Client) => {
    for (;;) {
      const b = c.buffered;
      if (b.length < 2) return;
      const fin = (b[0]! & 0x80) !== 0;
      // (no extension is agreed in the handshake, so the reserved bits mean nothing a mock can read)
      if (b[0]! & 0x70) return closeClient(c, 1002, 'reserved bits');
      const opcode = b[0]! & 0x0f;
      const masked = (b[1]! & 0x80) !== 0;
      let len = b[1]! & 0x7f;
      let at = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        at = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return closeClient(c, 1009, 'message too large');
        len = Number(big);
        at = 10;
      }
      // a client must mask what it sends (RFC 6455 5.1)
      if (!masked) return closeClient(c, 1002, 'unmasked frame');
      if (len > MAX_MESSAGE) return closeClient(c, 1009, 'message too large');
      if (b.length < at + 4 + len) return;
      const key = b.subarray(at, at + 4);
      const payload = Buffer.from(b.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ key[i & 3]!;
      c.buffered = b.subarray(at + 4 + len);
      if (opcode >= 0x8) {
        // a control frame is whole and short (RFC 6455 5.5)
        if (!fin || len > 125) return closeClient(c, 1002, 'control frame');
        if (opcode === 0x8) return closeClient(c, payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
        if (opcode === 0x9) {
          c.socket.write(encodeFrame(0xa, payload, false));
          continue;
        }
        if (opcode === 0xa) continue;
        return closeClient(c, 1002, 'unknown frame');
      }
      if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) return closeClient(c, 1002, 'unknown frame');
      // a message starts with a text or binary frame and goes on with continuation frames, nothing else in between
      if (opcode === 0x0 ? !c.kind : !!c.kind) return closeClient(c, 1002, opcode === 0x0 ? 'continuation of nothing' : 'message not finished');
      if (opcode !== 0x0) c.kind = opcode;
      c.parts.push(payload);
      c.partsSize += payload.length;
      if (c.partsSize > MAX_MESSAGE) return closeClient(c, 1009, 'message too large');
      if (!fin) continue;
      const whole = c.parts.length === 1 ? c.parts[0]! : Buffer.concat(c.parts);
      const binary = c.kind === 0x2;
      c.parts = [];
      c.partsSize = 0;
      c.kind = 0;
      void onMessage(c, whole.toString('utf8'), binary ? whole : undefined).catch(() => closeClient(c, 1011, 'mock error'));
    }
  };

  const server = createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain', upgrade: 'websocket' });
    res.end('This is a WebSocket mock: connect with ws://');
  });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const key = req.headers['sec-websocket-key'];
    // (answered, then cut: a refused connection is not kept open by a client that does not close)
    const refuse = (status: string) => void socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () => socket.destroy());
    socket.on('error', () => undefined);
    // DNS rebinding: a page on another name that resolves to this computer sends its own Host header
    if (!isLoopbackHostHeader(req.headers.host)) return refuse('421 Misdirected Request');
    // a page of another site: any site a person visits can open a WebSocket to localhost, and read what the mock sends
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim().replace(/\/+$/, '').toLowerCase() : '';
    if (origin && !isLoopbackOrigin(origin) && !allowedOrigins.has('*') && !allowedOrigins.has(origin)) return refuse('403 Forbidden');
    if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') return refuse('400 Bad Request');
    if (clients.size >= MAX_CLIENTS) return refuse('503 Service Unavailable');
    const conversation = wsConversationFor(def, req.url);
    if (!conversation) return refuse('404 Not Found');
    const accept = createHash('sha1')
      .update(key + GUID)
      .digest('base64');
    const wanted = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')[0]
      ?.trim();
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${wanted ? `Sec-WebSocket-Protocol: ${wanted}\r\n` : ''}\r\n`);
    const c: Client = { id: nextId++, def: conversation, socket, buffered: Buffer.alloc(0), parts: [], partsSize: 0, kind: 0, closed: false };
    clients.add(c);
    sockets.add(socket);
    opts.onEvent?.({ kind: 'open', client: c.id });
    socket.on('data', (d: Buffer) => {
      if (c.closed) return; // told to close: what still comes in is not read
      c.buffered = c.buffered.length ? Buffer.concat([c.buffered, d]) : d;
      read(c);
    });
    socket.on('close', () => (sockets.delete(socket), drop(c)));
    socket.on('error', () => drop(c));
    for (const m of conversation.onConnect ?? []) sendText(c, fillWsReply(m, ''));
    // what the client sent right behind its handshake
    if (head?.length) {
      c.buffered = Buffer.from(head);
      read(c);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      reject(e.code === 'EADDRINUSE' ? new ApsError('ConfigurationError', `Port ${opts.port} is already in use`, { suggestions: ['Pick another port, or 0 for any free port.'] }) : e),
    );
    server.listen(opts.port ?? 0, host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const broadcast = (text: string) => {
    // (filled per client: {{$guid}} is another one for each)
    for (const c of clients) sendText(c, fillWsReply(String(text ?? ''), ''));
    return clients.size;
  };
  // (a timer's error would be an uncaught one, which ends the process: a push that fails is skipped)
  const timers = [def, ...Object.values(def.paths ?? {})].flatMap((d) => {
    if (!d.every) return [];
    const { ms, send } = d.every;
    const push = () => {
      try {
        if (typeof send === 'string' && send) for (const c of clients) if (c.def === d) sendText(c, fillWsReply(send, ''));
      } catch {
        /* the next tick tries again */
      }
    };
    const timer = setInterval(push, ms);
    timer.unref();
    return [timer];
  });
  return {
    url: `ws://${host.includes(':') ? `[${host}]` : host}:${port}`,
    port,
    clients: () => clients.size,
    broadcast,
    close: () =>
      new Promise((ok) => {
        timers.forEach((t) => clearInterval(t));
        // the close frame goes out, then every connection is cut: a client that never closes its side must not keep the server (and `close`) waiting
        for (const c of [...clients]) closeClient(c, 1001, 'mock stopped', true);
        for (const s of [...sockets]) hangUp(s, true);
        server.close(() => ok());
        server.closeAllConnections?.();
      }),
  };
}
