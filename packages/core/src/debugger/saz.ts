import { shortId } from '../util/ids.js';
import { readZip, type ZipEntry } from '../transfer/zip.js';
import type { DebuggerExchange } from './proxy.js';
import { decodeBody } from './shaping.js';

/**
 * Fiddler's SAZ archives (DBG-4): a zip with `raw/<n>_c.txt` (the request as sent), `raw/<n>_s.txt` (the response)
 * and `raw/<n>_m.xml` (timers, the client port, the process). A SAZ file is untrusted input, so it is opened by the
 * one hardened zip reader (transfer/zip.ts: entry count, inflated size, ratio, names, CRC), never by a reader of its own.
 */

/** Raw HTTP text (a request or a response) split into its line, headers and body. */
export function parseRawHttp(text: string): { line: string; headers: Record<string, string>; body: string } {
  const sep = text.indexOf('\r\n\r\n') >= 0 ? '\r\n\r\n' : '\n\n';
  const at = text.indexOf(sep);
  const head = at >= 0 ? text.slice(0, at) : text;
  const body = at >= 0 ? text.slice(at + sep.length) : '';
  const lines = head.split(/\r?\n/);
  const line = lines.shift() ?? '';
  const headers = new Map<string, string>();
  for (const l of lines) {
    const i = l.indexOf(':');
    if (i <= 0) continue;
    // one that is there more than once (each Set-Cookie) is one value, joined as the capture joins it
    const name = l.slice(0, i).trim().toLowerCase();
    const value = l.slice(i + 1).trim();
    const had = headers.get(name);
    headers.set(name, had === undefined ? value : `${had}${name === 'cookie' ? '; ' : ', '}${value}`);
  }
  return { line, headers: Object.fromEntries(headers), body };
}

/** The bytes of a chunked body put together; undefined when they are not chunks (a file whose body was unchunked already). */
function unchunked(body: Buffer): Buffer | undefined {
  const parts: Buffer[] = [];
  let at = 0;
  for (;;) {
    const nl = body.indexOf('\r\n', at, 'latin1');
    if (nl < 0 || nl - at > 200) return undefined;
    const size = /^([0-9a-f]{1,8})\s*(;.*)?$/i.exec(body.toString('latin1', at, nl));
    if (!size) return undefined;
    const n = parseInt(size[1]!, 16);
    if (!n) return Buffer.concat(parts);
    const from = nl + 2;
    if (from + n > body.length) return undefined;
    parts.push(body.subarray(from, from + n));
    at = from + n + 2;
  }
}

/**
 * One side of a session. Fiddler keeps the bytes as they came over the wire: chunked and compressed bodies are opened
 * here, so the text can be read. A body that is not text is left out, but for images, which are shown.
 */
function readSide(data: Buffer): { line: string; headers: Record<string, string>; text?: string; base64?: string; bytes: number } {
  const crlf = data.indexOf('\r\n\r\n');
  const at = crlf >= 0 ? crlf : data.indexOf('\n\n');
  const { line, headers } = parseRawHttp(data.toString('utf8', 0, at >= 0 ? at : data.length));
  const sent = at >= 0 ? data.subarray(at + (crlf >= 0 ? 4 : 2)) : Buffer.alloc(0);
  const whole = /chunked/i.test(headers['transfer-encoding'] ?? '') ? (unchunked(sent) ?? sent) : sent;
  // (a body another tool wrote as text, although the header still names the compression, is taken as it is)
  const body = decodeBody(whole, headers['content-encoding']) ?? whole;
  const type = headers['content-type'] ?? '';
  if (/^image\//i.test(type) && !/svg/i.test(type)) return { line, headers, bytes: whole.length, ...(body.length && body.length <= 675_000 ? { base64: body.toString('base64') } : {}) };
  return { line, headers, bytes: whole.length, ...(body.length && !body.includes(0) ? { text: body.toString('utf8') } : {}) };
}

/** The exchanges of a SAZ file, in Fiddler's order. */
export function exchangesFromSaz(zip: Buffer): DebuggerExchange[] {
  const entries = readZip(zip, undefined, 'SAZ file');
  const byId = new Map<string, { c?: ZipEntry; s?: ZipEntry; m?: ZipEntry }>();
  for (const e of entries) {
    const m = /^raw\/(\d+)_([csm])\.(txt|xml)$/i.exec(e.name);
    if (!m) continue;
    const slot = byId.get(m[1]!) ?? {};
    slot[m[2]!.toLowerCase() as 'c' | 's' | 'm'] = e;
    byId.set(m[1]!, slot);
  }
  const out: DebuggerExchange[] = [];
  for (const [id, slot] of [...byId.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
    if (!slot.c) continue;
    const req = readSide(slot.c.data);
    const [method = 'GET', target = '/'] = req.line.split(' ');
    let url = target;
    let host = req.headers.host ?? '';
    if (method === 'CONNECT') url = `https://${target}`;
    else if (!/^https?:\/\//i.test(target)) url = `http://${host}${target}`;
    try {
      host = new URL(url).host;
    } catch {
      /* keep */
    }
    const meta = slot.m ? slot.m.data.toString('utf8') : '';
    const timer = (name: string) => /ClientBeginRequest|ServerBeginResponse|ClientDoneResponse|ClientConnected/.test(name) && new RegExp(`${name}="([^"]+)"`).exec(meta)?.[1];
    const began = timer('ClientBeginRequest') || timer('ClientConnected');
    const started = began ? Date.parse(began) : NaN;
    const firstByte = timer('ServerBeginResponse') ? Date.parse(timer('ServerBeginResponse') as string) : NaN;
    const done = timer('ClientDoneResponse') ? Date.parse(timer('ClientDoneResponse') as string) : NaN;
    const clientPort = Number(/ClientPort="(\d+)"/.exec(meta)?.[1]) || 0;
    const process = /SessionFlag N="x-ProcessInfo" V="([^":]+)/.exec(meta)?.[1];
    const e: DebuggerExchange = {
      id: shortId('saz-'),
      startedAt: Number.isNaN(started) ? new Date(0).toISOString() : new Date(started).toISOString(),
      kind: method === 'CONNECT' ? 'tunnel' : 'http',
      method,
      url,
      host,
      clientPort,
      application: process,
      requestHeaders: req.headers,
      requestBody: req.text,
      requestBodyBytes: req.bytes,
      responseBodyBytes: 0,
      rules: [`Fiddler session ${id}`],
    };
    if (slot.s) {
      const res = readSide(slot.s.data);
      const m = /^HTTP\/[\d.]+\s+(\d{3})\s*(.*)$/.exec(res.line);
      e.status = m ? Number(m[1]) : undefined;
      e.statusText = m?.[2] ?? '';
      e.responseHeaders = res.headers;
      e.contentType = res.headers['content-type'];
      e.responseBody = res.text;
      if (res.base64) e.responseBodyBase64 = res.base64;
      e.responseBodyBytes = res.bytes;
    }
    if (!Number.isNaN(started) && !Number.isNaN(firstByte)) e.waitMs = Math.max(0, firstByte - started);
    if (!Number.isNaN(started) && !Number.isNaN(done)) e.durationMs = Math.max(0, done - started);
    out.push(e);
  }
  return out;
}
