/**
 * Incremental delivery: a query with `@defer` or `@stream` is answered in parts (multipart/mixed, or an event stream), the
 * first with what is ready and the others with what came later. The parts are put together into the one answer that checks,
 * scripts and the response view read, and kept with the time each arrived. Both formats in use are read: parts that name
 * their place (`path`), and the newer one where the first part announces what is `pending` and later parts refer to it by id.
 */
import { isRecord } from '@testpion/shared';
import type { HttpResponseData } from '../../model/types.js';

type Key = string | number;
type GraphQLErrors = Array<{ message: string; path?: unknown; locations?: unknown; extensions?: unknown }>;

export interface IncrementalAnswer {
  /** Each part as it came, with the milliseconds since the request was sent. */
  parts: Array<{ atMs: number; payload: unknown }>;
  /** Parts not kept (their data is in the answer). */
  partsDropped?: number;
  /** The connection ended before the part that says it is the last. */
  incomplete?: boolean;
}

const MAX_PARTS = 1000;
/** A part that never ends is not collected forever. */
const MAX_PART_CHARS = 64 * 1024 * 1024;

export const ACCEPT_INCREMENTAL = 'multipart/mixed;deferSpec=20220824, multipart/mixed, text/event-stream;q=0.5, application/graphql-response+json, application/json';

/** Whether the document asks for parts (comments and texts left out). */
export const asksForParts = (query: string): boolean => /@(defer|stream)\b/.test(query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*/g, ' '));

/** The JSON of each part of a multipart/mixed body, as its text arrives. */
class PartReader {
  private rest = '';
  private started = false;
  private ended = false;
  private searchFrom = 0;
  private readonly mark: string;
  constructor(contentType: string) {
    const b = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
    this.mark = `--${b?.[1] ?? b?.[2] ?? '-'}`;
  }
  push(text: string): unknown[] {
    const out: unknown[] = [];
    if (this.ended) return out;
    this.rest += text;
    for (;;) {
      if (!this.started) {
        const at = this.rest.startsWith(this.mark) ? 0 : this.rest.indexOf(`\n${this.mark}`);
        if (at < 0) break;
        this.rest = this.rest.slice(at + (at ? 1 : 0) + this.mark.length);
        this.started = true;
      }
      // (only what is new is searched: a long part in many chunks is not read again for each)
      const end = this.rest.indexOf(`\n${this.mark}`, this.searchFrom);
      if (end < 0) {
        this.searchFrom = Math.max(0, this.rest.length - this.mark.length - 1);
        if (this.rest.startsWith('--')) this.ended = true;
        if (this.rest.length > MAX_PART_CHARS) this.ended = true;
        break;
      }
      const part = this.rest.slice(0, end);
      this.rest = this.rest.slice(end + 1 + this.mark.length);
      this.searchFrom = 0;
      const json = payloadOf(part);
      if (json !== undefined) out.push(json);
      if (this.rest.startsWith('--')) {
        this.ended = true;
        break;
      }
    }
    return out;
  }
}
/** A part's JSON: after its headers and the empty line. */
function payloadOf(part: string): unknown {
  const body = /\r?\n\r?\n/.exec(part);
  return parsed(body ? part.slice(body.index + body[0].length) : part);
}
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const own = (o: unknown, k: Key): unknown => (o && typeof o === 'object' && Object.hasOwn(o, k) ? (o as Record<Key, unknown>)[k] : undefined);
const at = (root: unknown, path: Key[]): unknown => path.reduce<unknown>((o, k) => own(o, k), root);

/** Put the fields that came later into the object they belong to. */
function mergeInto(target: Record<string, unknown>, more: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(more)) {
    if (k === '__proto__') continue;
    const now = own(target, k);
    if (isRecord(now) && isRecord(v)) mergeInto(now, v);
    else if (Array.isArray(now) && Array.isArray(v)) v.forEach((x, i) => (isRecord(now[i]) && isRecord(x) ? mergeInto(now[i], x) : (now[i] = x)));
    else target[k] = v;
  }
}

/** One answer from its parts. */
export function mergeParts(payloads: unknown[]): { answer: Record<string, unknown>; complete: boolean } {
  const answer: Record<string, unknown> = {};
  const errors: unknown[] = [];
  const pending = new Map<string, Key[]>();
  let hasNext = false;
  const pathOf = (p: unknown): Key[] | undefined => (Array.isArray(p) && p.every((k) => typeof k === 'string' || typeof k === 'number') ? (p as Key[]) : undefined);
  const put = (path: Key[], data: unknown) => {
    if (!isRecord(data)) return;
    const target = path.length ? at(answer.data, path) : (answer.data ??= {});
    if (isRecord(target)) mergeInto(target, data);
  };
  for (const [i, p] of payloads.entries()) {
    if (!isRecord(p)) continue;
    if (typeof p.hasNext === 'boolean') hasNext = p.hasNext;
    if (Array.isArray(p.errors)) errors.push(...(p.errors as unknown[]));
    if (isRecord(p.extensions)) answer.extensions = { ...(answer.extensions as object | undefined), ...p.extensions };
    // (a part is copied: the answer grows, the kept part stays as it came)
    if (i === 0 || (p.data !== undefined && !p.path && answer.data === undefined)) {
      if (p.data !== undefined) answer.data = structuredClone(p.data);
    } else if (p.data !== undefined && pathOf(p.path)) put(pathOf(p.path)!, structuredClone(p.data));
    for (const x of Array.isArray(p.pending) ? p.pending : []) if (isRecord(x) && pathOf(x.path)) pending.set(String(x.id), pathOf(x.path)!);
    for (const x of Array.isArray(p.incremental) ? p.incremental : []) {
      if (!isRecord(x)) continue;
      if (Array.isArray(x.errors)) errors.push(...(x.errors as unknown[]));
      const named = x.id !== undefined ? pending.get(String(x.id)) : undefined;
      const path = named ? [...named, ...(pathOf(x.subPath) ?? [])] : pathOf(x.path);
      if (!path) continue;
      if (Array.isArray(x.items)) {
        // the older format names the index the first item goes to, the newer one the list
        const last = path.at(-1);
        const list = at(answer.data, named || typeof last !== 'number' ? path : path.slice(0, -1));
        if (!Array.isArray(list)) continue;
        const items = structuredClone(x.items) as unknown[];
        if (!named && typeof last === 'number' && last <= list.length) items.forEach((v, n) => (list[last + n] = v));
        else list.push(...items);
      } else put(path, structuredClone(x.data));
    }
    for (const x of Array.isArray(p.completed) ? p.completed : []) {
      if (!isRecord(x)) continue;
      if (Array.isArray(x.errors)) errors.push(...(x.errors as unknown[]));
      pending.delete(String(x.id));
    }
  }
  if (errors.length) answer.errors = errors;
  return { answer, complete: !hasNext };
}

/** Collects the parts of an answer while it arrives; `finish` turns the response into the one answer. */
export class IncrementalReader {
  private t0 = performance.now();
  private reader?: PartReader;
  private payloads: Array<{ atMs: number; payload: unknown }> = [];

  /** A request goes out (again: a persisted query is asked twice). */
  start(): void {
    this.t0 = performance.now();
    this.reader = undefined;
    this.payloads = [];
  }
  head(contentType: string): void {
    this.reader = /^multipart\/mixed/i.test(contentType) ? new PartReader(contentType) : undefined;
  }
  chunk(text: string): void {
    const atMs = Math.round(performance.now() - this.t0);
    for (const payload of this.reader?.push(text) ?? []) this.payloads.push({ atMs, payload });
  }
  finish(response: HttpResponseData): (IncrementalAnswer & { errors?: GraphQLErrors }) | undefined {
    // (an event stream: graphql-sse sends each part as a `next` event)
    if (!this.payloads.length) for (const e of response.events ?? []) if (e.event === 'next') this.payloads.push({ atMs: Math.round(e.atMs), payload: parsed(e.data) });
    if (!this.payloads.length) return undefined;
    const { answer, complete } = mergeParts(this.payloads.map((p) => p.payload));
    response.json = answer;
    response.bodyPreview = JSON.stringify(answer, null, 2);
    response.truncated = false;
    return { parts: this.payloads.slice(0, MAX_PARTS), ...(this.payloads.length > MAX_PARTS ? { partsDropped: this.payloads.length - MAX_PARTS } : {}), ...(complete ? {} : { incomplete: true }) };
  }
}
