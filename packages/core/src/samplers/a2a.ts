/**
 * The a2a step: talk to an agent that speaks A2A (protocols/a2a/client.ts).
 *
 *   - name: Ask for a slot
 *     type: a2a
 *     url: "{{agentUrl}}"                    # the agent (its card is read from /.well-known/agent-card.json), or the card itself
 *     message: Is there a slot on Friday?    # or parts: [{ text }, { data }, { url, mediaType }]; without either only the card is read
 *     headers: { Authorization: "Bearer {{token}}" }
 *     assertions: [{ type: contains, expected: Friday }]
 *     extract: { contextId: $.contextId, taskId: $.taskId }
 *   - name: Take it
 *     type: a2a
 *     url: "{{agentUrl}}"
 *     message: Yes, please
 *     contextId: "{{contextId}}"
 *     state: completed
 *
 * The checks see `{ state, text, contextId, taskId, artifacts, message, agent }`, and the text as the body's text. A task that ends as
 * failed, rejected or canceled, or that waits for a sign-in, fails the step, unless `state` names that state.
 */
import { ApsError } from '../errors.js';
import type { CheckResult, TestBase } from '../model/types.js';
import { A2aClient, a2aCardUrl, type A2aPart } from '../protocols/a2a/client.js';
import type { Sampler } from '../runner/samplers.js';

const STATES = ['completed', 'input-required', 'auth-required', 'failed', 'rejected', 'canceled'];
export interface A2aTest extends Omit<TestBase, 'type'> {
  type: 'a2a';
  url: string;
  message?: string;
  parts?: A2aPart[];
  contextId?: string;
  taskId?: string;
  state?: string;
  stream?: boolean;
  headers?: Record<string, string>;
  trustInterface?: boolean;
}

export const a2aSampler: Sampler<A2aTest & TestBase> = {
  type: 'a2a',
  summary: 'a2a (a message to an agent that speaks Agent2Agent, or its card)',
  read(raw, where) {
    if (typeof raw.url !== 'string' || !raw.url.trim()) throw new ApsError('ConfigurationError', `An a2a step needs url: the agent's address ${where}`);
    if (raw.message !== undefined && raw.parts !== undefined) throw new ApsError('ConfigurationError', `An a2a step has message or parts, not both ${where}`);
    if (raw.message !== undefined && raw.message !== null && typeof raw.message === 'object')
      throw new ApsError('ConfigurationError', `message: is a text; data goes in parts: [{ data: … }] ${where}`);
    if (
      raw.parts !== undefined &&
      (!Array.isArray(raw.parts) ||
        !raw.parts.length ||
        raw.parts.some((p) => !p || typeof p !== 'object' || !['text', 'data', 'url', 'raw'].some((k) => (p as Record<string, unknown>)[k] !== undefined)))
    )
      throw new ApsError('ConfigurationError', `parts: is a list of { text }, { data }, { url, mediaType } or { raw (base64), mediaType } ${where}`);
    if (raw.state !== undefined && !STATES.includes(String(raw.state))) throw new ApsError('ConfigurationError', `state: is one of ${STATES.join(', ')}, not "${String(raw.state)}" ${where}`);
    if (raw.headers !== undefined && (!raw.headers || typeof raw.headers !== 'object' || Array.isArray(raw.headers)))
      throw new ApsError('ConfigurationError', `headers: is a map of names and values ${where}`);
    const text = (k: string) => (raw[k] !== undefined && raw[k] !== null ? { [k]: String(raw[k]) } : {});
    return {
      url: raw.url.trim(),
      ...text('message'),
      ...(raw.parts ? { parts: raw.parts } : {}),
      ...text('contextId'),
      ...text('taskId'),
      ...text('state'),
      ...(raw.stream !== undefined ? { stream: raw.stream === true } : {}),
      ...(raw.headers ? { headers: Object.fromEntries(Object.entries(raw.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)])) } : {}),
      ...(raw.trustInterface === true ? { trustInterface: true } : {}),
    };
  },
  async run(test, scope, svc, span, signal) {
    const url = scope.resolve(test.url);
    const s = span.child(`a2a ${svc.redactor.redactUrl(url)}`, 'internal', { attributes: { url: svc.redactor.redactUrl(url) } });
    try {
      let t0 = performance.now();
      const client = await A2aClient.open(url, {
        headers: Object.fromEntries(Object.entries(test.headers ?? {}).map(([k, v]) => [k, scope.resolve(v)])),
        trustInterface: test.trustInterface,
        signal,
        timeoutMs: test.timeoutMs ?? svc.defaultTimeoutMs,
        redactor: svc.redactor,
      });
      const { agent } = client;
      const about = { name: agent.name, version: agent.version, protocol: agent.protocol, binding: agent.binding, url: agent.url, streaming: agent.streaming, skills: agent.skills };
      const parts = test.parts ? (scope.resolveDeep(test.parts) as A2aPart[]) : test.message !== undefined ? [{ text: scope.resolve(test.message) }] : undefined;
      // (an id that was not there to extract is no id)
      const id = (v: string | undefined) => (v ? scope.resolve(v).trim() || undefined : undefined);
      // (the time is the agent's answer, not the reading of its card)
      if (parts) t0 = performance.now();
      const r = parts ? await client.send({ parts, contextId: id(test.contextId), taskId: id(test.taskId), stream: test.stream }) : undefined;
      const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
      const body = r ? { ...r, agent: about } : { agent: about, card: agent.card, problems: agent.problems };
      const text = r ? r.text : JSON.stringify(agent.card, null, 2);
      const checks: CheckResult[] = [];
      const bad = r?.state && ['failed', 'rejected', 'canceled', 'auth-required'].includes(r.state);
      if (r && (test.state ? (r.state ?? 'completed') !== test.state : bad))
        checks.push({
          type: 'state',
          name: test.state ? `state is ${test.state}` : 'the task did not fail',
          passed: false,
          source: 'deterministic',
          message: `The task is ${r.state ?? 'completed'}${r.text ? `: ${svc.redactor.redactString(r.text).slice(0, 300)}` : ''}`,
        });
      const output = svc.redactor.redactString(text.slice(0, 20_000));
      s.end({ status: checks.length ? 'error' : 'ok', output });
      return {
        ctx: { status: 200, body, text, latencyMs },
        input: `${agent.name} · ${parts ? svc.redactor.redactString(parts.map((p) => p.text ?? '[data]').join('\n')).slice(0, 2000) : 'card'}`,
        output,
        metadata: {
          agent: agent.name,
          protocol: agent.protocol,
          binding: agent.binding,
          ...(r?.state ? { state: r.state } : {}),
          ...(r?.taskId ? { taskId: r.taskId } : {}),
          ...(r?.events ? { events: r.events } : {}),
        },
        ...(checks.length ? { checks } : {}),
      };
    } catch (e) {
      s.fail(e);
      throw e;
    }
  },
  // (what an agent does with a message is not known: it may book, order, delete)
  production: (test) => ({ action: `message to an agent by "${test.name}"`, changesData: test.message !== undefined || test.parts !== undefined }),
  targets(test, resolve) {
    try {
      return [a2aCardUrl(resolve(test.url))];
    } catch {
      return [];
    }
  },
};
