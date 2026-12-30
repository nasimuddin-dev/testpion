import { STATUS_CODES, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import type { CachedAnswer } from './ai-cache.js';

/** What a browser needs to hand an answer to the page that asked: the server allowed the call when the browser asked it first (OPTIONS is never cached). */
export function corsFor(request: Record<string, string | string[] | undefined>): Record<string, string> {
  const origin = request.origin;
  return typeof origin === 'string' && origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'Origin' } : {};
}

/** A stored answer as the response of a server, so that everything that acts on a response acts on it too. */
export function cachedResponse(a: CachedAnswer, request: Record<string, string | string[] | undefined>): IncomingMessage {
  const body = Buffer.from(a.body, 'utf8');
  return Object.assign(Readable.from([body]), {
    statusCode: a.status,
    statusMessage: STATUS_CODES[a.status] ?? '',
    headers: { 'content-type': a.contentType, 'content-length': String(body.length), 'x-testpion-cache': 'hit', ...corsFor(request) },
    complete: true,
  }) as unknown as IncomingMessage;
}
