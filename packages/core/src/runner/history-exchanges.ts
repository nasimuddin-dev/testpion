/**
 * Requests of the History as exchanges (runner/flow-from-exchanges.ts), so a flow can be made of what was sent: the
 * History view's selection, `testpion flow from-history`, flow_from_exchanges with `history`, a drop on a flow's canvas.
 *
 * An entry keeps the request as it was written (its authorization and form fields beside the headers, secrets as
 * [REDACTED]) and the address as it was sent. A step needs all of it: the authorization is the request's own, or the one
 * its folder or collection gives it.
 */
import { ApsError } from '../errors.js';
import type { AuthConfig, BodyConfig, HistoryEntry } from '../model/types.js';
import { effectiveAuth } from '../protocols/http/auth-token.js';
import { historyResponse } from '../storage/history-compare.js';
import type { WorkspaceStore } from '../storage/workspace.js';
import type { FlowSourceExchange } from './flow-from-exchanges.js';

/** A flow is made of at most this many entries at once. */
const MAX_ENTRIES = 500;

interface Sent {
  method?: string;
  url?: string;
  endpoint?: string;
  headers?: Array<{ key: string; value: string; enabled?: boolean }>;
  body?: BodyConfig;
  auth?: AuthConfig;
  query?: string;
  variables?: unknown;
  operationName?: string;
}

const CONTENT_TYPE: Partial<Record<BodyConfig['type'], string>> = {
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  text: 'text/plain',
  'form-urlencoded': 'application/x-www-form-urlencoded',
  multipart: 'multipart/form-data',
};

/** The body as it went out. A file upload has no text to keep: its type alone says it is missing (the flow notes it). */
function bodyOf(body: BodyConfig | undefined): string | undefined {
  if (!body || body.type === 'none' || body.type === 'binary') return undefined;
  if (body.type === 'multipart') return 'multipart';
  if (body.type === 'form-urlencoded') return new URLSearchParams(body.fields.filter((f) => f.key && f.enabled !== false).map((f): [string, string] => [f.key, f.value])).toString();
  return body.content || undefined;
}

/** A GraphQL request's body, as the client sends it. */
function graphqlBody(r: Sent): string {
  let variables = r.variables;
  try {
    if (typeof variables === 'string') variables = variables.trim() ? JSON.parse(variables) : undefined;
  } catch {
    /* not JSON: as it was written */
  }
  return JSON.stringify({ query: r.query ?? '', ...(variables ? { variables } : {}), ...(r.operationName ? { operationName: r.operationName } : {}) });
}

/** The authorization the request was sent with: its own, else what its folder or collection gives. */
function authOf(store: WorkspaceStore, e: HistoryEntry, own: AuthConfig | undefined): AuthConfig | undefined {
  if (own && own.type !== 'inherit') return own.type === 'none' ? undefined : own;
  if (!e.collectionId) return undefined;
  try {
    const given = effectiveAuth(store.getCollection(e.collectionId), e.requestId)?.auth;
    return given && given.type !== 'none' && given.type !== 'inherit' ? given : undefined;
  } catch {
    return undefined; // the request or its collection is gone: the step is made without it
  }
}

/** A History entry as an exchange, or undefined when it was not an HTTP or GraphQL request. */
export function historyExchange(store: WorkspaceStore, id: string): FlowSourceExchange | undefined {
  const e = store.meta.getHistory(id);
  if (!e || (e.kind !== 'http' && e.kind !== 'graphql')) return undefined;
  const r = (e.request ?? {}) as Sent;
  // the address as it was sent: with its query, and without {{variables}} (a step needs an origin)
  const url = [e.url, r.url, r.endpoint].find((u) => u && URL.canParse(u));
  if (!url) return undefined;
  const graphql = e.kind === 'graphql';
  const headers = Object.fromEntries((r.headers ?? []).filter((h) => h.enabled !== false && h.key).map((h) => [h.key.toLowerCase(), h.value]));
  const requestBody = graphql ? graphqlBody(r) : bodyOf(r.body);
  const type = graphql ? 'application/json' : r.body && CONTENT_TYPE[r.body.type];
  if (requestBody !== undefined && type) headers['content-type'] ??= type;
  let auth = authOf(store, e, r.auth);
  // a key sent in the query is in the address already
  if (auth?.type === 'apiKey' && auth.in === 'query' && new URL(url).searchParams.has(auth.key)) auth = undefined;
  // the kept answer (a big one is cut there, and then not read as JSON)
  const kept = historyResponse(store, e);
  const responseBody = kept.bodyTruncated ? undefined : kept.body;
  const meta = (e.responseMeta ?? {}) as { headers?: Array<[string, string] | { key: string; value: string }>; contentType?: string };
  const responseHeaders = Array.isArray(meta.headers) ? Object.fromEntries(meta.headers.map((h) => (Array.isArray(h) ? [h[0].toLowerCase(), h[1]] : [h.key.toLowerCase(), h.value]))) : undefined;
  return {
    id: `history:${e.id}`,
    method: (graphql ? 'POST' : (r.method ?? e.method ?? 'GET')).toUpperCase(),
    url,
    startedAt: e.timestamp,
    requestHeaders: headers,
    ...(auth ? { auth } : {}),
    ...(requestBody !== undefined ? { requestBody } : {}),
    ...(typeof e.status === 'number' ? { status: e.status } : {}),
    ...(responseHeaders ? { responseHeaders } : {}),
    ...(responseBody !== undefined ? { responseBody } : {}),
    ...(meta.contentType ? { contentType: meta.contentType } : {}),
    kind: 'http',
  };
}

/** Entries as exchanges, in the order they were sent. Those that cannot be a step are said, not passed over. */
export function historyExchanges(store: WorkspaceStore, ids: string[]): { exchanges: FlowSourceExchange[]; notes: string[] } {
  const want = [...new Set(ids)];
  if (want.length > MAX_ENTRIES) throw new ApsError('ValidationError', `${want.length} entries: a flow is made of at most ${MAX_ENTRIES}`);
  const exchanges = want.map((id) => historyExchange(store, id)).filter((e) => e !== undefined);
  if (!exchanges.length)
    throw new ApsError('ValidationError', want.length ? 'None of these History entries can be a step: a flow is made of HTTP and GraphQL requests' : 'Say which History entries', { suggestions: ['Choose HTTP or GraphQL entries that are still in the History.'] });
  const left = want.length - exchanges.length;
  const files = want.filter((id) => (store.meta.getHistory(id)?.request as Sent | undefined)?.body?.type === 'binary').length;
  exchanges.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  return {
    exchanges,
    notes: [
      ...(left ? [`${left} of the ${want.length} entries ${left === 1 ? 'is' : 'are'} not in the flow: only HTTP and GraphQL requests that are still in the History can be steps.`] : []),
      ...(files ? [`${files === 1 ? 'One request sent a file' : `${files} requests sent a file`} as its body: choose the file again in ${files === 1 ? 'that step' : 'those steps'}.`] : []),
    ],
  };
}
