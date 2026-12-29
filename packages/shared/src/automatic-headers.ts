import type { KeyValue } from './types.js';

/**
 * The headers a request gets without anyone writing them (gap 9 of planning/market-comparison-2026-12-27.md): what the
 * client adds, what each value is, and which of them a request may leave out (`settings.omitHeaders`). One list for the
 * engine that sends them, the Headers tab that shows them and the importers that carry the choice of other tools.
 */
export const OMITTABLE_HEADERS = ['User-Agent', 'Accept', 'Accept-Encoding', 'Accept-Language', 'Sec-Fetch-Mode', 'Content-Type'] as const;

const OMITTABLE = new Map(OMITTABLE_HEADERS.map((n) => [n.toLowerCase(), n as string]));

/** The names of `settings.omitHeaders` that can be left out, lowercase and once each (a list from a file may hold anything). */
export function omittedHeaders(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((n) => String(n).trim().toLowerCase()))].filter((n) => OMITTABLE.has(n));
}

/** What of a request decides its automatic headers. */
export interface AutomaticHeaderSource {
  method?: string;
  url: string;
  headers?: KeyValue[];
  body?: { type: string; contentType?: string };
  settings?: { omitHeaders?: unknown };
}

export interface AutomaticHeader {
  name: string;
  value: string;
  why: string;
  /** `replaced`: a header of the same name is written (on the request, its folder or its collection), and that one is sent. */
  state: 'sent' | 'replaced' | 'left-out';
  /** HTTP itself needs it: it cannot be left out. */
  fixed?: true;
}

function contentTypeOf(body: AutomaticHeaderSource['body']): string | undefined {
  switch (body?.type) {
    case 'json':
      return 'application/json';
    case 'xml':
      return 'application/xml';
    case 'html':
      return 'text/html';
    case 'text':
      return 'text/plain';
    case 'form-urlencoded':
      return 'application/x-www-form-urlencoded';
    case 'multipart':
      return 'multipart/form-data; boundary=…';
    case 'binary':
      return body.contentType || 'application/octet-stream';
    default:
      return undefined;
  }
}

/** Where the URL leads, as the Host header says it; undefined while a variable or nothing stands there. */
function hostOf(url: string): string | undefined {
  const host = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#]+)/i.exec(url.trim())?.[1];
  return host?.replace(/^.*@/, '') || undefined;
}

/** The headers added to this request, in the order they are worth reading. `version`: TestPion's, for the User-Agent. */
export function automaticHeaders(request: AutomaticHeaderSource, version = ''): AutomaticHeader[] {
  const written = new Set((request.headers ?? []).filter((h) => h.enabled !== false && h.key).map((h) => h.key.trim().toLowerCase()));
  const omit = new Set(omittedHeaders(request.settings?.omitHeaders));
  const hasBody = !!request.body && request.body.type !== 'none' && !/^(GET|HEAD)$/i.test(request.method || 'GET');
  const contentType = contentTypeOf(request.body);
  const multipart = request.body?.type === 'multipart';
  const row = (name: string, value: string, why: string, fixed?: true): AutomaticHeader => {
    const key = name.toLowerCase();
    // (the content type of a form with files is always the client's: only it knows the boundary)
    const replaced = written.has(key) && !(multipart && key === 'content-type');
    return { name, value, why, state: replaced ? 'replaced' : omit.has(key) && !fixed ? 'left-out' : 'sent', ...(fixed ? { fixed } : {}) };
  };
  const url = request.url.trim();
  // (while the address is still a variable, or nothing, either may be sent)
  const encodings = /^https:/i.test(url) ? 'br, gzip, deflate, zstd' : !url || url.startsWith('{{') ? 'gzip, deflate (over https also br, zstd)' : 'gzip, deflate';
  return [
    row('User-Agent', version ? `TestPion/${version}` : 'TestPion', 'Names the program that sends the request'),
    row('Accept', '*/*', 'Any kind of answer is welcome'),
    row('Accept-Encoding', encodings, 'The answer may come compressed; without it, it comes as it is'),
    row('Accept-Language', '*', 'Any language is welcome'),
    row('Sec-Fetch-Mode', 'cors', 'What a browser sends with a call from a page'),
    ...(contentType ? [row('Content-Type', contentType, 'From the kind of body')] : []),
    row('Host', hostOf(request.url) ?? 'the host of the URL', 'From the URL', true),
    row('Connection', 'keep-alive', 'The connection is used again (HTTP/1.1)', true),
    ...(hasBody ? [row('Content-Length', 'the size of the body', 'From the body', true)] : []),
  ];
}

/**
 * Header rows as cURL reads them: an automatic header written without a value (`User-Agent:`) is one to leave out, not
 * one to send empty.
 */
export function splitOmitted(rows: KeyValue[]): { headers: KeyValue[]; omitHeaders?: string[] } {
  const isOmit = (h: KeyValue) => h.value === '' && OMITTABLE.has(h.key.trim().toLowerCase());
  const names = rows.filter(isOmit).map((h) => OMITTABLE.get(h.key.trim().toLowerCase())!);
  return names.length ? { headers: rows.filter((h) => !isOmit(h)), omitHeaders: [...new Set(names)] } : { headers: rows };
}
