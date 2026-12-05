/**
 * Stateful fuzzing from an OpenAPI document (`testpion fuzz --stateful`): what single requests cannot find. For every
 * resource the document describes (a collection path that takes POST, and its item path `…/{id}`), one sequence is run
 * against the API: create it, read it, change it, delete it, then use it after the delete. The answers are judged
 * against each other, not only against the document:
 *
 * - the resource just created must be readable, with the values that were sent;
 * - after the delete it must be gone (a read that still answers 2xx is a use-after-delete; a change that still answers
 *   2xx brought it back);
 * - no step may answer 5xx (a second delete, a change of something deleted: the classic places for a null reference).
 *
 * Every sequence works on a resource it created itself, so DELETE is part of it; like `fuzz`, it only targets local or
 * private-network hosts unless told otherwise.
 */
import { ApsError } from '../errors.js';
import type { HttpRequestSpec } from '../model/types.js';
import { executeHttp, type HttpExecOptions } from '../protocols/http/client.js';
import { deref } from '../util/json-ref.js';
import { loadOpenApi } from './contract.js';
import { assertFuzzTarget, fuzzCases } from './fuzz.js';

type Json = Record<string, any>;

export type StatefulStepName = 'create' | 'read' | 'update' | 'read-after-update' | 'delete' | 'read-after-delete' | 'update-after-delete' | 'delete-again';

export type StatefulVerdict =
  'ok' | 'server-error' | 'create-failed' | 'no-id' | 'not-found-after-create' | 'lost-write' | 'use-after-delete' | 'changed-after-delete' | 'unexpected-status' | 'not-authorized' | 'failed';

/** A resource of the document: where it is created and the operations on one of them. */
export interface StatefulResource {
  /** `/pets` */
  collection: string;
  /** `/pets/{id}` */
  item: string;
  /** The path parameter that names one resource (`id`). */
  idParam: string;
  /** Which operations the item path has. */
  read: boolean;
  update?: 'PUT' | 'PATCH';
  delete: boolean;
}

export interface StatefulStep {
  step: StatefulStepName;
  method: string;
  url: string;
  status?: number;
  verdict: StatefulVerdict;
  message: string;
  durationMs?: number;
  bodyPreview?: string;
}

export interface StatefulSequence {
  resource: StatefulResource;
  /** The id the API gave the resource it created. */
  id?: string;
  steps: StatefulStep[];
}

export interface StatefulFuzzReport {
  resources: number;
  requests: number;
  sequences: StatefulSequence[];
  counts: Record<StatefulVerdict, number>;
  /** Steps that found something (every verdict but ok, not-authorized and no-id). */
  findings: number;
  serverErrors: number;
}

/** The resources a document describes: POST on a path, and a path one `{parameter}` longer with GET, PUT / PATCH or DELETE. */
export function statefulResources(text: string, opts: { operations?: string[] } = {}): StatefulResource[] {
  const doc = loadOpenApi(text) as Json;
  const paths = (doc.paths as Json) ?? {};
  const wanted = opts.operations?.map((o) => o.toLowerCase());
  const out: StatefulResource[] = [];
  for (const [collection, item0] of Object.entries(paths)) {
    const c = deref(doc, item0) as Json | undefined;
    if (!c?.post) continue;
    const match = Object.keys(paths).find((p) => new RegExp(`^${collection.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\/$/, '')}/\\{[^/}]+\\}$`).test(p));
    if (!match) continue;
    const it = deref(doc, paths[match]) as Json | undefined;
    if (!it || !(it.get || it.put || it.patch || it.delete)) continue;
    if (wanted && !wanted.includes(collection.toLowerCase()) && !wanted.includes(`post ${collection}`.toLowerCase()) && !wanted.includes(String(c.post.operationId ?? '').toLowerCase())) continue;
    out.push({
      collection,
      item: match,
      idParam: /\{([^/}]+)\}$/.exec(match)![1]!,
      read: !!it.get,
      ...(it.put ? { update: 'PUT' as const } : it.patch ? { update: 'PATCH' as const } : {}),
      delete: !!it.delete,
    });
  }
  return out;
}

/** The id of a resource from the answer to its creation: the field the path parameter names, `id`, a field that ends in id, or the Location header's last segment. */
export function createdId(resource: StatefulResource, body: unknown, location?: string): string | undefined {
  const scalar = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : undefined);
  const from = (o: unknown): string | undefined => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return undefined;
    const r = o as Json;
    for (const k of [resource.idParam, 'id', '_id', 'uuid', 'Id', 'ID']) if (scalar(r[k]) !== undefined) return scalar(r[k]);
    const idish = Object.keys(r).find((k) => /id$/i.test(k) && scalar(r[k]) !== undefined);
    return idish ? scalar(r[idish]) : undefined;
  };
  // the resource itself, or wrapped once ({ data: {…} }, { pet: {…} })
  const direct = from(body);
  if (direct !== undefined) return direct;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    for (const v of Object.values(body as Json)) {
      const inner = from(v);
      if (inner !== undefined) return inner;
    }
  }
  const last = location ? decodeURIComponent(location.split(/[?#]/)[0]!.replace(/\/+$/, '').split('/').pop() ?? '') : '';
  return last || undefined;
}

const parseBody = (text: string | undefined): unknown => {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Fields that were sent and came back with another value (plain values only; what the API adds or leaves out is its own business). */
export function lostWrites(sent: unknown, got: unknown): string[] {
  if (!sent || !got || typeof sent !== 'object' || typeof got !== 'object' || Array.isArray(sent) || Array.isArray(got)) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(sent as Json)) {
    if (v === null || typeof v === 'object' || !(k in (got as Json))) continue;
    const back = (got as Json)[k];
    if (back !== null && typeof back !== 'object' && String(back) !== String(v)) out.push(k);
  }
  return out;
}

/** Run one sequence per resource and judge the steps against each other. */
export async function runStatefulFuzz(
  text: string,
  opts: {
    baseUrl?: string;
    operations?: string[];
    /** Fill {{variables}} (auth tokens) in a request. */
    resolve?: (r: HttpRequestSpec) => HttpRequestSpec;
    http?: HttpExecOptions;
    allowRemote?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    onStep?: (s: StatefulStep, resource: StatefulResource) => void;
  } = {},
): Promise<StatefulFuzzReport> {
  const resources = statefulResources(text, { operations: opts.operations });
  if (!resources.length)
    throw new ApsError('ValidationError', 'The document describes no resource to run a sequence on', {
      why: 'A stateful run needs a path that takes POST (/pets) and the same path with one parameter more (/pets/{id}) with GET, PUT, PATCH or DELETE.',
      suggestions: ['Run the single-request fuzzing instead (without --stateful).'],
    });
  const resolve = opts.resolve ?? ((r) => r);
  const sequences: StatefulSequence[] = [];
  let requests = 0;

  for (const resource of resources) {
    if (opts.signal?.aborted) break;
    // the valid request of each operation, as the single-request fuzzing builds it (example body, required parameters, auth)
    const valid = (method: string, path: string): HttpRequestSpec | undefined =>
      fuzzCases(text, { baseUrl: opts.baseUrl, operations: [`${method} ${path}`], includeDelete: true, maxPerOperation: 1 }).cases[0]?.request;
    const create = valid('POST', resource.collection);
    const seq: StatefulSequence = { resource, steps: [] };
    sequences.push(seq);
    if (!create) continue;

    const send = async (
      step: StatefulStepName,
      request: HttpRequestSpec,
      judge: (status: number, body: unknown) => { verdict: StatefulVerdict; message: string },
    ): Promise<{ status?: number; body?: unknown; location?: string; verdict: StatefulVerdict }> => {
      const req = resolve(request);
      let s: StatefulStep;
      let out: { status?: number; body?: unknown; location?: string } = {};
      try {
        assertFuzzTarget(req.url, opts.allowRemote);
        requests++;
        const { response } = await executeHttp({ ...req, settings: { ...req.settings, timeoutMs: opts.timeoutMs ?? 15_000, followRedirects: false } }, { ...opts.http, signal: opts.signal });
        const body = parseBody(response.bodyPreview);
        out = { status: response.status, body, location: response.headers.find(([k]) => k.toLowerCase() === 'location')?.[1] };
        const j =
          response.status >= 500
            ? { verdict: 'server-error' as const, message: `${response.status}: the server failed on ${step.replace(/-/g, ' ')}` }
            : response.status === 401 || response.status === 403
              ? { verdict: 'not-authorized' as const, message: `${response.status}: the request was not authorized (give the token: an environment, or --var accessToken=…)` }
              : judge(response.status, body);
        s = { step, method: req.method, url: req.url, status: response.status, ...j, durationMs: response.durationMs, bodyPreview: response.bodyPreview?.slice(0, 300) };
      } catch (e) {
        // a wrong target stops the run; anything else is this step's failure
        if (e instanceof ApsError && e.kind === 'ConfigurationError') throw e;
        s = { step, method: req.method, url: req.url, verdict: 'failed', message: (e as Error).message };
      }
      seq.steps.push(s);
      opts.onStep?.(s, resource);
      return { ...out, verdict: s.verdict };
    };

    const sentBody = parseBody(create.body && 'content' in create.body ? String(create.body.content) : undefined);
    const made = await send('create', create, (status) =>
      status < 300
        ? { verdict: 'ok', message: `${status}` }
        : { verdict: 'create-failed', message: `${status}: the valid example was not accepted, so the rest of the sequence was not run (check the example data)` },
    );
    if (made.verdict !== 'ok') continue;
    const id = createdId(resource, made.body, made.location);
    if (id === undefined) {
      seq.steps[seq.steps.length - 1] = {
        ...seq.steps[seq.steps.length - 1]!,
        verdict: 'no-id',
        message: `${made.status}: created, but the answer names no id (no "${resource.idParam}" or "id" field, no Location header), so the rest of the sequence was not run`,
      };
      continue;
    }
    seq.id = id;
    const itemUrl = `${create.url.split('?')[0]!.replace(/\/+$/, '')}/${encodeURIComponent(id)}`;
    const item = (method: string): HttpRequestSpec => {
      const base = valid(method, resource.item);
      return { ...(base ?? { method, headers: [], auth: create.auth }), method, url: itemUrl } as HttpRequestSpec;
    };
    const gone = (status: number) => status === 404 || status === 410;

    if (resource.read) {
      await send('read', item('GET'), (status, body) => {
        if (gone(status)) return { verdict: 'not-found-after-create', message: `${status}: the resource that was just created (${id}) cannot be read` };
        if (status >= 400) return { verdict: 'unexpected-status', message: `${status} for a resource that was just created` };
        const lost = lostWrites(
          sentBody,
          body && typeof body === 'object' && !Array.isArray(body) && !('id' in (body as Json)) && Object.keys(body as Json).length === 1 ? Object.values(body as Json)[0] : body,
        );
        return lost.length
          ? { verdict: 'lost-write', message: `${status}: ${lost.map((k) => `"${k}"`).join(', ')} came back with another value than was sent` }
          : { verdict: 'ok', message: `${status}` };
      });
    }
    if (resource.update) {
      const updated = await send('update', item(resource.update), (status) =>
        gone(status)
          ? { verdict: 'not-found-after-create', message: `${status}: the resource that was just created (${id}) cannot be changed` }
          : status >= 400
            ? { verdict: 'unexpected-status', message: `${status}: the valid example was not accepted as a change` }
            : { verdict: 'ok', message: `${status}` },
      );
      if (resource.read && updated.verdict === 'ok')
        await send('read-after-update', item('GET'), (status) =>
          status < 300 ? { verdict: 'ok', message: `${status}` } : { verdict: 'unexpected-status', message: `${status} for a resource that was just changed` },
        );
    }
    if (!resource.delete) continue;
    const deleted = await send('delete', item('DELETE'), (status) =>
      status < 300 ? { verdict: 'ok', message: `${status}` } : { verdict: 'unexpected-status', message: `${status}: the resource that was just created could not be deleted` },
    );
    if (deleted.verdict !== 'ok') continue;
    if (resource.read)
      await send('read-after-delete', item('GET'), (status) =>
        gone(status)
          ? { verdict: 'ok', message: `${status}` }
          : status < 300
            ? { verdict: 'use-after-delete', message: `${status}: the deleted resource (${id}) is still served` }
            : { verdict: 'unexpected-status', message: `${status} for a deleted resource (404 or 410 says it is gone)` },
      );
    if (resource.update)
      await send('update-after-delete', item(resource.update), (status) =>
        status < 300 ? { verdict: 'changed-after-delete', message: `${status}: a change to the deleted resource (${id}) was accepted` } : { verdict: 'ok', message: `${status}` },
      );
    // a second delete may say "gone" or "done" (idempotent): only a failure of the server is a finding
    await send('delete-again', item('DELETE'), (status) => ({ verdict: 'ok', message: `${status}` }));
  }

  const counts: Record<StatefulVerdict, number> = {
    ok: 0,
    'server-error': 0,
    'create-failed': 0,
    'no-id': 0,
    'not-found-after-create': 0,
    'lost-write': 0,
    'use-after-delete': 0,
    'changed-after-delete': 0,
    'unexpected-status': 0,
    'not-authorized': 0,
    failed: 0,
  };
  for (const s of sequences) for (const st of s.steps) counts[st.verdict]++;
  const findings = Object.entries(counts).reduce((n, [k, v]) => (k === 'ok' || k === 'not-authorized' || k === 'no-id' || k === 'create-failed' ? n : n + v), 0);
  return { resources: resources.length, requests, sequences, counts, findings, serverErrors: counts['server-error'] };
}

/** The findings of a stateful run as Markdown (a pull request comment, a file for the team). */
export function statefulFuzzMarkdown(r: StatefulFuzzReport): string {
  const lines = [
    '## API fuzzing: sequences',
    '',
    `${r.requests} requests in ${r.sequences.length} sequences (create, read, change, delete, use after delete): **${r.findings} findings**, ${r.serverErrors} of them server errors.`,
    '',
  ];
  for (const s of r.sequences) {
    const bad = s.steps.filter((x) => x.verdict !== 'ok');
    lines.push(`### ${s.resource.collection}${s.id !== undefined ? ` (created ${s.id})` : ''}`, '');
    if (!bad.length) lines.push(`All ${s.steps.length} steps as expected.`, '');
    else for (const x of bad) lines.push(`- **${x.step}** \`${x.method} ${x.url}\`: ${x.message}`);
    if (bad.length) lines.push('');
  }
  return lines.join('\n');
}
