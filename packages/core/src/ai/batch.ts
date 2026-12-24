/**
 * Model calls through a provider's batch API (OpenAI, Anthropic): half the price, answered within 24 hours (most within one).
 * A run's calls are collected until no new one comes for a moment and go out as one batch; each call then gets its own answer, so
 * what makes the calls (an evaluation, its AI reviewers) does not know. The reviewers' calls follow as a second batch.
 *
 * What was sent is noted on this computer (hashes and the batch's id, no text): the same calls made again, after a run was
 * interrupted, take the answers of the batch that is already paid for. The notes are removed when a run ends (`finish`).
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ApsError } from '../errors.js';
import type { ProviderConfig } from '../model/types.js';
import { atomicWrite } from '../storage/fsutil.js';
import { sleep } from '../util/concurrency.js';
import { sha256Hex } from '../util/hash.js';
import type { ChatRequest, ChatResponse, LlmProvider } from './types.js';

/** What a provider with a batch API offers. */
export interface BatchApi {
  /** The body of a request as the batch holds it (it also names the request: two equal bodies are the same question). */
  body(req: ChatRequest): Record<string, unknown>;
  submit(items: Array<{ id: string; body: Record<string, unknown> }>, signal?: AbortSignal): Promise<string>;
  /** Whether it has ended, and how many requests are answered. */
  status(batch: string, signal?: AbortSignal): Promise<{ ended: boolean; done: number; failed?: string; files?: string[] }>;
  /** Each request's answer (the provider's response object) or its error, by the id it was sent with. */
  results(batch: string, files: string[] | undefined, signal?: AbortSignal): Promise<Map<string, { answer: unknown } | { error: string }>>;
  answer(raw: unknown, req: ChatRequest, timing: ChatResponse['timing'], keep: unknown): ChatResponse;
}

export interface BatchOptions {
  /** Where the notes of open batches are kept. */
  dir: string;
  /** What happens, in a sentence: sent, waiting, answered. */
  onStatus?: (text: string) => void;
  /** A batch goes out when no new call came for this long (default 2 s). */
  quietMs?: number;
  /** How long between two looks at a batch (default 15 s, growing to a minute). */
  pollMs?: number;
}

/** Most requests in one batch (the providers take 50,000 and more; a body stays far below their size limits). */
const MAX_REQUESTS = 5000;
/** A note older than this names a batch that has expired. */
const NOTE_MS = 24 * 3_600_000;

interface Waiting {
  req: ChatRequest;
  body: Record<string, unknown>;
  at: number;
  ok(r: ChatResponse): void;
  fail(e: unknown): void;
}

const hash = (s: string) => sha256Hex(s).slice(0, 32);

export class BatchProvider implements LlmProvider {
  /** `batched`: half the price (estimateCost). */
  readonly config: ProviderConfig & { batched: true };
  readonly embed: LlmProvider['embed'];
  private queue: Waiting[] = [];
  private timer?: NodeJS.Timeout;
  private notes = new Set<string>();

  /** `live`: the same provider for what does not go in a batch (embeddings). */
  constructor(
    live: LlmProvider,
    private api: BatchApi,
    private o: BatchOptions,
  ) {
    this.config = { ...live.config, batched: true };
    this.embed = live.embed && ((texts, model, signal) => live.embed!(texts, model, signal));
  }

  chat(req: ChatRequest): Promise<ChatResponse> {
    if (req.signal?.aborted) return Promise.reject(new ApsError('CancelledError', 'Request cancelled'));
    return new Promise((ok, fail) => {
      const w: Waiting = { req, body: this.api.body(req), at: Date.now(), ok, fail };
      // a cancelled call stops waiting; the batch goes on at the provider and can be picked up by the same run again
      req.signal?.addEventListener(
        'abort',
        () => {
          this.queue = this.queue.filter((x) => x !== w);
          fail(new ApsError('CancelledError', 'Request cancelled'));
        },
        { once: true },
      );
      this.queue.push(w);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.flush(), this.o.quietMs ?? 2000);
    });
  }

  private flush(): void {
    const all = this.queue;
    this.queue = [];
    // a batch is for one model
    const byModel = new Map<string, Waiting[]>();
    for (const w of all) byModel.set(w.req.model, [...(byModel.get(w.req.model) ?? []), w]);
    for (const [model, list] of byModel)
      for (let i = 0; i < list.length; i += MAX_REQUESTS) {
        const part = list.slice(i, i + MAX_REQUESTS);
        void this.run(model, part).catch((e) => part.forEach((w) => w.fail(e)));
      }
  }

  private async run(model: string, list: Waiting[]): Promise<void> {
    // named by what is asked: the same question has the same id in a run made again
    const count = new Map<string, number>();
    const items = list.map((w) => {
      const h = hash(JSON.stringify(w.body));
      const n = (count.get(h) ?? 0) + 1;
      count.set(h, n);
      return { id: `${h}-${n}`, body: w.body, w };
    });
    const note = join(
      this.o.dir,
      `${hash(
        `${this.config.id}\n${this.config.baseUrl}\n${items
          .map((i) => i.id)
          .sort()
          .join('\n')}`,
      )}.json`,
    );
    // one signal for the batch: it ends when nobody waits for an answer any more
    const stop = new AbortController();
    let open = list.length;
    for (const w of list) w.req.signal?.addEventListener('abort', () => --open <= 0 && stop.abort(), { once: true });
    const what = `${list.length} call${list.length === 1 ? '' : 's'} to ${this.config.name} ${model}`;

    let batch = this.noted(note);
    if (batch) this.o.onStatus?.(`${what}: picking up the batch ${batch} sent earlier`);
    else {
      batch = await this.api.submit(
        items.map(({ id, body }) => ({ id, body })),
        stop.signal,
      );
      mkdirSync(this.o.dir, { recursive: true });
      atomicWrite(note, JSON.stringify({ batch, at: Date.now() }));
      this.o.onStatus?.(`${what}: sent as the batch ${batch}. Most batches are answered within an hour, at the latest in 24. Interrupted? Run the same command again to pick up the answers.`);
    }
    this.notes.add(note);

    let wait = this.o.pollMs ?? 15_000;
    let lost = 0;
    let said = -1;
    for (;;) {
      let s: Awaited<ReturnType<BatchApi['status']>>;
      try {
        s = await this.api.status(batch, stop.signal);
        lost = 0;
      } catch (e) {
        // hours of waiting outlast a network that is away for a while; an answer such as 401 or 404 does not change
        if (stop.signal.aborted || !['NetworkError', 'TimeoutError', 'ServerError', 'RateLimitError'].includes((e as ApsError).kind) || ++lost > 60) {
          if ((e as { details?: { status?: number } }).details?.status === 404) rmSync(note, { force: true });
          throw e;
        }
        await sleep(wait, stop.signal);
        continue;
      }
      if (s.failed) {
        rmSync(note, { force: true });
        throw new ApsError('ValidationError', `${this.config.name} refused the batch: ${s.failed}`, {
          suggestions: ['Run a few cases without --batch: the provider then says what it does not accept.'],
        });
      }
      if (s.ended) {
        const answers = await this.api.results(batch, s.files, stop.signal);
        this.o.onStatus?.(`${what}: answered`);
        for (const { id, w } of items) {
          const r = answers.get(id);
          if (r && 'answer' in r) {
            try {
              w.ok(this.api.answer(r.answer, w.req, { startedAt: w.at, totalMs: Date.now() - w.at }, r.answer));
            } catch (e) {
              w.fail(e);
            }
          } else
            w.fail(
              new ApsError(
                r ? 'ServerError' : 'TimeoutError',
                r ? `${this.config.name} could not answer this call of the batch: ${r.error}` : `${this.config.name} did not answer this call within the batch's 24 hours`,
              ),
            );
        }
        return;
      }
      if (s.done !== said && s.done > 0) this.o.onStatus?.(`${what}: ${s.done} answered`);
      said = s.done;
      await sleep(wait, stop.signal);
      if (!this.o.pollMs) wait = Math.min(60_000, wait * 1.5);
    }
  }

  private noted(file: string): string | undefined {
    if (!existsSync(file)) return undefined;
    try {
      const j = JSON.parse(readFileSync(file, 'utf8')) as { batch?: string; at?: number };
      if (typeof j.batch === 'string' && /^[\w-]{1,128}$/.test(j.batch) && Date.now() - (j.at ?? 0) < NOTE_MS) return j.batch;
    } catch {
      /* not a note */
    }
    return undefined;
  }

  /** The run has every answer it needs: the same run made again asks anew. */
  finish(): void {
    for (const n of this.notes) rmSync(n, { force: true });
    this.notes.clear();
  }
}

/** The lines of a JSONL answer (a line that is not JSON is left out). */
export function jsonLines(text: string): Array<Record<string, unknown>> {
  return text.split('\n').flatMap((l) => {
    try {
      return l.trim() ? [JSON.parse(l) as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
}
