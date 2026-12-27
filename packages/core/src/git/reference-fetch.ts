/**
 * Get the data a `.ref` file stands for (git/large-files.ts): `testpion git large --fetch`, the Git view's **Download**.
 * A source that is a web address is downloaded beside the file, checked against the size and the checksum the repository
 * holds, and only then takes the file's place. Other sources (a bucket, a share) are said, not read. No sign-in is sent:
 * the address must open by itself (a signed link does).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, rmSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';
import type { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { ApsError } from '../errors.js';
import { assertUrlAllowed, isPlainHttpAllowed } from '../net/policy.js';
import { netGetRaw } from '../net/proxy.js';
import { renameOwnedAsync } from '../storage/fsutil.js';
import { workspaceFile } from './item-address.js';
import { checkReferences, type ReferenceCheck } from './large-files.js';

const MAX_REDIRECTS = 5;

export interface ReferenceFetch {
  ref: string;
  file: string;
  /** `have`: the right data was there already. `kept`: other data is there (replaced with `replace` only); `would`: a dry run would download it. */
  state: 'downloaded' | 'would' | 'have' | 'kept' | 'failed';
  bytes?: number;
  message: string;
}

/** The address of a source's file: a folder's address (…/) has the file's name after it. */
function addressOf(source: string, name: string): URL | undefined {
  try {
    const u = new URL(source.trim());
    if (!/^https?:$/.test(u.protocol)) return undefined;
    return u.pathname.endsWith('/') && !u.search ? new URL(encodeURIComponent(name), u) : u;
  } catch {
    return undefined;
  }
}

async function open(first: URL, signal?: AbortSignal) {
  let url = first;
  // every hop is asked about: a public address can redirect to this network
  for (let hop = 0; ; hop++) {
    if (!/^https?:$/.test(url.protocol)) throw new ApsError('ValidationError', `${url.protocol} is not a web address`);
    if (url.protocol === 'http:' && !isPlainHttpAllowed(url)) throw new ApsError('ConfigurationError', `${url.hostname} is not allowed over plain http: use an https:// address`);
    await assertUrlAllowed(url);
    const res = await netGetRaw(url, { headers: { accept: '*/*', 'accept-encoding': 'identity', 'user-agent': 'TestPion' }, signal });
    if (res.statusCode >= 200 && res.statusCode < 300) return res;
    const location = [res.headers.location].flat()[0];
    res.body.on('error', () => undefined).destroy();
    if (res.statusCode < 300 || res.statusCode >= 400) throw new ApsError('NetworkError', `${url.host} answered HTTP ${res.statusCode}`);
    if (!location || hop >= MAX_REDIRECTS) throw new ApsError('NetworkError', `${url.host} redirects ${location ? 'too many times' : 'nowhere'}`);
    url = new URL(location, url);
  }
}

const UNPACK: Record<string, () => Transform> = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress };

/**
 * What unpacks an answer, if anything does. The reference is of the file: one that is compressed itself (x.csv.gz) is often labelled
 * `Content-Encoding: gzip` and is taken as it comes; a plain file that a store keeps compressed is unpacked.
 */
function unpacker(headers: Record<string, string | string[] | undefined>, name: string, bytes: number): Transform | undefined {
  const coding = String(headers['content-encoding'] ?? '').trim().toLowerCase();
  if (!Object.hasOwn(UNPACK, coding) || /\.(gz|tgz|br|zz)$/i.test(name) || Number(headers['content-length']) === bytes) return undefined;
  return UNPACK[coding]!();
}

async function download(ws: string, c: ReferenceCheck, signal?: AbortSignal, onProgress?: (bytes: number) => void): Promise<number> {
  const want = c.expected!;
  const name = want.name ?? c.file.split('/').pop()!;
  const url = addressOf(want.source!, name)!;
  const target = workspaceFile(ws, c.file);
  // (the name of every unfinished write: git ignores it, and one a crash leaves is swept later)
  const part = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  const res = await open(url, signal);
  let out: WriteStream | undefined;
  try {
    mkdirSync(dirname(target), { recursive: true });
    const sum = createHash('sha256');
    let bytes = 0;
    const check = async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        bytes += chunk.byteLength;
        // the repository says how big it is: nothing longer is written to the disk
        if (bytes > want.bytes) throw new ApsError('ValidationError', `what came is larger than the reference says (${want.bytes} bytes)`);
        sum.update(chunk);
        onProgress?.(bytes);
        yield chunk;
      }
    };
    const unpack = unpacker(res.headers, name, want.bytes);
    out = createWriteStream(part, { flags: 'wx' });
    await (unpack ? pipeline(res.body, unpack, check, out, { signal }) : pipeline(res.body, check, out, { signal }));
    if (bytes !== want.bytes) throw new ApsError('ValidationError', `what came has ${bytes} bytes; the reference says ${want.bytes}`);
    if (sum.digest('hex') !== want.sha256) throw new ApsError('ValidationError', 'what came has another checksum than the reference: it is not the same data');
    signal?.throwIfAborted();
    await renameOwnedAsync(part, target);
    return bytes;
  } catch (e) {
    res.body.on('error', () => undefined).destroy();
    // a refusal can come before the file is there: opening it goes on, and it would appear after it was removed
    if (out && !out.closed) await new Promise<void>((done) => out!.once('close', () => done()).destroy());
    rmSync(part, { force: true, maxRetries: 5, retryDelay: 50 });
    throw e;
  }
}

/**
 * Download what is missing. `file`: only this data file (or its .ref). `replace`: also where other data is there now (it
 * is lost: git does not have it). One that fails does not stop the others. `onProgress`: the bytes of a file that came so far.
 */
export async function fetchReferences(ws: string, o: { file?: string; replace?: boolean; dryRun?: boolean; signal?: AbortSignal; onProgress?: (file: string, bytes: number) => void } = {}): Promise<ReferenceFetch[]> {
  const wanted = o.file?.replace(/\\/g, '/').replace(/\.ref$/, '');
  // (only what was asked for is read through: the others can be gigabytes)
  const refs = await checkReferences(ws, { file: wanted });
  if (wanted && !refs.length) throw new ApsError('ValidationError', `${wanted}.ref is not a reference file of this workspace`);
  const out: ReferenceFetch[] = [];
  for (const c of refs) {
    const at = { ref: c.ref, file: c.file };
    if (c.state === 'ok') out.push({ ...at, state: 'have', message: c.message });
    else if (c.state === 'unreadable') out.push({ ...at, state: 'failed', message: c.message });
    else if (c.state === 'different' && !o.replace) out.push({ ...at, state: 'kept', message: `${c.message}: it was left as it is (--replace downloads over it)` });
    else if (!c.expected?.source) out.push({ ...at, state: 'failed', message: `${c.ref} does not say where the data is kept` });
    else if (!addressOf(c.expected.source, 'x')) out.push({ ...at, state: 'failed', message: `${c.file} is kept at ${c.expected.source}, which is not a web address: get it from there yourself` });
    else if (o.dryRun) out.push({ ...at, state: 'would', bytes: c.expected.bytes, message: `${c.file} would be downloaded from ${c.expected.source}` });
    else
      try {
        const bytes = await download(ws, c, o.signal, (n) => o.onProgress?.(c.file, n));
        out.push({ ...at, state: 'downloaded', bytes, message: `${c.file} was downloaded and matches its reference` });
      } catch (e) {
        if (o.signal?.aborted) throw new ApsError('CancelledError', 'Cancelled');
        out.push({ ...at, state: 'failed', message: `${c.file} could not be downloaded: ${(e as Error).message}` });
      }
  }
  return out;
}
