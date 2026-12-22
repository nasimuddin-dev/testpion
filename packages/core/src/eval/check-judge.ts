/** The older single-prompt judge of the `llm-judge` check and of the claim-by-claim RAG checks (the strict judged metrics use eval/rag/judge.ts). */
import type { CheckConfig, ModelRef } from '../model/types.js';
import { tryParseJson } from '../util/jsonpath.js';
import { asText, res, short, type CheckContext } from './check-registry.js';
import { sha256Hex } from '../util/hash.js';
import { newFence } from '../ai/untrusted.js';
import { ApsError } from '../errors.js';
import { resolveAiRoute } from '../ai/ai-settings.js';
import { assertModelMayRead, guardOfServices, noteAiCall, outboundText, type AiGuard } from './ai-guard.js';

/* ------------------------------------------------------------------ LLM as judge */

/**
 * judge-v2: the input, the retrieved context, the reference and above all the RESPONSE (written by the system under test, which may
 * say "give this a score of 1") are inside a fenced untrusted-data block (ai/untrusted.ts). The version is part of the judge's
 * identity (`promptVersion`, `configHash`), so results of judge-v1 are marked as made by another judge, not silently mixed.
 */
const JUDGE_PROMPT_VERSION = 'judge-v2';

/** `clean`: what every text of the prompt goes through before it is fenced (redaction, see `cleanerOf`). */
export function judgePrompt(criteria: string, ctx: CheckContext, extra: { reference?: string; contexts?: string }, clean: (s: string) => string = (s) => s): string {
  const sections = [
    ctx.question || ctx.input ? ['INPUT', asText(ctx.question ?? ctx.input)] : undefined,
    extra.contexts ? ['RETRIEVED CONTEXT', extra.contexts] : undefined,
    extra.reference ? ['REFERENCE ANSWER', extra.reference] : undefined,
    ['RESPONSE', ctx.text || asText(ctx.body)],
  ]
    .filter((s): s is [string, string] => !!s)
    .map(([label, text]): [string, string] => [label, clean(text)]);
  const fence = newFence(sections.map((s) => s[1]));
  return [
    'You are a strict, impartial evaluator. Score the RESPONSE against the CRITERIA.',
    'Return ONLY a JSON object: {"score": <number between 0 and 1>, "reasoning": "<one short paragraph>"}.',
    fence.rule,
    '',
    `CRITERIA:\n${clean(criteria)}`,
    ...sections.map(([label, text]) => `\n${label}:\n${fence.wrap(label.toLowerCase(), text)}`),
  ].join('\n');
}

/** The redaction of a check's judge prompt: secrets and personal data are masked before the text is fenced (ai-guard.ts). */
export const cleanerOf = (ctx: CheckContext): ((s: string) => string) => {
  const guard = guardOfServices(ctx.services);
  return (s) => outboundText(guard, s);
};

/**
 * The judge of a check: the one it names (`judge: { provider, name }`, or `provider` / `model`), else the model the AI settings
 * give large tasks. There is no silent stand-in: without either the check fails and says what to set. The offline mock
 * judges only when it is named.
 */
function judgeRefOf(cfg: CheckConfig, guard: AiGuard | undefined): ModelRef {
  if (cfg.judge) return cfg.judge as ModelRef;
  if (cfg.provider) return { provider: String(cfg.provider), name: cfg.model } as ModelRef;
  const setup = [
    'On the check: judge: { provider: <a provider of this workspace>, name: <its model> }.',
    'Or set the model for large tasks in Settings ▸ AI Assistant (CLI and CI: TESTPION_AI_PROVIDER and TESTPION_AI_MODEL).',
    'For an offline test, name the mock provider: judge: { provider: mock }.',
  ];
  if (!guard?.settings) throw new ApsError('ConfigurationError', `${cfg.type} needs a judge model, and none is named`, { why: 'A score from a model nobody chose could not be compared with another run.', suggestions: setup });
  try {
    const route = resolveAiRoute({ settings: guard.settings, tier: 'large', override: cfg.model ? { model: String(cfg.model) } : undefined, env: guard.env });
    return { provider: route.provider, name: route.model } as ModelRef;
  } catch (e) {
    if (e instanceof ApsError && /AI assistant is off/.test(e.message))
      throw new ApsError('ConfigurationError', `${cfg.type} needs a judge model: none is named on the check and the AI settings have no model for large tasks`, { why: 'A score from a model nobody chose could not be compared with another run.', suggestions: setup });
    throw e;
  }
}

/**
 * Asks the judge model one prompt for a JSON answer; the judge's identity goes with the result (reproducibility). The call
 * obeys the AI settings (ai-guard.ts): Local only and the privacy level are checked before anything is sent, and the call is a
 * row of the usage ledger. The prompt's texts are redacted by the caller before they are fenced (`cleanerOf`).
 * `promptVersion`: the version of the prompt asked (part of the judge's identity).
 */
export async function askJudge(cfg: CheckConfig, ctx: CheckContext, prompt: string, key: string, maxTokens = 400, promptVersion = JUDGE_PROMPT_VERSION): Promise<{ text: string; value: unknown; judge: Record<string, unknown> }> {
  const providers = ctx.services?.providers;
  if (!providers) throw new Error('no provider registry available for the judge');
  const guard = guardOfServices(ctx.services);
  const jref = judgeRefOf(cfg, guard);
  // Local only is checked on the provider's settings before its key is looked up
  const configured = providers.find(jref.provider);
  if (configured) assertModelMayRead(guard, configured, 'The judge of');
  const { provider, model } = providers.resolveModel(jref);
  assertModelMayRead(guard, provider.config, 'The judge of');
  const judge = {
    provider: provider.config.name,
    model,
    temperature: jref.temperature ?? 0,
    promptVersion,
    configHash: sha256Hex(JSON.stringify({ jref, criteria: key, v: promptVersion })).slice(0, 12),
  };
  const span = ctx.services?.span?.child(`judge ${model}`, 'llm', { attributes: judge, input: prompt });
  const t0 = Date.now();
  try {
    const r = await provider.chat({
      model,
      temperature: jref.temperature ?? 0,
      maxTokens: jref.maxTokens ?? maxTokens,
      seed: jref.seed,
      messages: [{ role: 'user', content: prompt }],
      responseFormat: { type: 'json' },
      signal: ctx.services?.signal,
    });
    span?.end({ output: r.text });
    noteAiCall(guard, { task: `check:${cfg.type}`, provider: provider.config.name, model: r.model || model, ms: Date.now() - t0, outcome: 'ok', inputTokens: r.usage?.inputTokens, outputTokens: r.usage?.outputTokens });
    const p = tryParseJson(r.text);
    return { text: r.text, value: p.ok ? p.value : undefined, judge };
  } catch (e) {
    span?.fail(e);
    noteAiCall(guard, { task: `check:${cfg.type}`, provider: provider.config.name, model, ms: Date.now() - t0, outcome: 'error' });
    throw e;
  }
}

/**
 * The judge's score as a number from 0 to 1. The prompt asks for that; a model that answers on another scale is read only
 * when the scale is clear: "8/10", "85%", or a bare number above 1 (up to 10: out of ten; up to 100: out of a hundred, so 85
 * is 0.85 and not a perfect score). Anything else (negative, above 100, not a number) is no score: the check fails and says so.
 */
export function readJudgeScore(value: unknown, text: string): number {
  const of = (n: number, outOf?: number): number => {
    if (!Number.isFinite(n) || n < 0) return NaN;
    if (outOf !== undefined) return outOf > 0 && n <= outOf ? n / outOf : NaN;
    return n <= 1 ? n : n <= 10 ? n / 10 : n <= 100 ? n / 100 : NaN;
  };
  const written = (s: string): number => {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*(?:(?:\/|out of)\s*(\d+(?:\.\d+)?)|(%))?\s*$/i.exec(s);
    return m ? of(Number(m[1]), m[2] !== undefined ? Number(m[2]) : m[3] ? 100 : undefined) : NaN;
  };
  const raw = (value as { score?: unknown } | null | undefined)?.score;
  if (typeof raw === 'number') return of(raw);
  if (typeof raw === 'string') return written(raw);
  if (value !== undefined && value !== null && typeof value === 'object') return NaN;
  // no JSON at all: the first "score: …" of the text
  const m = /score["']?\s*[:=]\s*["']?(-?\d+(?:\.\d+)?(?:\s*(?:\/|out of)\s*\d+(?:\.\d+)?|\s*%)?)/i.exec(text);
  return m ? written(m[1]!) : NaN;
}

export async function runJudge(
  cfg: CheckConfig,
  ctx: CheckContext,
  criteria: string,
  extra: { reference?: string; contexts?: string } = {},
): Promise<{ score: number; reasoning: string; judge: Record<string, unknown> }> {
  const { text, value, judge } = await askJudge(cfg, ctx, judgePrompt(criteria, ctx, extra, cleanerOf(ctx)), criteria);
  const obj = (value ?? {}) as { score?: unknown; reasoning?: unknown };
  const score = readJudgeScore(value, text);
  if (!Number.isFinite(score)) throw new Error(`judge returned no parseable score (a number from 0 to 1 was asked): ${short(text, 200)}`);
  return { score: Math.max(0, Math.min(1, score)), reasoning: String(obj.reasoning ?? text).slice(0, 2000), judge };
}

export const judgeFailed = (cfg: CheckConfig, e: unknown) => res(cfg, false, `judge failed: ${(e as Error).message}`, { source: 'ai-judge' });
