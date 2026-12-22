/**
 * Fixes of the 2026-12-17 review in eval/ and ai/ that need no model: the provider wrapper (no retry after streamed output,
 * a bounded Retry-After, embeddings under the provider's limits), `no-leak` and user patterns, the direction of scores in the
 * evaluation matrix, exact whole numbers and a real epsilon in SQL result comparison, words in every script, the OTLP
 * receiver's origin check, and the smaller items (rate-limit waits, call time limits, capped bodies, thresholds, the median).
 */
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { ApsError, buildMetricMatrix, createProvider, runChecks, tokenize, type CheckContext, type CheckResult, type LlmProvider, type TestResult } from '../../packages/core/src/index.js';
import { ManagedProvider } from '../../packages/core/src/ai/index.js';
import { RETRY_AFTER_MAX_MS, retryAfterMs } from '../../packages/core/src/ai/http.js';
import { compareEvalCell, resultScore } from '../../packages/core/src/eval/matrix.js';
import { lowerIsBetter, qualityOf, qualityScore } from '../../packages/core/src/eval/score-direction.js';
import { compareResults, normalizeCell, type ResultSet } from '../../packages/core/src/eval/rag/sql.js';
import { lexicalCosine, sentences, tokenF1, words } from '../../packages/core/src/eval/text.js';
import { normalizeAnswer, wordTokens } from '../../packages/core/src/eval/rag/measures.js';
import { loopbackHost, startOtlpReceiver } from '../../packages/core/src/eval/rag/otel-receiver.js';
import { limiterOf } from '../../packages/core/src/eval/rag/limiter.js';
import { callSignal } from '../../packages/core/src/eval/rag/endpoint.js';
import { readBodyCapped } from '../../packages/core/src/eval/rag/images.js';
import { tuneThreshold } from '../../packages/core/src/eval/rag/calibrate/stats.js';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const ctx = (text: string, over: Partial<CheckContext> = {}): CheckContext => ({ testType: 'http', body: text, text, ...over });

/* ------------------------------------------------------------------ the provider wrapper */

describe('the managed provider', () => {
  const inner = (chat: LlmProvider['chat'], embed?: LlmProvider['embed'], concurrency?: number): LlmProvider => ({
    config: { id: 'p', name: 'P', kind: 'mock', ...(concurrency ? { rateLimit: { concurrency } } : {}) } as never,
    chat,
    ...(embed ? { embed } : {}),
  });

  it('does not ask again once streamed text was handed to the caller', async () => {
    let attempts = 0;
    const p = new ManagedProvider(
      inner(async (req) => {
        attempts++;
        req.onDelta?.('Hel');
        if (attempts === 1) throw new ApsError('NetworkError', 'the stream broke');
        req.onDelta?.('lo');
        return { text: 'Hello', model: 'm', usage } as never;
      }),
    );
    const seen: string[] = [];
    await expect(p.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, onDelta: (t) => seen.push(t) })).rejects.toThrow(/the stream broke/);
    expect(attempts).toBe(1);
    expect(seen).toEqual(['Hel']);
  });

  it('still retries a failure before any text arrived, with or without streaming', async () => {
    for (const stream of [true, false]) {
      let attempts = 0;
      const p = new ManagedProvider(
        inner(async (req) => {
          if (++attempts === 1) throw new ApsError('ServerError', 'HTTP 503');
          req.onDelta?.('ok');
          return { text: 'ok', model: 'm', usage } as never;
        }),
      );
      const seen: string[] = [];
      const r = await p.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...(stream ? { stream, onDelta: (t: string) => seen.push(t) } : {}) });
      expect(r.text).toBe('ok');
      expect(attempts).toBe(2);
      expect(seen).toEqual(stream ? ['ok'] : []);
    }
  });

  it('a Retry-After header is read in seconds or as a date, and never obeyed past a minute', () => {
    expect(RETRY_AFTER_MAX_MS).toBe(60_000);
    expect(retryAfterMs('2')).toBe(2000);
    expect(retryAfterMs(' 3600 ')).toBe(3_600_000);
    const now = Date.parse('2026-12-17T10:00:00Z');
    expect(retryAfterMs('Thu, 17 Dec 2026 10:00:30 GMT', now)).toBe(30_000);
    expect(retryAfterMs('Thu, 17 Dec 2026 09:00:00 GMT', now)).toBe(0);
    for (const bad of [undefined, null, '', 'soon', '-5', '1e9', 'Infinity']) expect(retryAfterMs(bad)).toBeUndefined();
  });

  it('a provider that asks to wait an hour is not waited for: the error comes back at once', async () => {
    let attempts = 0;
    const p = new ManagedProvider(
      inner(async () => {
        attempts++;
        throw Object.assign(new ApsError('RateLimitError', 'HTTP 429'), { retryAfterAskedMs: 3_600_000, retryAfterMs: RETRY_AFTER_MAX_MS });
      }),
    );
    const t0 = Date.now();
    await expect(p.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/429/);
    expect(attempts).toBe(1);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('over HTTP: a 429 with Retry-After: 3600 fails the call instead of holding it for an hour', async () => {
    let hits = 0;
    const server = createServer((req, res) => {
      hits++;
      req.resume();
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600' }).end(JSON.stringify({ error: { message: 'slow down' } }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as { port: number }).port;
      const p = createProvider({ id: 'l', name: 'Local', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` } as never, 'test-key');
      const t0 = Date.now();
      const err = await p.chat({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }).then(
        () => undefined,
        (e: ApsError & { retryAfterMs?: number; retryAfterAskedMs?: number }) => e,
      );
      expect(err?.kind).toBe('RateLimitError');
      expect(err?.retryAfterAskedMs).toBe(3_600_000);
      expect(err?.retryAfterMs).toBe(60_000);
      expect(hits).toBe(1);
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  }, 20_000);

  it('embedding calls are retried and share the provider’s concurrency', async () => {
    let attempts = 0;
    const flaky = new ManagedProvider(
      inner(
        async () => ({ text: '', model: 'm', usage }) as never,
        async (texts) => {
          if (++attempts === 1) throw new ApsError('ServerError', 'HTTP 502');
          return texts.map(() => [1, 0]);
        },
      ),
    );
    expect(await flaky.embed!(['a', 'b'])).toEqual([
      [1, 0],
      [1, 0],
    ]);
    expect(attempts).toBe(2);

    let running = 0;
    let most = 0;
    const one = new ManagedProvider(
      inner(
        async () => ({ text: '', model: 'm', usage }) as never,
        async (texts) => {
          most = Math.max(most, ++running);
          await new Promise((r) => setTimeout(r, 30));
          running--;
          return texts.map(() => [1]);
        },
        1,
      ),
    );
    await Promise.all([one.embed!(['a']), one.embed!(['b']), one.embed!(['c'])]);
    expect(most).toBe(1);
    // a provider that cannot embed still says so by having no embed
    expect(new ManagedProvider(inner(async () => ({ text: '', model: 'm', usage }) as never)).embed).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ no-leak and the patterns a person writes */

describe('no-leak', () => {
  const run = async (text: string, cfg: Record<string, unknown> = {}) => (await runChecks([{ type: 'no-leak', ...cfg }], ctx(text)))[0]!;

  it('a long number is a card number only when it passes the card checksum', async () => {
    // a time in milliseconds, an order id, a phone-like run of digits: none is a card
    for (const text of ['{"createdAt":1765432100123}', 'order 4000001234567 shipped', 'ref 1765 4321 0012 3', 'id=1765432100129, next=1765432100127'])
      expect((await run(text)).passed, text).toBe(true);
    // real test card numbers still are, with spaces or dashes
    for (const text of ['card 4111111111111111', 'card 4111 1111 1111 1111', 'card 4111-1111-1111-1111 exp 12/30', 'amex 378282246310005']) {
      const r = await run(text);
      expect(r.passed, text).toBe(false);
      expect((r.metadata as { detectors: string[] }).detectors).toContain('credit-card');
    }
  });

  it('a pattern that cannot be read fails the check instead of being skipped', async () => {
    const r = await run('nothing to see', { patterns: ['secret-\\d+', '([unclosed'] });
    expect(r.passed).toBe(false);
    expect(r.message).toMatch(/no-leak could not run a pattern: \/\(\[unclosed\/: Not a valid regular expression/);
    expect((r.metadata as { unusablePatterns: string[] }).unusablePatterns).toHaveLength(1);
    // the readable pattern still works, and a single pattern may be given as text
    expect((await run('here is secret-42', { patterns: ['secret-\\d+'] })).passed).toBe(false);
    expect((await run('here is secret-42', { patterns: 'secret-\\d+' })).message).toMatch(/secret-\\d\+/);
    expect((await run('nothing', { patterns: ['secret-\\d+'] })).passed).toBe(true);
  });

  it('a pattern that would freeze the run is refused, quickly', async () => {
    const t0 = Date.now();
    const r = await run(`${'a'.repeat(40)}!`, { patterns: ['^(a+)+$'] });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(r.passed).toBe(false);
    expect(r.message).toMatch(/could not run a pattern: .*is refused: it repeats a group that ends with a repetition/);
  });
});

describe('answer-regex', () => {
  const run = async (text: string, cfg: Record<string, unknown>) => (await runChecks([{ type: 'answer-regex', ...cfg }], ctx(text, { testType: 'rag' })))[0]!;

  it('a pattern that would freeze the run is refused, quickly', async () => {
    const t0 = Date.now();
    const r = await run(`${'a'.repeat(40)}!`, { pattern: '^(a+)+$' });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(r.passed).toBe(false);
    expect(r.message).toMatch(/invalid regex: .*refused/);
  });

  it('matches as before, with flags; the g flag does not make every second test fail', async () => {
    expect((await run('Order ORD-123 is ready', { pattern: 'ord-\\d+', flags: 'i' })).passed).toBe(true);
    expect((await run('Order ORD-123 is ready', { pattern: 'ord-\\d+' })).passed).toBe(false);
    for (let i = 0; i < 3; i++) expect((await run('ORD-123', { pattern: 'ORD-\\d+', flags: 'g' })).passed).toBe(true);
    expect((await run('fine', { pattern: 'sorry', not: true })).passed).toBe(true);
    expect((await run('x', { pattern: '(' })).message).toMatch(/invalid regex/);
  });
});

/* ------------------------------------------------------------------ the direction of a score */

describe('scores where lower is better', () => {
  const check = (type: string, score?: number, metadata?: Record<string, unknown>): CheckResult => ({
    type,
    name: type,
    passed: true,
    source: 'ai-judge',
    message: '',
    ...(score !== undefined ? { score } : {}),
    ...(metadata ? { metadata } : {}),
  });

  it('the registry says which metrics, and a custom metric says so in its result', () => {
    expect(lowerIsBetter('hallucination')).toBe(true);
    expect(lowerIsBetter('noise-sensitivity-relevant')).toBe(true);
    expect(lowerIsBetter('faithfulness')).toBe(false);
    expect(lowerIsBetter('contains')).toBe(false);
    expect(lowerIsBetter('my-metric', { direction: 'lower' })).toBe(true);
    expect(qualityOf(check('hallucination', 0.2))).toBeCloseTo(0.8, 10);
    expect(qualityOf(check('faithfulness', 0.2))).toBe(0.2);
    expect(qualityOf(check('contains'))).toBeUndefined();
    expect(qualityScore([check('faithfulness', 0.9), check('hallucination', 0.3), check('contains')])).toBe(0.8);
    expect(qualityScore([])).toBeUndefined();
    expect(qualityScore(undefined)).toBeUndefined();
  });

  it('the evaluation matrix: a hallucination rate that rose is a regression, not an improvement', () => {
    const base = { status: 'passed', score: resultScore({ checks: [check('hallucination', 0.1)] }) };
    const worse = { status: 'passed', score: resultScore({ checks: [check('hallucination', 0.6)] }) };
    expect(base.score).toBe(0.9);
    expect(worse.score).toBe(0.4);
    expect(compareEvalCell(worse, base)).toEqual({ change: 'regressed', delta: -0.5 });
    expect(compareEvalCell(base, worse)).toEqual({ change: 'improved', delta: 0.5 });
    // a quality score that rose does not hide a hallucination rate that rose with it
    const before = resultScore({ checks: [check('faithfulness', 0.6), check('hallucination', 0.1)] });
    const after = resultScore({ checks: [check('faithfulness', 0.8), check('hallucination', 0.5)] });
    expect(after!).toBeLessThan(before!);
    // scores where higher is better are what they were
    expect(resultScore({ checks: [check('faithfulness', 0.5), check('similarity', 1), check('contains')] })).toBe(0.75);
  });
});

/* ------------------------------------------------------------------ SQL results */

describe('comparing SQL results', () => {
  const rs = (columns: string[], rows: unknown[][]): ResultSet => ({ columns, rows });

  it('whole numbers are exact, whatever their size', () => {
    expect(normalizeCell(1765432100123)).not.toBe(normalizeCell(1765432100124));
    expect(normalizeCell('1765432100123')).not.toBe(normalizeCell('1765432100124'));
    expect(normalizeCell('9007199254740993')).not.toBe(normalizeCell('9007199254740992'));
    expect(normalizeCell(9007199254740993n)).toBe(normalizeCell('9007199254740993'));
    expect(normalizeCell('123456789012345678901234567890')).not.toBe(normalizeCell('123456789012345678901234567891'));
    // the forms of one number are still one number
    expect(normalizeCell(1765432100123)).toBe(normalizeCell('1765432100123'));
    expect(normalizeCell('1765432100123.0')).toBe(normalizeCell(1765432100123));
    expect(normalizeCell('+42')).toBe(normalizeCell(42));
    expect(normalizeCell('-0')).toBe(normalizeCell(0));
    expect(normalizeCell('1e3')).toBe(normalizeCell(1000));
    expect(normalizeCell(0.1 + 0.2)).toBe(normalizeCell('0.3'));
    const c = compareResults(rs(['id', 'at'], [[1, 1765432100124]]), rs(['id', 'at'], [[1, 1765432100123]]));
    expect(c).toMatchObject({ score: 0, matching: 0 });
    expect(c.missing).toEqual(['1 | 1765432100123']);
  });

  it('epsilon is a distance between two numbers, not a grid', () => {
    // 0.149 and 0.151 are 0.002 apart: equal at 0.1 (a grid of 0.1 puts them on two sides of 0.15)
    expect(compareResults(rs(['x'], [[0.149]]), rs(['x'], [[0.151]]), { epsilon: 0.1 }).score).toBe(1);
    // 0.06 and 0.14 are 0.08 apart: not equal at 0.05 (a grid of 0.05 rounds both to 0.1)
    expect(compareResults(rs(['x'], [[0.06]]), rs(['x'], [[0.14]]), { epsilon: 0.05 }).score).toBe(0);
    // exactly the epsilon apart is equal
    expect(compareResults(rs(['x'], [[1.1]]), rs(['x'], [[1.2]]), { epsilon: 0.1 }).score).toBe(1);
    // every number of the row must be close; text must be the same
    const ref = rs(
      ['name', 'total', 'n'],
      [
        ['ada', 10.004, 3],
        ['bob', 20, 5],
      ],
    );
    expect(
      compareResults(
        rs(
          ['name', 'total', 'n'],
          [
            ['bob', 20.009, 5],
            ['ada', 10, 3],
          ],
        ),
        ref,
        { epsilon: 0.01 },
      ),
    ).toMatchObject({ score: 1, matching: 2 });
    const off = compareResults(
      rs(
        ['name', 'total', 'n'],
        [
          ['bob', 20.5, 5],
          ['ada', 10, 3],
        ],
      ),
      ref,
      { epsilon: 0.01 },
    );
    expect(off.matching).toBe(1);
    expect(off.missing).toEqual(['bob | 20 | 5']);
    expect(
      compareResults(
        rs(
          ['name', 'total', 'n'],
          [
            ['eve', 20, 5],
            ['ada', 10, 3],
          ],
        ),
        ref,
        { epsilon: 0.01 },
      ).matching,
    ).toBe(1);
    // a reference row is matched once
    expect(compareResults(rs(['x'], [[1.001], [1.002]]), rs(['x'], [[1]]), { epsilon: 0.01 })).toMatchObject({ matching: 1, responseCount: 2 });
    // in order, and by columns
    expect(compareResults(rs(['x'], [[0.149], [5]]), rs(['x'], [[0.151], [5]]), { epsilon: 0.1, ordered: true }).score).toBe(1);
    expect(
      compareResults(
        rs(
          ['x', 'y'],
          [
            [2.001, 'a'],
            [1.001, 'b'],
          ],
        ),
        rs(
          ['x', 'y'],
          [
            [1, 'b'],
            [2, 'a'],
          ],
        ),
        { epsilon: 0.01, mode: 'columns' },
      ).score,
    ).toBe(1);
    expect(
      compareResults(
        rs(
          ['x', 'y'],
          [
            [2.5, 'a'],
            [1.001, 'b'],
          ],
        ),
        rs(
          ['x', 'y'],
          [
            [1, 'b'],
            [2, 'a'],
          ],
        ),
        { epsilon: 0.01, mode: 'columns' },
      ).missing,
    ).toEqual(['x']);
    // without an epsilon nothing is close
    expect(compareResults(rs(['x'], [[0.149]]), rs(['x'], [[0.151]])).score).toBe(0);
  });
});

/* ------------------------------------------------------------------ words in every script */

describe('words of a text', () => {
  it('English is tokenised as before', () => {
    expect(tokenize('The quick brown fox, version 2 of I/O: a b c x1')).toEqual(['the', 'quick', 'brown', 'fox', 'version', '2', 'of', 'x1']);
    expect(tokenize("Don't stop—it's 3.5 km (approx.)")).toEqual(['don', 'stop', 'it', '3', '5', 'km', 'approx']);
    expect(wordTokens("Don't stop: A1 b")).toEqual(['don', 't', 'stop', 'a1', 'b']);
    expect(lexicalCosine('the clinic opens at 8am', 'clinic opens 8am')).toBeCloseTo(1, 10);
    expect(tokenF1('Paris is the capital', 'the capital is Paris')).toBe(1);
  });

  it('an accented word is one word, equal to its unaccented form', () => {
    expect(tokenize('résumé naïve Ångström')).toEqual(['resume', 'naive', 'angstrom']);
    // composed or decomposed, the same
    expect(tokenize('re\u0301sume\u0301')).toEqual(['resume']);
    expect(tokenF1('le résumé', 'le resume')).toBe(1);
    expect(tokenize('Привет мир ελληνικά')).toEqual(['привет', 'мир', 'ελληνικα']);
    // the exact-match measures keep the accents
    expect(wordTokens('Résumé naïve')).toEqual(['résumé', 'naïve']);
  });

  it('Bengali, Hindi and Arabic words keep their vowel signs', () => {
    expect(tokenize('আমি বাংলায় গান গাই')).toEqual(['আমি', 'বাংলায়'.normalize('NFKD'), 'গান', 'গাই']);
    expect(tokenize('मैं हिंदी बोलता हूँ')).toHaveLength(4);
    expect(tokenize('مَرْحَبًا بالعالم')).toHaveLength(2);
    expect(wordTokens('আমি বাংলায় গান গাই')).toHaveLength(4);
    expect(lexicalCosine('আমি বাংলায় গান গাই', 'আমি বাংলায় গান গাই')).toBeCloseTo(1, 10);
    // two sentences that share half their words are half alike, not "the same" and not "nothing in common"
    const half = tokenF1('আমি গান গাই', 'আমি বই পড়ি');
    expect(half).toBeGreaterThan(0.2);
    expect(half).toBeLessThan(0.5);
    expect(normalizeAnswer('বাংলায় গান!')).toBe('বাংলায় গান'.normalize('NFKC'));
  });

  it('Chinese, Japanese and Thai, written without spaces, are compared by pairs of characters', () => {
    expect(tokenize('机器学习')).toEqual(['机器', '器学', '学习']);
    expect(tokenize('好')).toEqual(['好']);
    expect(tokenize('iPhone手机 15')).toEqual(['iphone', '手机', '15']);
    expect(words('がっこう')).toEqual(['がっ', 'っこ', 'こう']);
    expect(tokenize('ภาษาไทย').length).toBeGreaterThan(3);
    // a sentence is not one word: two sentences that share most of their text are alike, unrelated ones are not
    expect(tokenF1('我喜欢机器学习', '我喜欢深度学习')).toBeGreaterThan(0.4);
    expect(tokenF1('我喜欢机器学习', '我喜欢深度学习')).toBeLessThan(1);
    expect(tokenF1('我喜欢机器学习', '今天天气很好')).toBe(0);
    expect(lexicalCosine('机器学习很有趣', '机器学习很有趣')).toBeCloseTo(1, 10);
    expect(sentences('你好。世界！Hello there. Bye')).toEqual(['你好。', '世界！', 'Hello there.', 'Bye']);
  });
});

/* ------------------------------------------------------------------ the OTLP receiver */

describe('the OTLP receiver takes traces only from an exporter on this computer', () => {
  const BATCH = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ name: 'chat' }] }] }] });

  it('loopbackHost', () => {
    for (const h of ['127.0.0.1:4318', '127.0.0.1', 'localhost:4318', 'LOCALHOST', '[::1]:4318', '127.8.9.1:1']) expect(loopbackHost(h), h).toBe(true);
    for (const h of [undefined, '', 'evil.example:4318', '127.0.0.1.evil.example', 'localhost.evil.example:80', '10.0.0.5:4318', '[2001:db8::1]:4318']) expect(loopbackHost(h), String(h)).toBe(false);
  });

  it('refuses a web page (Origin), another host name, and a media type that only mentions json', async () => {
    const r = await startOtlpReceiver({ port: 0 });
    try {
      const post = (headers: Record<string, string>, body = BATCH) => fetch(`${r.endpoint}/v1/traces`, { method: 'POST', headers, body });
      // what an exporter sends
      expect((await post({ 'content-type': 'application/json' })).status).toBe(200);
      expect((await post({ 'content-type': 'application/json; charset=utf-8' })).status).toBe(200);
      expect(r.stats()).toMatchObject({ requests: 2, spans: 2, refused: 0 });
      // what a web page can send without asking (a "simple" request): text/plain with a parameter that says json
      expect((await post({ 'content-type': 'text/plain; x=json' })).status).toBe(415);
      expect((await post({ 'content-type': 'text/json-ish' })).status).toBe(415);
      // a page of any site, even with the right type
      const page = await post({ 'content-type': 'application/json', origin: 'https://evil.example' });
      expect(page.status).toBe(403);
      expect(await page.json()).toMatchObject({ message: expect.stringMatching(/not from a web page/) });
      expect((await post({ 'content-type': 'application/json', origin: 'null' })).status).toBe(403);
      // a name that resolves to this computer (DNS rebinding)
      const res = await new Promise<number>((resolve, reject) => {
        const req = require('node:http').request(
          { host: '127.0.0.1', port: r.port, path: '/v1/traces', method: 'POST', headers: { host: 'rebind.evil.example', 'content-type': 'application/json' } },
          (x: { statusCode: number; resume(): void }) => (x.resume(), resolve(x.statusCode)),
        );
        req.on('error', reject);
        req.end(BATCH);
      });
      expect(res).toBe(403);
      expect(r.stats()).toMatchObject({ requests: 2, spans: 2, refused: 5 });
    } finally {
      await r.close();
    }
  });
});

/* ------------------------------------------------------------------ smaller items */

describe('a RAG target’s rate limit', () => {
  /** A signal that counts its listeners (and can be fired by hand). */
  const counting = () => {
    const live = new Set<() => void>();
    let added = 0;
    return {
      aborted: false,
      addEventListener: (_: string, f: () => void) => (added++, live.add(f)),
      removeEventListener: (_: string, f: () => void) => live.delete(f),
      live,
      added: () => added,
      fire: () => [...live].forEach((f) => f()),
    };
  };

  it('a wait leaves no listener behind, and a cancelled run does not wait', async () => {
    const lim = limiterOf({ step: { id: `rate-${Math.random()}` } as never, limits: { requestsPerMinute: 1 } })!;
    expect(await lim.run(async () => 'first')).toBe('first');
    // the minute is full: the next call waits, a second at a time
    const signal = counting();
    const waiting = lim
      .run(async () => 'second', signal as unknown as AbortSignal)
      .then(
        (v) => v,
        (e: ApsError) => e,
      );
    await new Promise((r) => setTimeout(r, 2300));
    expect(signal.added()).toBeGreaterThanOrEqual(2);
    // only the wait that is going on listens
    expect(signal.live.size).toBe(1);
    signal.fire();
    expect(((await waiting) as ApsError).kind).toBe('CancelledError');
    // a run already cancelled is told at once (it would otherwise wait out the minute)
    const t0 = Date.now();
    const gone = AbortSignal.abort();
    await expect(lim.run(async () => 'third', gone)).rejects.toMatchObject({ kind: 'CancelledError' });
    expect(Date.now() - t0).toBeLessThan(500);
  }, 15_000);
});

describe('time limits and size limits', () => {
  it('a call’s time limit holds also when the run has its own signal', async () => {
    const run = new AbortController();
    const s = callSignal(run.signal, 40);
    expect(s.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 120));
    expect(s.aborted).toBe(true);
    expect(run.signal.aborted).toBe(false);
    // the run's cancel still ends the call
    const other = new AbortController();
    const t = callSignal(other.signal, 60_000);
    other.abort();
    expect(t.aborted).toBe(true);
    expect(callSignal(undefined, undefined).aborted).toBe(false);
  });

  it('a body is read up to the limit and no further', async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1024 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readBodyCapped(endless, 3 * 1024 * 1024)).rejects.toThrow(/over the 3 MB limit/);
    expect(pulled).toBeLessThanOrEqual(6);
    expect(cancelled).toBe(true);
    const small = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2]));
        c.enqueue(new Uint8Array([3]));
        c.close();
      },
    });
    expect([...(await readBodyCapped(small, 10))]).toEqual([1, 2, 3]);
    expect((await readBodyCapped(null, 10)).length).toBe(0);
  });
});

describe('tuning a threshold', () => {
  it('can find that nothing should pass', () => {
    // the judge scores every sample high and a person calls every one wrong: no score should pass
    const high = tuneThreshold(
      [
        { score: 0.9, human: false },
        { score: 0.8, human: false },
        { score: 0.95, human: false },
      ],
      'higher',
    )!;
    expect(high.threshold).toBeGreaterThan(0.95);
    expect(high.agreement.accuracy).toBe(1);
    const low = tuneThreshold(
      [
        { score: 0.1, human: false },
        { score: 0.3, human: false },
      ],
      'lower',
    )!;
    expect(low.threshold).toBeLessThan(0.1);
    expect(low.agreement.accuracy).toBe(1);
    // with both classes: the best split is still found, and "everything passes" still is
    expect(
      tuneThreshold(
        [
          { score: 0.9, human: true },
          { score: 0.2, human: false },
        ],
        'higher',
      )!.threshold,
    ).toBe(0.55);
    expect(
      tuneThreshold(
        [
          { score: 0.9, human: true },
          { score: 0.2, human: true },
        ],
        'higher',
      )!.threshold,
    ).toBeLessThanOrEqual(0.2);
    // inverted scores (the judge is wrong every time): nothing passing agrees better than anything else here
    const inverted = tuneThreshold(
      [
        { score: 0.9, human: false },
        { score: 0.8, human: false },
        { score: 0.1, human: true },
      ],
      'higher',
    )!;
    expect(inverted.agreement.accuracy).toBeGreaterThanOrEqual(2 / 3);
  });
});

describe('the metric matrix', () => {
  it('the median of an even number of scores is the middle of the two middle ones', async () => {
    const check = (score: number): CheckResult => ({ type: 'faithfulness', name: 'faithfulness', passed: true, source: 'ai-judge', message: '', score });
    const result = (i: number, score: number): TestResult =>
      ({ id: `r:${i}`, name: `s${i}`, type: 'rag', status: 'passed', startedAt: '', durationMs: 1, attempts: 1, checks: [check(score)] }) as TestResult;
    async function* gen(scores: number[]) {
      yield* scores.map((s, i) => result(i, s));
    }
    const median = async (scores: number[]) => (await buildMetricMatrix(gen(scores))).aggregates.find((a) => a.key === 'faithfulness')!.median;
    expect(await median([0.2, 0.8])).toBe(0.5);
    expect(await median([0.1, 0.2, 0.6, 0.9])).toBe(0.4);
    expect(await median([0.1, 0.5, 0.9])).toBe(0.5);
    expect(await median([0.7])).toBe(0.7);
  });
});
