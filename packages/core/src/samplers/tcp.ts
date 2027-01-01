/**
 * The TCP step: open a connection, send bytes or text, read the answer until a mark, a length or the end. For the
 * protocols nothing else here speaks (a line protocol, a legacy socket, a health port).
 *
 *   - name: Ping the cache
 *     type: tcp
 *     address: "{{cacheHost}}:6379"        # or url: tcp://host:port, tls://host:port
 *     send: "PING\r\n"                      # text; or sendHex: "50494e470d0a", sendBase64: "…"
 *     read: { until: "\r\n" }               # or { bytes: 4 }, { untilHex: "0d0a" }; without it: until the server closes
 *     assertions: [{ type: contains, expected: PONG }]
 *
 * The body the checks see: `{ text, hex, bytes }`. The step's time is from connecting to the last byte read;
 * `connectMs` and `firstByteMs` are in its metadata.
 */
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { readStepTls, stepTls, type StepTlsKeys } from './step-tls.js';
import { ApsError } from '../errors.js';
import { assertUrlAllowed } from '../net/policy.js';
import { currentSourceAddress } from '../net/source-address.js';
import type { TestBase } from '../model/types.js';
import type { Sampler } from '../runner/samplers.js';

export interface TcpTest extends TestBase {
  type: 'tcp';
  /** host:port, tcp://host:port or tls://host:port. */
  address: string;
  tls?: boolean;
  /** TLS: do not check the certificate (development only). */
  insecure?: boolean;
  clientCert?: StepTlsKeys['clientCert'];
  send?: string;
  sendHex?: string;
  sendBase64?: string;
  /** When reading ends: at this text or these bytes (kept in the answer), after this many bytes, else when the server closes. */
  read?: { until?: string; untilHex?: string; bytes?: number };
  /** The most bytes kept (default 1 MiB): a longer answer ends the read. */
  maxBytes?: number;
}

const MAX_BYTES = 1024 * 1024;
const HEX = /^(?:[0-9a-fA-F]{2}\s*)*$/;

/** `host:port` (IPv6 in brackets) with an optional tcp:// or tls://. */
export function parseTcpAddress(text: string): { host: string; port: number; tls: boolean } | undefined {
  const m = /^(?:(tcp|tls|ssl):\/\/)?(\[[^\]]+\]|[^:/\s]+):(\d{1,5})\/?$/i.exec(text.trim());
  if (!m) return undefined;
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return undefined;
  return { host: m[2]!.replace(/^\[|\]$/g, ''), port, tls: !!m[1] && m[1].toLowerCase() !== 'tcp' };
}

/** The server name a TLS connection names (SNI): the host when it is a name, nothing when it is an IPv4 or IPv6 address. */
export const tlsServerName = (host: string): string | undefined => (isIP(host) !== 0 ? undefined : host);

/** The escapes a YAML plain or single-quoted text keeps as written: \r \n \t \0 \xNN \\ . */
const unescape = (s: string) => s.replace(/\\(r|n|t|0|\\|x[0-9a-fA-F]{2})/g, (_m, c: string) => (c === 'r' ? '\r' : c === 'n' ? '\n' : c === 't' ? '\t' : c === '0' ? '\0' : c === '\\' ? '\\' : String.fromCharCode(parseInt(c.slice(1), 16))));

export const tcpSampler: Sampler<TcpTest> = {
  type: 'tcp',
  summary: 'tcp (send bytes or text, read the answer)',
  read(raw, where) {
    const address = raw.address ?? raw.url ?? raw.target;
    if (typeof address !== 'string' || !address.trim()) throw new ApsError('ConfigurationError', `A tcp step needs address: host:port (or tls://host:port) ${where}`);
    if (!/\{\{/.test(address) && !parseTcpAddress(address)) throw new ApsError('ConfigurationError', `address: is host:port, tcp://host:port or tls://host:port, not "${address}" ${where}`);
    const given = ['send', 'sendHex', 'sendBase64'].filter((k) => raw[k] !== undefined && raw[k] !== null);
    if (given.length > 1) throw new ApsError('ConfigurationError', `A tcp step sends one thing: send, sendHex or sendBase64, not ${given.join(' and ')} ${where}`);
    if (raw.sendHex !== undefined && !/\{\{/.test(String(raw.sendHex)) && !HEX.test(String(raw.sendHex))) throw new ApsError('ConfigurationError', `sendHex: is pairs of hex digits (0d0a) ${where}`);
    let read: TcpTest['read'];
    if (raw.read !== undefined && raw.read !== null) {
      if (typeof raw.read !== 'object' || Array.isArray(raw.read)) throw new ApsError('ConfigurationError', `read: says when reading ends: { until: "\\n" }, { untilHex: "0d0a" } or { bytes: 4 } ${where}`);
      const r = raw.read as Record<string, unknown>;
      const unknown = Object.keys(r).filter((k) => !['until', 'untilHex', 'bytes'].includes(k));
      if (unknown.length) throw new ApsError('ConfigurationError', `read: has until, untilHex and bytes, not ${unknown.join(', ')} ${where}`);
      if (r.until !== undefined && r.untilHex !== undefined) throw new ApsError('ConfigurationError', `read: has until or untilHex, not both ${where}`);
      if (r.untilHex !== undefined && (!HEX.test(String(r.untilHex)) || !String(r.untilHex).trim())) throw new ApsError('ConfigurationError', `read.untilHex is pairs of hex digits (0d0a) ${where}`);
      if (r.until !== undefined && !String(r.until)) throw new ApsError('ConfigurationError', `read.until is the text the answer ends with ${where}`);
      const bytes = r.bytes === undefined ? undefined : Number(r.bytes);
      if (bytes !== undefined && (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_BYTES)) throw new ApsError('ConfigurationError', `read.bytes is how many bytes to read (1 to ${MAX_BYTES}) ${where}`);
      read = { ...(r.until !== undefined ? { until: String(r.until) } : {}), ...(r.untilHex !== undefined ? { untilHex: String(r.untilHex) } : {}), ...(bytes ? { bytes } : {}) };
    }
    const maxBytes = raw.maxBytes === undefined || raw.maxBytes === null ? undefined : Number(raw.maxBytes);
    if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BYTES)) throw new ApsError('ConfigurationError', `maxBytes: is the most bytes kept of the answer (1 to ${MAX_BYTES}) ${where}`);
    return {
      address: address.trim(),
      ...(raw.tls === true || raw.tls === 'true' ? { tls: true } : {}),
      ...readStepTls(raw, where),
      ...(raw.send !== undefined && raw.send !== null ? { send: String(raw.send) } : {}),
      ...(raw.sendHex !== undefined ? { sendHex: String(raw.sendHex) } : {}),
      ...(raw.sendBase64 !== undefined ? { sendBase64: String(raw.sendBase64) } : {}),
      ...(read ? { read } : {}),
      ...(maxBytes ? { maxBytes } : {}),
    };
  },
  async run(test, scope, svc, span, signal) {
    const where = parseTcpAddress(scope.resolve(test.address));
    if (!where) throw new ApsError('ConfigurationError', `The address of "${test.name}" is not host:port: ${scope.resolve(test.address)}`);
    const secure = where.tls || !!test.tls;
    await assertUrlAllowed(new URL(`http://${where.host.includes(':') ? `[${where.host}]` : where.host}:${where.port}`));
    const tlsWith = stepTls(test, (t) => scope.resolve(t), svc);
    const out = test.sendHex !== undefined ? Buffer.from(scope.resolve(test.sendHex).replace(/\s+/g, ''), 'hex') : test.sendBase64 !== undefined ? Buffer.from(scope.resolve(test.sendBase64), 'base64') : test.send !== undefined ? Buffer.from(unescape(scope.resolve(test.send)), 'utf8') : Buffer.alloc(0);
    const mark = test.read?.untilHex ? Buffer.from(test.read.untilHex.replace(/\s+/g, ''), 'hex') : test.read?.until !== undefined ? Buffer.from(unescape(scope.resolve(test.read.until)), 'utf8') : undefined;
    const want = test.read?.bytes;
    const limit = Math.min(test.maxBytes ?? MAX_BYTES, MAX_BYTES);
    const timeoutMs = test.timeoutMs ?? svc.defaultTimeoutMs;
    const name = `${secure ? 'tls' : 'tcp'}://${where.host}:${where.port}`;
    const s = span.child(name, 'internal', { attributes: { bytesSent: out.length } });
    const t0 = performance.now();
    let connectMs: number | undefined;
    let firstByteMs: number | undefined;
    try {
      const got = await new Promise<{ data: Buffer; ended: 'mark' | 'bytes' | 'closed' | 'limit' }>((ok, fail) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const from = currentSourceAddress(); // under load: this user's own address
        // (the server name goes with a host name, never with an address: `db`, `feed.de` and `cafe.cc` are names)
        const socket: Socket = secure ? tlsConnect({ host: where.host, port: where.port, ...(from ? { localAddress: from } : {}), servername: tlsServerName(where.host), ...tlsWith }) : netConnect({ host: where.host, port: where.port, ...(from ? { localAddress: from } : {}) });
        const finish = (ended: 'mark' | 'bytes' | 'closed' | 'limit', err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          socket.destroy();
          if (err) fail(err);
          else ok({ data: Buffer.concat(chunks), ended });
        };
        const timer = setTimeout(() => finish('closed', new ApsError('TimeoutError', `${name} did not ${connectMs === undefined ? 'connect' : mark || want ? `send ${mark ? 'the end mark' : `${want} bytes`}` : 'close the connection'} within ${timeoutMs} ms${size ? ` (${size} bytes came)` : ''}`)), timeoutMs);
        const onAbort = () => finish('closed', new ApsError('CancelledError', 'Cancelled'));
        signal.addEventListener('abort', onAbort, { once: true });
        socket.once(secure ? 'secureConnect' : 'connect', () => {
          connectMs = performance.now() - t0;
          if (out.length) socket.write(out);
        });
        socket.on('data', (d: Buffer) => {
          firstByteMs ??= performance.now() - t0;
          chunks.push(d);
          size += d.length;
          if (want && size >= want) {
            const all = Buffer.concat(chunks);
            chunks.length = 0;
            chunks.push(all.subarray(0, want));
            return finish('bytes');
          }
          if (mark) {
            // (the mark may lie across two chunks: look at the tail of everything read)
            const all = Buffer.concat(chunks);
            const at = all.indexOf(mark, Math.max(0, all.length - d.length - mark.length + 1));
            if (at >= 0) {
              chunks.length = 0;
              chunks.push(all.subarray(0, at + mark.length));
              return finish('mark');
            }
          }
          if (size >= limit) finish('limit');
        });
        socket.once('end', () => finish('closed'));
        socket.once('close', () => finish('closed'));
        socket.once('error', (e) => finish('closed', new ApsError('NetworkError', `${name}: ${e.message}`)));
      });
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      const text = got.data.toString('utf8');
      const body = { text, hex: got.data.subarray(0, 4096).toString('hex'), bytes: got.data.length };
      // the mark or the length that was asked for did not come before the server closed
      const short = (mark && got.ended !== 'mark') || (want && got.ended !== 'bytes');
      s.setAttributes({ bytesReceived: got.data.length, durationMs: ms });
      s.end({ status: short ? 'error' : 'ok', output: svc.redactor.redactString(text.slice(0, 16_000)) });
      return {
        ctx: { status: 200, body, text, latencyMs: ms },
        input: `${name} · ${out.length} bytes sent`,
        output: svc.redactor.redactString(text.slice(0, 20_000)),
        metadata: { address: name, bytesSent: out.length, bytesReceived: got.data.length, ended: got.ended, ...(connectMs !== undefined ? { connectMs: Math.round(connectMs * 100) / 100 } : {}), ...(firstByteMs !== undefined ? { firstByteMs: Math.round(firstByteMs * 100) / 100 } : {}) },
        ...(short ? { checks: [{ type: 'read', name: 'answer read', passed: false, source: 'deterministic' as const, message: `The server ${got.ended === 'limit' ? `sent more than ${limit} bytes` : 'closed the connection'} before ${mark ? 'the end mark' : `${want} bytes`} came (${got.data.length} bytes read)` }] } : {}),
      };
    } catch (e) {
      s.fail(e);
      throw e;
    }
  },
  production: (test) => ({ action: `TCP bytes sent by "${test.name}"`, changesData: test.send !== undefined || test.sendHex !== undefined || test.sendBase64 !== undefined }),
  targets(test, resolve) {
    const a = parseTcpAddress(resolve(test.address));
    return a ? [`http://${a.host.includes(':') ? `[${a.host}]` : a.host}:${a.port}`] : [];
  },
};
