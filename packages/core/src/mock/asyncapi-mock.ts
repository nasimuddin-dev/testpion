/**
 * A WebSocket mock from an AsyncAPI document (2.x and 3.0): a conversation for each WebSocket channel, at the channel's path.
 * What the application sends comes on connect and, the first of it, every few seconds; what a client sends is answered with the
 * reply the document names (3.0), else with the first message the application sends there. The definition is an ordinary one
 * (ws-mock.ts): it can be written to a file and changed.
 */
import { ApsError } from '../errors.js';
import { asyncApiMode, isAsyncApi, readAsyncApi } from '../import/asyncapi.js';
import { parseYaml, yaml } from '../util/lazy-yaml.js';
import { loadWsMock, type WsMockDefinition, type WsMockRule } from './ws-mock.js';

type Message = ReturnType<typeof readAsyncApi>['channels'][number]['send'][number];

const PUSH_MS = 5000;

const asText = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v ?? null));

/** The reply's text; the id that ties it to the question is taken from the message received. */
function replyText(reply: Message, to: Message): string {
  const at = reply.correlation;
  const from = to.correlation;
  if (!at || !from || !reply.payload || typeof reply.payload !== 'object') return asText(reply.payload);
  const payload = structuredClone(reply.payload) as Record<string, unknown>;
  let o: Record<string, unknown> | undefined = payload;
  for (const k of at.slice(0, -1)) o = o?.[k] && typeof o[k] === 'object' ? (o[k] as Record<string, unknown>) : undefined;
  if (!o) return asText(reply.payload);
  const last = at.at(-1)!;
  const slot = `{{json.${from.join('.')}}}`;
  const quoted = typeof o[last] !== 'number';
  o[last] = slot;
  const text = JSON.stringify(payload);
  return quoted ? text : text.replace(JSON.stringify(slot), slot);
}

/** The conversation of every WebSocket channel of the document. */
export function asyncApiWsMock(text: string): WsMockDefinition {
  const { name, servers, firstServer, channels } = readAsyncApi(text);
  const paths: NonNullable<WsMockDefinition['paths']> = {};
  const others = new Set<string>();
  for (const ch of channels) {
    const server = ch.serverNames.map((n) => servers.get(n)).find(Boolean) ?? firstServer;
    // (a document without servers says nothing of the protocol: taken as WebSocket)
    if (server && asyncApiMode(server.protocol) !== 'websocket') {
      others.add(server.protocol);
      continue;
    }
    const before = server ? (/^[a-z]+:\/\/[^/]*(\/.*)?$/i.exec(server.url)?.[1] ?? '') : '';
    const path = `${before.replace(/\/+$/, '')}/${ch.address.replace(/^\/+/, '')}`;
    const rules: WsMockRule[] = ch.send.flatMap((m) => {
      const declared = ch.replies.find((r) => r.to.some((x) => x.name === m.name))?.with;
      const reply = declared?.length ? declared : ch.read.slice(0, 1);
      if (!reply.length) return [];
      const fixed = m.fixed && Object.keys(m.fixed).length ? m.fixed : undefined;
      return [{ ...(fixed ? { when: { json: fixed } } : {}), reply: reply.map((r) => replyText(r, m)) }];
    });
    // the ones that answer any message come last, or no other would ever be asked
    rules.sort((a, b) => Number(!a.when) - Number(!b.when));
    const answers = new Set(ch.replies.flatMap((r) => r.with.map((m) => m.name)));
    const pushed = ch.read.filter((m) => !answers.has(m.name)).map((m) => asText(m.payload));
    paths[path] = { name: ch.address, ...(pushed.length ? { onConnect: pushed, every: { ms: PUSH_MS, send: pushed[0]! } } : {}), ...(rules.length ? { rules } : {}) };
  }
  if (!Object.keys(paths).length)
    throw new ApsError('ValidationError', `This AsyncAPI document has no WebSocket channel to mock${others.size ? ` (its servers speak ${[...others].join(', ')})` : ''}`, {
      suggestions: ['The mock speaks WebSocket. For Kafka or MQTT, start a broker on this computer and connect to it.'],
    });
  return { name, paths };
}

/** The same as the text of a definition file. */
export function asyncApiWsMockText(text: string): string {
  return `# Made from an AsyncAPI document. Each path is a channel: change what it sends and answers as you need.\n${yaml().stringify(asyncApiWsMock(text), { lineWidth: 0 })}`;
}

/** A definition file, or an AsyncAPI document. */
export function wsMockOf(text: string): WsMockDefinition {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    /* loadWsMock says what is wrong */
  }
  return isAsyncApi(doc) ? asyncApiWsMock(text) : loadWsMock(text);
}
