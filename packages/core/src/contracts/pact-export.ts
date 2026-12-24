import type { Collection, CollectionNode, KeyValue, SavedExample, SavedHttpRequest } from '../model/types.js';
import { ApsError } from '../errors.js';
import { Redactor } from '../util/redact.js';

/** Headers a client or a server adds by itself: not a part of what the two agree on. */
const AUTOMATIC = /^(host|connection|user-agent|content-length|accept-encoding|cookie|date|server|transfer-encoding|keep-alive|cache-control|postman-token)$/i;

const json = (text: string): { value: unknown } | undefined => {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
};

/**
 * A Pact file (specification 3) of a collection: one interaction per saved example of an HTTP request, so what the consumer
 * expects is what it saved. The answer is matched by type (an id may be another id), its status and media type exactly.
 * Secret headers and fields never go along. `notes` says what was left out and why.
 */
export function collectionToPact(c: Collection, o: { consumer?: string; provider?: string } = {}): { text: string; notes: string[]; interactions: number } {
  const redactor = new Redactor();
  const notes: string[] = [];
  const variables = new Map((c.variables ?? []).filter((v) => v.enabled !== false && !redactor.isSensitiveKey(v.key)).map((v) => [v.key, String(v.value ?? '')]));
  const fill = (s: string) => {
    let out = s;
    for (let i = 0; i < 5 && out.includes('{{'); i++) out = out.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (all, k: string) => variables.get(k) ?? all);
    return out;
  };
  const headersOf = (list: KeyValue[] | undefined, keep: (name: string) => boolean) =>
    Object.fromEntries((list ?? []).filter((h) => h.enabled !== false && h.key && !AUTOMATIC.test(h.key) && !redactor.isSensitiveKey(h.key) && keep(h.key)).map((h) => [h.key, fill(h.value)]).filter(([, v]) => !v!.includes('{{')));
  const interactions: unknown[] = [];
  let without = 0;

  const add = (r: SavedHttpRequest, e: SavedExample, folders: string[]) => {
    const name = [...folders, r.name].join(' / ');
    const own = e.request;
    let url = fill(own?.url || r.request.url);
    for (const [k, v] of variables) url = url.replace(`:${k}/`, `${v}/`);
    // an address that is a variable of an environment ({{baseUrl}}/orders): the path is what follows it
    const local = url.replace(/^\{\{[^}]+\}\}/, 'http://provider.invalid');
    let u: URL;
    try {
      u = new URL(/^[a-z][\w+.-]*:\/\//i.test(local) ? local : `http://${local}`);
    } catch {
      return void notes.push(`${name}: ${e.name} (its address is not one: ${url})`);
    }
    for (const p of own ? [] : (r.request.params ?? [])) if (p.enabled !== false && p.key && !u.searchParams.has(p.key)) u.searchParams.append(p.key, fill(p.value));
    const query: Record<string, string[]> = {};
    for (const [k, v] of u.searchParams) if (!redactor.isSensitiveKey(k)) (query[k] ??= []).push(v);
    const bodyText = own ? own.body : r.request.body && ['json', 'text', 'xml', 'html'].includes(r.request.body.type) ? (r.request.body as { content?: string }).content : undefined;
    const sent = bodyText ? fill(bodyText) : undefined;
    const unfilled = /\{\{\s*([^{}]+?)\s*\}\}/.exec(`${decodeURIComponent(u.pathname + u.search)} ${sent ?? ''}`);
    if (unfilled) return void notes.push(`${name}: ${e.name} ({{${unfilled[1]}}} has no value in the collection; save the example with a real one)`);
    if (!own && r.request.body && !bodyText && r.request.body.type !== 'none') return void notes.push(`${name}: ${e.name} (a ${r.request.body.type} body has no place in a Pact file)`);
    const reqHeaders = headersOf(own?.headers ?? r.request.headers, () => true);
    const sentJson = sent ? json(sent) : undefined;
    if (sentJson && !Object.keys(reqHeaders).some((h) => /^content-type$/i.test(h))) reqHeaders['Content-Type'] = 'application/json';
    const type = e.headers.find((h) => /^content-type$/i.test(h.key))?.value.split(';')[0]!.trim();
    const answer = e.body ? json(e.body) : undefined;
    const structured = answer && typeof answer.value === 'object' && answer.value !== null;
    interactions.push({
      description: `${name}: ${e.name}`,
      request: {
        method: (own?.method || r.request.method).toUpperCase(),
        path: decodeURI(u.pathname),
        ...(Object.keys(query).length ? { query } : {}),
        ...(Object.keys(reqHeaders).length ? { headers: reqHeaders } : {}),
        ...(sent ? { body: sentJson ? redactor.redact(sentJson.value) : sent } : {}),
      },
      response: {
        status: e.status,
        ...(type ? { headers: { 'Content-Type': type } } : {}),
        // an answer in text (HTML, plain) is not a contract: only its media type is
        ...(structured ? { body: redactor.redact(answer.value), matchingRules: { body: { $: { combine: 'AND', matchers: [{ match: 'type' }] } } } } : {}),
      },
    });
  };
  const walk = (nodes: CollectionNode[], folders: string[]) => {
    for (const n of nodes) {
      if (n.kind === 'folder') walk(n.items, [...folders, n.name]);
      else if (n.kind === 'http') {
        if (n.examples?.length) for (const e of n.examples) add(n, e, folders);
        else without++;
      }
    }
  };
  walk(c.items, []);
  if (!interactions.length)
    throw new ApsError('ConfigurationError', `Nothing in "${c.name}" to write a contract from: ${notes[0] ?? 'no HTTP request has a saved example'}`, {
      suggestions: ['Send a request and save its answer as an example: each example is what the consumer expects'],
    });
  if (without) notes.push(`${without} request${without === 1 ? '' : 's'} without a saved example`);
  const pact = {
    consumer: { name: o.consumer?.trim() || 'consumer' },
    provider: { name: o.provider?.trim() || c.name },
    interactions,
    metadata: { pactSpecification: { version: '3.0.0' }, client: { name: 'testpion' } },
  };
  return { text: JSON.stringify(pact, null, 2) + '\n', notes, interactions: interactions.length };
}
