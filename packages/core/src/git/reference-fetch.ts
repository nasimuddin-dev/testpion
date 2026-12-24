/**
 * Get the data a `.ref` file stands for (git/large-files.ts): `testpion git large --fetch`, the Git view's **Download**.
 * A source that is a web address is downloaded beside the file, checked against the size and the checksum the repository
 * holds, and only then takes the file's place. Other sources (a bucket, a share) are said, not read. No sign-in is sent:
 * the address must open by itself (a signed link does).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { once } from 'node:events';
import { ApsError } from '../errors.js';
import { assertUrlAllowed, isPlainHttpAllowed } from '../net/policy.js';
import { netFetch } from '../net/proxy.js';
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

async function open(first: URL, signal?: AbortSignal): Promise<Response> {
  let url = first;
  // every hop is asked about: a public address can redirect to this network
  for (let hop = 0; ; hop++) {
    if (!/^https?:$/.test(url.protocol)) throw new ApsError('ValidationError', `${url.protocol} is not a web address`);
    if (url.protocol === 'http:' && !isPlainHttpAllowed(url)) throw new ApsError('ConfigurationError', `${url.hostname} is not allowed over plain http: use an https:// address`);
    await assertUrlAllowed(url);
    const res = await netFetch(url, { redirect: 'manual', signal });
    if (res.status < 300 || res.status >= 400) {
      if (res.ok && res.body) return res;
      await res.body?.cancel().catch(() => undefined);
      throw new ApsError('NetworkError', `${url.host} answered HTTP ${res.status}`);
    }
    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => undefined);
    if (!location || hop >= MAX_REDIRECTS) throw new ApsError('NetworkError', `${url.host} redirects ${location ? 'too many times' : 'nowhere'}`);
    url = new URL(location, url);
  }
}

async function download(ws: string, c: ReferenceCheck, signal?: AbortSignal): Promise<number> {
  const want = c.expected!;
  const url = addressOf(want.source!, c.file.split('/').pop()!)!;
  const target = workspaceFile(ws, c.file);
  const part = `${target}.${randomBytes(4).toString('hex')}.part`;
  mkdirSync(dirname(target), { recursive: true });
  const res = await open(url, signal);
  const out = createWriteStream(part, { flags: 'wx' });
  let broken: Error | undefined;
  out.on('error', (e) => (broken = e));
  try {
    const sum = createHash('sha256');
    let bytes = 0;
    const reader = res.body!.getReader();
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      bytes += r.value.byteLength;
      // the repository says how big it is: nothing longer is written to the disk
      if (bytes > want.bytes) {
        await reader.cancel().catch(() => undefined);
        throw new ApsError('ValidationError', `what came is larger than the reference says (${want.bytes} bytes)`);
      }
      sum.update(r.value);
      if (broken) throw broken;
      if (!out.write(r.value)) await Promise.race([once(out, 'drain'), once(out, 'close')]);
    }
    out.end();
    await once(out, 'close');
    if (broken) throw broken;
    if (bytes !== want.bytes) throw new ApsError('ValidationError', `what came has ${bytes} bytes; the reference says ${want.bytes}`);
    if (sum.digest('hex') !== want.sha256) throw new ApsError('ValidationError', 'what came has another checksum than the reference: it is not the same data');
    renameSync(part, target);
    return bytes;
  } catch (e) {
    out.destroy();
    if (!out.closed) await once(out, 'close').catch(() => undefined);
    rmSync(part, { force: true });
    throw e;
  }
}

/**
 * Download what is missing. `file`: only this data file (or its .ref). `replace`: also where other data is there now (it
 * is lost: git does not have it). One that fails does not stop the others.
 */
export async function fetchReferences(ws: string, o: { file?: string; replace?: boolean; dryRun?: boolean; signal?: AbortSignal } = {}): Promise<ReferenceFetch[]> {
  const wanted = o.file?.replace(/\\/g, '/').replace(/\.ref$/, '');
  const refs = (await checkReferences(ws)).filter((c) => !wanted || c.file === wanted);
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
        const bytes = await download(ws, c, o.signal);
        out.push({ ...at, state: 'downloaded', bytes, message: `${c.file} was downloaded and matches its reference` });
      } catch (e) {
        if (o.signal?.aborted) throw new ApsError('CancelledError', 'Cancelled');
        out.push({ ...at, state: 'failed', message: `${c.file} could not be downloaded: ${(e as Error).message}` });
      }
  }
  return out;
}
