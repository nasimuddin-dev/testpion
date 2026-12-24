/** "Would my checks notice?" for the requests of a collection: each is judged on an answer it really gave (check-strength.ts). */
import type { CheckConfig, Collection, SavedHttpRequest } from '../model/types.js';
import type { WorkspaceStore } from '../storage/workspace.js';
import type { VariableScope } from '../vars/variables.js';
import { ApsError } from '../errors.js';
import { checkStrength, type CheckStrength, type StrengthResponse } from '../eval/check-strength.js';
import { historyResponse } from '../storage/history-compare.js';
import { collectionRequests, collectionRequestToTest, folderChain, type CollectionRequestRef } from './collection-run.js';

export interface RequestCheckStrength extends CheckStrength {
  id: string;
  name: string;
  /** Where the answer came from: a saved example, or the last good answer in the history. */
  from: string;
}

export interface CollectionCheckStrength {
  tried: number;
  noticed: number;
  requests: RequestCheckStrength[];
  /** Requests with no answer to try their checks on. */
  noAnswer: Array<{ id: string; name: string }>;
}

const good = (s: unknown) => Number(s) >= 200 && Number(s) < 400;

/** The answer a request's checks are tried on: its first example with a 2xx or 3xx status, else its last good one in the history. */
function answerOf(ref: CollectionRequestRef, store: WorkspaceStore | undefined): { from: string; response: StrengthResponse } | undefined {
  const e = (ref.node as SavedHttpRequest).examples?.find((x) => good(x.status));
  if (e) return { from: `example "${e.name}"`, response: { status: e.status, headers: e.headers.filter((h) => h.enabled !== false).map((h) => [h.key, h.value]), body: e.body } };
  for (const h of store?.meta.listHistory({ requestId: ref.id, limit: 20 }).items ?? []) {
    if (!good(h.status)) continue;
    const r = historyResponse(store!, h);
    if (r.body !== undefined && !r.bodyTruncated) return { from: `the answer of ${h.timestamp}`, response: { status: Number(h.status), headers: r.headers, body: r.body, latencyMs: h.durationMs } };
  }
  return undefined;
}

export async function collectionCheckStrength(
  collection: Collection,
  opts: { store?: WorkspaceStore; vars: VariableScope; selection?: string[]; readFile?: (path: string) => string; signal?: AbortSignal },
): Promise<CollectionCheckStrength> {
  const refs = collectionRequests(collection, opts.selection).filter((r) => r.node.kind === 'http');
  if (!refs.length) throw new ApsError('ValidationError', 'There are no HTTP requests to look at');
  const out: CollectionCheckStrength = { tried: 0, noticed: 0, requests: [], noAnswer: [] };
  const vars = opts.vars.cloneWithoutSecrets();
  for (const ref of refs) {
    opts.signal?.throwIfAborted();
    const name = [...ref.path, ref.name].join(' / ');
    const answer = answerOf(ref, opts.store);
    if (!answer) {
      out.noAnswer.push({ id: ref.id, name });
      continue;
    }
    const test = collectionRequestToTest(collection, ref);
    if (test.type !== 'http') continue;
    const r = await checkStrength({
      response: answer.response,
      checks: vars.resolveDeep([...(test.assertions ?? [])]),
      testScript: test.testScript,
      variables: { ...vars.toObject(), ...test.variables },
      request: { method: test.request.method, url: vars.resolve(test.request.url) },
      readFile: opts.readFile,
      signal: opts.signal,
    });
    out.tried += r.tried;
    out.noticed += r.noticed;
    out.requests.push({ id: ref.id, name, from: answer.from, ...r });
  }
  return out;
}

/** The same for one request as it is being edited: its checks and script as they are now, on the answer given. */
export async function requestCheckStrength(
  p: { request: { method: string; url: string }; checks: CheckConfig[]; testScript?: string; response: StrengthResponse; collection?: Collection; requestId?: string },
  opts: { vars: VariableScope; readFile?: (path: string) => string; signal?: AbortSignal },
): Promise<CheckStrength> {
  const collection = p.collection ?? ({ id: '', name: '', items: [] } as unknown as Collection);
  const node: SavedHttpRequest = { kind: 'http', id: p.requestId ?? '', name: '', request: p.request as SavedHttpRequest['request'], testScript: p.testScript };
  const test = collectionRequestToTest(collection, { id: node.id, name: '', path: [], folders: p.requestId ? folderChain(collection, p.requestId) : [], node });
  const vars = opts.vars.cloneWithoutSecrets();
  return checkStrength({
    response: p.response,
    checks: vars.resolveDeep(p.checks),
    testScript: 'testScript' in test ? test.testScript : undefined,
    variables: { ...vars.toObject(), ...test.variables },
    request: { method: p.request.method, url: vars.resolve(p.request.url) },
    readFile: opts.readFile,
    signal: opts.signal,
  });
}
