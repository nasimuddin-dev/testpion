/**
 * The operations and media types of an OpenAPI document, for every reader of one (import, outline, lint, diff, contract
 * check, coverage, fuzzing, design): what a path item holds in OpenAPI 2, 3.0, 3.1 and 3.2.
 *
 * 3.2 adds a `query` operation, `additionalOperations` (methods of one's own: COPY, PURGE …), `itemSchema` for a body
 * that is a sequence (JSON Lines, server-sent events) and examples as `dataValue` / `serializedValue`.
 */
import { isRecord } from '@testpion/shared';
import { deref } from '../util/json-ref.js';

type Json = Record<string, any>;

/** The methods with a field of their own in a path item. */
export const OPENAPI_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace', 'query'] as const;
const FIXED: ReadonlySet<string> = new Set(OPENAPI_METHODS);
export const isOpenApiMethod = (m: string): boolean => FIXED.has(m.toLowerCase());

/** Is the document of this version or later (`3.2`)? A Swagger 2 document is older than all of them. */
export function openApiAtLeast(doc: unknown, version: string): boolean {
  const [a = 0, b = 0] = String((doc as Json | undefined)?.openapi ?? '0').split('.').map(Number);
  const [x = 0, y = 0] = version.split('.').map(Number);
  return a > x || (a === x && b >= y);
}

export interface PathOperation {
  /** The method as a request sends it: `GET`, `QUERY`, `COPY`. */
  method: string;
  /** Where it stands in the path item: `['get']` or `['additionalOperations', 'COPY']`. */
  at: string[];
  op: Json;
}

/** Every operation of a path item (its reference already followed). One of `additionalOperations` that has a field of its own is left to that field. */
export function pathOperations(item: unknown): PathOperation[] {
  if (!isRecord(item)) return [];
  const out: PathOperation[] = [];
  for (const m of OPENAPI_METHODS) if (isRecord(item[m])) out.push({ method: m.toUpperCase(), at: [m], op: item[m] });
  if (isRecord(item.additionalOperations))
    for (const [m, op] of Object.entries(item.additionalOperations)) if (isRecord(op) && !isOpenApiMethod(m)) out.push({ method: m, at: ['additionalOperations', m], op });
  return out;
}

/** The operation of a path item for a method. Methods of `additionalOperations` are case-sensitive in HTTP: the exact one wins, then one that differs only in case. */
export function pathOperation(item: unknown, method: string): PathOperation | undefined {
  if (!isRecord(item)) return undefined;
  const m = method.toLowerCase();
  if (FIXED.has(m)) return isRecord(item[m]) ? { method: m.toUpperCase(), at: [m], op: item[m] } : undefined;
  const own = pathOperations(item).filter((o) => o.at.length > 1);
  return own.find((o) => o.method === method) ?? own.find((o) => o.method.toLowerCase() === m);
}

/** Where an operation of this method is written in a path item. */
export const operationPlace = (method: string): string[] => (isOpenApiMethod(method) ? [method.toLowerCase()] : ['additionalOperations', method]);

/* ------------------------------------------------------------------ media types */

/** A body that is a sequence of items, not one value. (`multipart/mixed` is one too; its parts are not read.) */
export const isSequential = (contentType: string): boolean => /^(application\/(jsonl|x-jsonl|x-jsonlines|ndjson|x-ndjson|(\w+\+)?json-seq)|text\/event-stream)$/i.test(contentType.split(';')[0]!.trim());

/** The media type of a content map that is one JSON value, if it has one. */
export const jsonMediaType = (content: unknown): string | undefined => (isRecord(content) ? Object.keys(content).find((k) => /json/i.test(k) && !isSequential(k)) : undefined);

/** The schema of a media type: its `schema`, or a list of what `itemSchema` says each item of a sequence is. */
export function mediaSchema(doc: unknown, media: unknown): any {
  const m = deref(doc as Json, media) as Json | undefined;
  return m?.schema ?? (isRecord(m?.itemSchema) ? { type: 'array', items: m.itemSchema } : undefined);
}

/** An Example Object's value: the data itself, or the text as it is sent (`serializedValue`). */
export function exampleValue(example: unknown): { value: unknown } | { text: string } | undefined {
  if (!isRecord(example)) return undefined;
  if (example.dataValue !== undefined) return { value: example.dataValue };
  if (example.value !== undefined) return { value: example.value };
  return typeof example.serializedValue === 'string' ? { text: example.serializedValue } : undefined;
}

/** The example of a media type: its own, else its first named one. */
export function mediaExample(doc: unknown, media0: unknown): { value: unknown } | { text: string } | undefined {
  const media = deref(doc as Json, media0) as Json | undefined;
  if (!isRecord(media)) return undefined;
  if (media.example !== undefined) return { value: media.example };
  return isRecord(media.examples) ? exampleValue(deref(doc as Json, Object.values(media.examples)[0])) : undefined;
}

/** The items of a sequence as the text of a body: one JSON value a line, or one event after the other. */
export function sequenceText(contentType: string, items: unknown[]): string {
  if (!/event-stream/i.test(contentType)) return items.map((i) => (/json-seq/i.test(contentType) ? '\u001e' : '') + JSON.stringify(i) + '\n').join('');
  return items
    .map((i) => {
      const e = isRecord(i) ? i : { data: i };
      const lines = ['event', 'id', 'retry'].filter((k) => e[k] !== undefined && e[k] !== null).map((k) => `${k}: ${String(e[k])}`);
      const data = typeof e.data === 'string' ? e.data : JSON.stringify(e.data ?? '');
      return [...lines, ...data.split(/\r\n|\n|\r/).map((l) => `data: ${l}`)].join('\n') + '\n\n';
    })
    .join('');
}

/** A body's items as OpenAPI 3.2 models them (an event is `{ data, event?, id?, retry? }`), or which one cannot be read. */
export function sequenceItems(contentType: string, text: string): { items: unknown[]; problem?: string } {
  const items: unknown[] = [];
  const body = text.replace(/^\uFEFF/, '');
  if (/event-stream/i.test(contentType)) {
    let event: Json = {};
    let data: string[] | undefined;
    // (an event ends with an empty line: one the stream was cut off in is not an event)
    for (const line of body.split(/\r\n|\n|\r/)) {
      if (!line) {
        if (data) items.push({ ...event, data: data.join('\n') });
        event = {};
        data = undefined;
        continue;
      }
      const colon = line.indexOf(':');
      if (colon === 0) continue;
      const name = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (name === 'data') (data ??= []).push(value);
      else if (name === 'event' || name === 'id') event[name] = value;
      else if (name === 'retry' && /^\d+$/.test(value)) event.retry = Number(value);
    }
    return { items };
  }
  const parts = body.split(/json-seq/i.test(contentType) ? /\u001e/ : /\r?\n/).filter((p) => p.trim());
  for (const [i, p] of parts.entries()) {
    try {
      items.push(JSON.parse(p));
    } catch {
      return { items, problem: `item ${i + 1} is not valid JSON` };
    }
  }
  return { items };
}
