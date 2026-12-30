import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { aiCallOf, aiProviderOf, isAiHost, scrubSecrets, type AiCacheView } from '@testpion/shared';
import { atomicWriteAsync } from '../storage/fsutil.js';
import type { DebuggerExchange } from './proxy-types.js';
import { decodeBody } from './shaping.js';

/**
 * AI answers from a cache: a rule of the kind `cache` lets a question to a model (OpenAI and compatible, Anthropic, Gemini, Ollama) go to the
 * real model once; the same question afterwards is answered with what the model said then, streamed answers included. An
 * agent can be run again and again without paying, and a test gets the same answer every time.
 *
 * Two questions are the same when the address and everything the model reads are: the model, the messages, the tools, the
 * settings. What does not change an answer (an end-user id, the ids a provider makes up for tool calls, the order of JSON
 * fields, the API key) is not looked at. Answers live in memory, or in `debugger/ai-cache/<name>.json` of the workspace.
 */
export interface CacheSpec {
  /** Keep the answers in `debugger/ai-cache/<save>.json` of the workspace; absent: in memory, until the Debugger is closed. */
  save?: string;
  /** Never ask the model: a question without a stored answer gets an error (for CI). */
  only?: boolean;
}

export interface CachedAnswer {
  key: string;
  model?: string;
  /** The start of the last message, API keys masked: for people who read the list. */
  question: string;
  at: string;
  status: number;
  contentType: string;
  body: string;
  /** What the answer took the first time: what each use of it saves (an estimate). */
  tokens?: number;
  usd?: number;
}

export interface AiQuestion {
  key: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** What the proxy does with a question: answer it, refuse it (no stored answer, `only`), or ask the model and hand over what it says. */
export interface CacheOutcome {
  answer?: CachedAnswer;
  missing?: string;
  remember?(r: { status?: number; headers?: Record<string, string>; body: Buffer }): void;
}

export const AI_CACHE_DIR = 'debugger/ai-cache';
/** The status of a question that has no stored answer and may not be asked: clients retry a 429 or a 5xx, not this one. */
export const CACHE_MISS_STATUS = 424;
/** The largest answer (and question) that is kept, and what one cache holds: the oldest answers go first. */
export const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_CHARS = 32 * 1024 * 1024;
const MAX_ANSWERS = 2000;
/** How many forgets can be taken back: more than the messages with an Undo that are on the screen at once. */
const MAX_UNDO = 12;
const NAME = /^[\w][\w .-]{0,63}$/;

/** Why a cache rule cannot work, in words; undefined: it can. */
export function checkCacheSpec(c: CacheSpec | undefined): string | undefined {
  if (c?.save !== undefined && (typeof c.save !== 'string' || !NAME.test(c.save) || /[. ]$/.test(c.save))) return 'The name of the cache file is letters, digits, spaces, dots, dashes and underscores (64 at most), and does not end with a dot or a space';
  return undefined;
}

/* ---------------------------------------------------------------- when two questions are the same */

/** Fields of a request that the model does not read. */
const NOT_READ = new Set(['user', 'metadata', 'safety_identifier', 'prompt_cache_key', 'prompt_cache_retention', 'service_tier']);
/** Headers that change what a provider answers. */
const READ_HEADERS = ['anthropic-version', 'anthropic-beta', 'openai-beta'];
/** Ids a provider makes up: a repeated conversation may carry others, so only their order counts. */
const CALL_ID = new Set(['tool_call_id', 'tool_use_id', 'call_id']);
const WITH_MADE_UP_ID = new Set(['tool_use', 'server_tool_use', 'function', 'function_call', 'custom_tool_call', 'reasoning', 'message']);

function canonical(v: unknown, ids: Map<string, string>): unknown {
  if (Array.isArray(v)) return v.map((x) => canonical(x, ids));
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  return Object.keys(o)
    .sort()
    .map((k) => {
      const x = o[k];
      if (typeof x === 'string' && (CALL_ID.has(k) || (k === 'id' && WITH_MADE_UP_ID.has(String(o.type))))) {
        if (!ids.has(x)) ids.set(x, `#${ids.size}`);
        return [k, ids.get(x)];
      }
      return [k, canonical(x, ids)];
    });
}

/** The address alone does not say it: `/forms/7/responses` of a survey is no question, and answering it from a cache would lose what was sent. */
function readsAsQuestion(u: URL, body: Record<string, unknown>): boolean {
  // (Gemini and Azure name the model in the address)
  const model = (typeof body.model === 'string' && !!body.model) || /\/models\/|\/deployments\//i.test(u.pathname);
  return model && ['messages', 'input', 'prompt', 'contents', 'content', 'requests'].some((k) => body[k] !== undefined);
}

/** The question a request asks a model; undefined when it is no AI call, or one that cannot be told from another. */
export function aiQuestionOf(r: { method: string; url: string; headers: Record<string, string>; body: string | undefined }): AiQuestion | undefined {
  if (r.method.toUpperCase() !== 'POST' || !r.body || r.body.length > MAX_ANSWER_BYTES) return undefined;
  if (!aiProviderOf({ url: r.url, requestHeaders: r.headers, requestBody: r.body })) return undefined;
  try {
    const u = new URL(r.url);
    // Gemini takes the API key in the address
    for (const k of ['key', 'api_key', 'access_token']) u.searchParams.delete(k);
    u.searchParams.sort();
    const body = JSON.parse(r.body) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !readsAsQuestion(u, body as Record<string, unknown>)) return undefined;
    const read = Object.fromEntries(Object.entries(body).filter(([k]) => !NOT_READ.has(k)));
    const parts = [
      u.origin + u.pathname + u.search,
      ...READ_HEADERS.map((h) => r.headers[h] ?? ''),
      JSON.stringify(canonical(read, new Map())),
      // numbers longer than JavaScript keeps exactly: two of them could look the same once parsed
      ...(r.body.match(/[:[,]\s*-?\d[\d.eE+-]{15,}/g) ?? []),
    ];
    return { ...r, body: r.body, key: createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40) };
  } catch {
    return undefined;
  }
}

/** The answer as it is kept; undefined when it must not be: an error, cut off, not text, too large. */
function answerOf(q: AiQuestion, r: { status?: number; headers?: Record<string, string>; body: Buffer }): CachedAnswer | undefined {
  if (!r.status || r.status < 200 || r.status > 299 || !r.body.length || r.body.length > MAX_ANSWER_BYTES) return undefined;
  const bytes = decodeBody(r.body, r.headers?.['content-encoding']);
  if (!bytes || bytes.length > MAX_ANSWER_BYTES) return undefined;
  const body = bytes.toString('utf8');
  if (!Buffer.from(body, 'utf8').equals(bytes)) return undefined;
  const call = aiCallOf({ method: q.method, url: q.url, requestHeaders: q.headers, requestBody: q.body, responseBody: body, status: r.status });
  if (!call || call.error) return undefined; // a stream can fail half-way with a status of 200
  const asked = [...call.messages].reverse().find((m) => m.text)?.text ?? call.system ?? '';
  return {
    key: q.key,
    ...(call.model ? { model: call.model } : {}),
    question: scrubSecrets(asked.replace(/\s+/g, ' ').trim()).slice(0, 200),
    at: new Date().toISOString(),
    status: r.status,
    contentType: r.headers?.['content-type'] ?? 'application/json',
    body,
    ...(call.usage?.totalTokens ? { tokens: call.usage.totalTokens } : {}),
    ...(call.cost?.usd ? { usd: call.cost.usd } : {}),
  };
}

/* ---------------------------------------------------------------- the answers */

interface Shelf {
  name: string;
  file?: string;
  /** The file's size and time when it was last read or written here. */
  sig: string;
  answers: Map<string, CachedAnswer>;
  chars: number;
  hits: Map<string, number>;
  /** What was forgotten lately (the last few times, each with the key it was asked with), for Undo. */
  forgotten: Array<{ key?: string; answers: CachedAnswer[] }>;
  dirty: boolean;
  /** The file is there and cannot be read (a bad merge): it is left as it is, new answers stay in memory. */
  broken?: boolean;
  reading?: Promise<void>;
  writing?: Promise<void>;
}

export interface AiCacheOptions {
  /** The workspace folder: caches with a name are files in it. */
  root?(): string | undefined;
  /** Masks the workspace's secret values in what is written to a file. */
  redact?(text: string): string;
  /** A file was written, and nobody else had changed it since it was read. */
  onSaved?(name: string): void;
  onError?(message: string): void;
}

const isJsonObject = (text: string | undefined): boolean => {
  try {
    const v = JSON.parse(text ?? '') as unknown;
    return !!v && typeof v === 'object' && !Array.isArray(v);
  } catch {
    return false;
  }
};
const isAnswer = (v: unknown): v is CachedAnswer => {
  const a = v as CachedAnswer | null;
  return !!a && typeof a === 'object' && [a.key, a.question, a.at, a.contentType, a.body].every((x) => typeof x === 'string') && Number.isInteger(a.status) && a.status >= 200 && a.status <= 299 && !/[\r\n]/.test(a.contentType);
};
const sizeOf = (a: CachedAnswer) => a.body.length + a.question.length + 200;
const sigOf = (file: string) => stat(file).then((s) => `${s.size}:${s.mtimeMs}`, () => '');

export class AiCache {
  private readonly shelves = new Map<string, Shelf>(); // bounded: one per cache name the person's rules use

  constructor(private readonly opts: AiCacheOptions = {}) {}

  /** What to do with a request that a cache rule matches; undefined: it is no question to a model. */
  async ask(spec: CacheSpec, r: { method: string; url: string; headers: Record<string, string>; body: Buffer | undefined; tooLarge?: boolean }): Promise<CacheOutcome | undefined> {
    const body = r.body && decodeBody(r.body, r.headers['content-encoding'])?.toString('utf8');
    const q = aiQuestionOf({ ...r, body });
    if (!q) {
      // it cannot be looked up, and it would cost: a rule that never asks the model does not let it through either
      const unread = r.tooLarge || (!!r.body?.length && !isJsonObject(body)) || (body?.length ?? 0) > MAX_ANSWER_BYTES;
      const costs = isAiHost(r.url) || (unread && !!aiProviderOf({ url: r.url, requestHeaders: r.headers, requestBody: body }));
      if (spec.only && r.method.toUpperCase() === 'POST' && costs) return { missing: 'TestPion: this request to a model cannot be answered from a cache (it is too large, or no question in JSON), and the rule does not let it go to the model.' };
      return undefined;
    }
    const shelf = await this.shelf(spec);
    const answer = shelf.answers.get(q.key);
    if (answer) {
      shelf.hits.set(q.key, (shelf.hits.get(q.key) ?? 0) + 1);
      return { answer };
    }
    if (spec.only) return { missing: `TestPion: no stored answer for this question${spec.save ? ` in ${AI_CACHE_DIR}/${spec.save}.json` : ''}, and the rule does not let it go to the model. Run it once with "Only stored answers" off.` };
    return { remember: (x) => void this.keep(shelf, answerOf(q, x)) };
  }

  /** Keep the answer of an exchange that was captured before the rule was there: what the model said, not what a rule answered or changed. An answer that is stored stays. */
  async add(spec: CacheSpec, e: DebuggerExchange): Promise<boolean> {
    if (e.requestBodyTruncated || e.responseBodyTruncated || e.error || e.open || e.edited || e.repliedByRule || e.fromCache || e.changedByRule || !e.responseBody || e.responseHeaders?.['content-encoding']) return false;
    const q = aiQuestionOf({ method: e.method, url: e.redirectedTo ?? e.url, headers: e.requestHeaders, body: e.requestBody });
    if (!q) return false;
    const shelf = await this.shelf(spec);
    return !shelf.answers.has(q.key) && this.keep(shelf, answerOf(q, { status: e.status, headers: e.responseHeaders, body: Buffer.from(e.responseBody, 'utf8') }));
  }

  async list(spec: CacheSpec = {}): Promise<AiCacheView> {
    const s = await this.shelf(spec);
    let savedTokens = 0;
    let savedUsd = 0;
    let hits = 0;
    const answers = [...s.answers.values()].map(({ body: _b, ...a }) => {
      const n = s.hits.get(a.key) ?? 0;
      hits += n;
      savedTokens += n * (a.tokens ?? 0);
      savedUsd += n * (a.usd ?? 0);
      return { ...a, hits: n };
    });
    return { name: s.name, ...(s.file ? { file: `${AI_CACHE_DIR}/${s.name}.json` } : {}), answers, hits, savedTokens, savedUsd };
  }

  /** Forget one answer (its key), or all of a cache: the next time the question goes to the model. Returns how many went. */
  async forget(spec: CacheSpec = {}, key?: string): Promise<number> {
    const s = await this.shelf(spec);
    const gone = [...s.answers.values()].filter((a) => !key || a.key === key);
    for (const a of gone) this.drop(s, a.key);
    if (gone.length) {
      s.forgotten.push({ key, answers: gone });
      if (s.forgotten.length > MAX_UNDO) s.forgotten.shift();
      this.save(s);
    }
    await s.writing;
    return gone.length;
  }

  /** Bring back what the last `forget` with this key (none: all) took; an answer that came meanwhile stays. Returns how many came back. */
  async restore(spec: CacheSpec = {}, key?: string): Promise<number> {
    const s = await this.shelf(spec);
    const at = s.forgotten.findLastIndex((f) => f.key === key);
    const back = at < 0 ? [] : s.forgotten.splice(at, 1)[0]!.answers.filter((a) => !s.answers.has(a.key));
    for (const a of back) this.put(s, a);
    if (back.length) this.save(s);
    await s.writing;
    return back.length;
  }

  /** A file is being written: what it holds is not settled yet. */
  get writing(): boolean {
    return [...this.shelves.values()].some((s) => s.writing);
  }

  /** Waits until everything is written. */
  async flush(): Promise<void> {
    await Promise.all([...this.shelves.values()].map((s) => s.writing));
  }

  private keep(s: Shelf, a: CachedAnswer | undefined): boolean {
    if (!a) return false;
    this.drop(s, a.key);
    this.put(s, a);
    this.save(s);
    return true;
  }

  private put(s: Shelf, a: CachedAnswer): void {
    s.answers.set(a.key, a);
    s.chars += sizeOf(a);
    while (s.answers.size > 1 && (s.answers.size > MAX_ANSWERS || s.chars > MAX_CACHE_CHARS)) this.drop(s, s.answers.keys().next().value!);
  }

  private drop(s: Shelf, key: string): void {
    const a = s.answers.get(key);
    if (!a) return;
    s.answers.delete(key);
    s.chars -= sizeOf(a);
  }

  /** The answers of a rule; those of a file are read again when somebody else changed it (a pull, an editor, deleting it). */
  private async shelf(spec: CacheSpec): Promise<Shelf> {
    const bad = checkCacheSpec(spec);
    if (bad) throw new Error(bad);
    const root = spec.save ? this.opts.root?.() : undefined;
    const file = root ? join(root, AI_CACHE_DIR, `${spec.save}.json`) : undefined;
    const id = file ?? `memory:${spec.save ?? ''}`;
    let s = this.shelves.get(id);
    if (!s) this.shelves.set(id, (s = { name: spec.save ?? '', file, sig: 'unread', answers: new Map(), chars: 0, hits: new Map(), forgotten: [], dirty: false }));
    const at = s;
    if (file && !at.writing) await (at.reading ??= this.read(at).finally(() => (at.reading = undefined)));
    return at;
  }

  private async read(s: Shelf): Promise<void> {
    const sig = await sigOf(s.file!);
    if (sig === s.sig || s.writing) return;
    const found = await this.parse(s);
    if (s.writing) return; // an answer came meanwhile: the write joins the two
    s.sig = sig;
    s.answers.clear();
    s.chars = 0;
    for (const a of found) this.put(s, a);
  }

  private async parse(s: Shelf): Promise<CachedAnswer[]> {
    s.broken = false;
    try {
      const size = (await stat(s.file!)).size;
      if (size > MAX_CACHE_CHARS * 4) throw new Error('it is too large');
      const v = JSON.parse(await readFile(s.file!, 'utf8')) as { answers?: unknown };
      return (Array.isArray(v?.answers) ? v.answers : []).filter(isAnswer);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        s.broken = true;
        this.opts.onError?.(`${AI_CACHE_DIR}/${s.name}.json could not be read, so it is left as it is and new answers are not saved: ${(e as Error).message}`);
      }
      return [];
    }
  }

  private save(s: Shelf): void {
    if (!s.file) return;
    s.dirty = true;
    s.writing ??= this.write(s);
  }

  private async write(s: Shelf): Promise<void> {
    const text = (t: string) => scrubSecrets(this.opts.redact?.(t) ?? t);
    while (s.dirty) {
      s.dirty = false;
      try {
        const root = this.opts.root?.();
        const dir = join(s.file!, '..');
        await mkdir(dir, { recursive: true });
        // a link in a cloned workspace must not lead the file somewhere else
        if (root && !(await realpath(dir)).startsWith((await realpath(root)) + sep)) throw new Error('the folder is a link that leads out of the workspace');
        // somebody else changed the file since it was read: their answers stay
        const foreign = (await sigOf(s.file!)) !== s.sig;
        if (foreign && s.sig !== 'unread') for (const a of await this.parse(s)) if (!s.answers.has(a.key)) this.put(s, a);
        if (s.broken) continue;
        const answers = [...s.answers.values()].map((a) => ({ ...a, question: text(a.question), body: text(a.body) }));
        await atomicWriteAsync(s.file!, JSON.stringify({ version: 1, answers }, null, 2) + '\n');
        s.sig = await sigOf(s.file!);
        if (!foreign) this.opts.onSaved?.(s.name);
      } catch (e) {
        this.opts.onError?.(`${AI_CACHE_DIR}/${s.name}.json could not be written: ${(e as Error).message}`);
      }
    }
    s.writing = undefined;
  }
}
