/**
 * The rules every text obeys on its way from a check to a model, for the calls that are not the AI task runner's (which has
 * its own: ai/tasks/run.ts): the embeddings of the semantic checks and of the embedding map, and the single-prompt judge of
 * `llm-judge` and the older RAG checks. One place, so no path forgets a rule:
 *
 *  - "Local only" refuses a provider that is not on this computer, before anything is sent;
 *  - a provider that is not on this computer reads the text only at the privacy level "Full (redacted)";
 *  - the text is redacted first: known secret values and sensitive names by the Redactor, then credentials and (unless
 *    switched off) personal data by their shape;
 *  - every call is a row of the usage ledger;
 *  - where the AI settings are not known (a caller that passed none), only a model on this computer is used: a rule that
 *    cannot be checked is not assumed to be off.
 *
 * The offline mock provider is "on this computer": it works without any setting.
 */
import { sha256Hex } from '../util/hash.js';
import { staysOnThisComputer } from '@testpion/shared';
import { ApsError } from '../errors.js';
import { aiLocalOnly, aiPrivacyOf, assertLocalAllowed, type AiSettingsSource } from '../ai/ai-settings.js';
import type { ProviderRegistry } from '../ai/index.js';
import type { ProviderConfig } from '../model/types.js';
import type { AiSurface } from '../storage/ai-usage.js';
import type { WorkspaceStore } from '../storage/workspace.js';
import { shortId } from '../util/ids.js';
import { maskSensitiveText, type Redactor } from '../util/redact.js';

/** What the guard reads: the AI settings, the redactor and the ledger of the host (the judge host's `deps` have this shape). */
export interface AiGuard {
  settings?: AiSettingsSource;
  env?: Record<string, string | undefined>;
  redactor?: Redactor;
  store?: Pick<WorkspaceStore, 'meta'>;
  surface?: AiSurface;
}

/** The guard of a check: the judge host the engine gave the run carries the settings, the redactor and the store. */
export const guardOfServices = (services?: { ragJudge?: { deps: AiGuard } }): AiGuard | undefined => services?.ragJudge?.deps;

/** Refuses, before anything is sent, a model the AI settings do not let this text reach. `what` starts the sentence ("The embedding model"). */
export function assertModelMayRead(guard: AiGuard | undefined, config: ProviderConfig, what: string): void {
  const local = staysOnThisComputer(config);
  if (!guard?.settings) {
    if (local) return;
    throw new ApsError('ConfigurationError', `${what} ${config.name} is not on this computer, and the AI settings are not available here to allow it`, {
      why: 'Local only and the privacy level decide whether text may leave this computer; this call was made without them, so only a model on this computer is used. Nothing was sent.',
      suggestions: [
        'Use a model on this computer (Ollama or LM Studio on 127.0.0.1, or the mock provider for an offline test).',
        'Run it from a workspace (the app, `testpion run`, the MCP server), where the AI settings apply.',
      ],
    });
  }
  assertLocalAllowed(config, aiLocalOnly(guard.settings, guard.env));
  if (local) return;
  const privacy = aiPrivacyOf(guard.settings);
  if (privacy !== 'full')
    throw new ApsError('ConfigurationError', `${what} ${config.name} would read the text itself, and the AI privacy level is "${privacy}"`, {
      why: 'At this privacy level the content of requests, answers and documents does not leave this computer. Nothing was sent.',
      suggestions: ['Settings ▸ AI Assistant ▸ Privacy ▸ Full (redacted), or use a model on this computer.'],
    });
}

/** The text as a model may read it: secrets and (unless switched off) personal data masked. Without a guard the text is unchanged (only a local model reads it then). */
export function outboundText(guard: AiGuard | undefined, s: string): string {
  if (!guard?.redactor) return s;
  return maskSensitiveText(guard.redactor.redactString(s), { pii: guard.settings?.ai?.maskPersonalData !== false });
}

/** One row of the usage ledger; never fails the call. */
export function noteAiCall(guard: AiGuard | undefined, c: { task: string; provider: string; model: string; ms: number; outcome: 'ok' | 'error'; inputTokens?: number; outputTokens?: number }): void {
  try {
    guard?.store?.meta.addAiCall({
      id: `${shortId('aic-')}g`,
      at: new Date().toISOString(),
      surface: guard.surface ?? 'cli',
      task: c.task,
      provider: c.provider,
      model: c.model,
      inputTokens: c.inputTokens ?? 0,
      outputTokens: c.outputTokens ?? 0,
      ms: c.ms,
      outcome: c.outcome,
      calls: 1,
    });
  } catch {
    /* the ledger must never fail a call */
  }
}

/** About four characters a token: what an embedding call is counted as in the ledger (providers do not report it). */
const roughTokens = (texts: readonly string[]) => Math.ceil(texts.reduce((n, t) => n + t.length, 0) / 4);

/**
 * Vectors already asked for while the program runs, by model and text: the same reference answer or passage is compared by
 * several metrics and again in the next run. In memory only (vectors tell about their text), the oldest leave first.
 */
const embedded = new Map<string, number[]>(); // bounded: MAX_EMBEDDED vectors, by provider settings, model and text hash
const MAX_EMBEDDED = 5_000;
function remember(key: string, vector: number[]): void {
  embedded.delete(key);
  embedded.set(key, vector);
  if (embedded.size > MAX_EMBEDDED) embedded.delete(embedded.keys().next().value!);
}
/** For tests. */
export const forgetEmbeddings = (): void => embedded.clear();

/**
 * The one way a check embeds text: the provider is checked against the AI settings, the texts are redacted, the call is in
 * the ledger. Throws an ApsError that says what to change. `embedder` names the model for the result.
 */
export async function guardedEmbed(o: {
  providers: ProviderRegistry;
  provider: string;
  model?: string;
  texts: string[];
  guard?: AiGuard;
  /** The ledger's task name (`check:similarity`, `rag:embed` …). */
  task: string;
  signal?: AbortSignal;
}): Promise<{ vectors: number[][]; embedder: string }> {
  // Local only is checked on the provider's settings before its key is looked up (a cloud provider is refused for leaving this computer first)
  const configured = o.providers.find(o.provider);
  if (configured) assertModelMayRead(o.guard, configured, 'The embedding model of');
  const p = o.providers.get(o.provider);
  assertModelMayRead(o.guard, p.config, 'The embedding model of');
  if (!p.embed) throw new ApsError('ConfigurationError', `The provider ${p.config.name} cannot embed text`, { suggestions: ['Name a provider that embeds (a local Ollama model, for one).'] });
  const embedder = `${p.config.name}${o.model ? `/${o.model}` : ''}`;
  const texts = o.texts.map((t) => outboundText(o.guard, t));
  // (the redacted text is what a vector is of, and the settings say which server answered)
  const base = sha256Hex(JSON.stringify([p.config, o.model]));
  const keys = texts.map((t) => `${base}:${sha256Hex(t)}`);
  const ask = [...new Map(keys.map((k, i) => [k, texts[i]!])).entries()].filter(([k]) => !embedded.has(k));
  const known = new Map(keys.flatMap((k) => (embedded.has(k) ? [[k, embedded.get(k)!] as const] : [])));
  for (const [k, v] of known) remember(k, v);
  if (!ask.length) return { vectors: keys.map((k) => known.get(k)!), embedder };
  const t0 = Date.now();
  try {
    const vectors = await p.embed(
      ask.map(([, t]) => t),
      o.model,
      o.signal,
    );
    if (!Array.isArray(vectors) || vectors.length !== ask.length)
      throw new ApsError('ProtocolError', `The embedding model ${embedder} returned ${Array.isArray(vectors) ? vectors.length : 'no'} vectors for ${ask.length} texts`);
    // an answer without its numbers would be kept, and every later comparison would say 0
    const bad = vectors.filter((v) => !Array.isArray(v) || !v.length || !v.every(Number.isFinite)).length;
    if (bad) throw new ApsError('ProtocolError', `The embedding model ${embedder} returned no usable vector for ${bad} of ${ask.length} texts`, { suggestions: ['Run it again. If it stays, check that this model embeds text.'] });
    noteAiCall(o.guard, { task: o.task, provider: p.config.name, model: o.model ?? '', ms: Date.now() - t0, outcome: 'ok', inputTokens: roughTokens(ask.map(([, t]) => t)) });
    ask.forEach(([k], i) => {
      known.set(k, vectors[i]!);
      remember(k, vectors[i]!);
    });
    return { vectors: keys.map((k) => known.get(k)!), embedder };
  } catch (e) {
    noteAiCall(o.guard, { task: o.task, provider: p.config.name, model: o.model ?? '', ms: Date.now() - t0, outcome: 'error' });
    throw e;
  }
}
