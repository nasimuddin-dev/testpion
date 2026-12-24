import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEngineContext, EnvSecretStore, lintTestFile, loadTestsFromFile, runTests, WorkspaceManager, type TestCase, type TestResult, type WorkspaceStore } from '../../packages/core/src/index.js';
import { WebhookHub, webhookSignatureProblem } from '../../packages/core/src/samplers/webhook.js';

let dir: string;
let store: WorkspaceStore;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tp-hook-'));
  store = new WorkspaceManager(join(dir, 'home')).create('Hooks');
});
afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function read(yaml: string): Promise<TestCase[]> {
  const file = join(dir, `t${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, yaml);
  const tests: TestCase[] = [];
  for await (const t of loadTestsFromFile(file)) tests.push(t);
  return tests;
}

/** Runs a flow; its context is closed after it, as the app and the command line do. */
async function flow(yaml: string, vars: Record<string, string> = {}): Promise<TestResult[]> {
  const ctx = createEngineContext({ store, secrets: new EnvSecretStore({}) });
  for (const [k, v] of Object.entries(vars)) ctx.vars.set(k, v, 'runtime');
  const results: TestResult[] = [];
  try {
    await runTests({ name: 'hooks', tests: await read(yaml), traceMode: 'none', services: ctx.services, concurrency: 4, onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)) });
  } finally {
    await ctx.dispose();
  }
  return results;
}
const by = (r: TestResult[], id: string) => r.find((x) => x.id === id || x.name === id)!;

const OPEN = `tests:
  - { id: open, name: open, type: webhook, listen: %LISTEN%, extract: { callbackUrl: $.url } }
`;
const CALL = (id: string, body: string, extra = '') => `  - { id: ${id}, name: ${id}, type: http, method: POST, url: "{{callbackUrl}}?from=test", dependsOn: [open], headers: { content-type: application/json${extra} }, body: '${body}', assertions: [{ type: status, expected: 200 }] }
`;

describe('webhook steps', () => {
  it('open an address, get the call that matches, and read its fields; the lint knows the keys', async () => {
    const yaml =
      OPEN.replace('%LISTEN%', '{ respond: { status: 200, body: { received: true } } }') +
      CALL('other', '{"type":"ping"}') +
      CALL('pay', '{"type":"payment.succeeded","data":{"id":"p_7"}}') +
      `  - { id: wait, name: wait, type: webhook, url: "{{callbackUrl}}", dependsOn: [open], where: { method: POST, query: { from: test }, json: { type: payment.succeeded } }, timeoutMs: 5000, extract: { paymentId: $.call.json.data.id } }
  - { id: use, name: use, type: assert, dependsOn: [wait], subject: variables, assertions: [{ type: equals, path: $.paymentId, expected: p_7 }] }
`;
    expect(lintTestFile(yaml).filter((p) => p.severity === 'error' || /unknown key/i.test(p.message))).toEqual([]);
    const r = await flow(yaml);
    expect(r.map((x) => [x.id, x.status, x.error?.message])).toEqual(expect.arrayContaining([['wait', 'passed', undefined], ['use', 'passed', undefined], ['pay', 'passed', undefined]]));
  });

  it('no call: says how many came that do not match, before the time limit; an address nobody opened is explained', async () => {
    const r = await flow(
      OPEN.replace('%LISTEN%', 'true') +
        CALL('other', '{"type":"ping"}') +
        `  - { id: wait, name: wait, type: webhook, url: "{{callbackUrl}}", dependsOn: [other], where: { json: { type: paid } }, timeoutMs: 600 }
  - { id: nowhere, name: nowhere, type: webhook, url: "http://127.0.0.1:1/x" }
`,
    );
    expect(by(r, 'wait').error).toMatchObject({ kind: 'TimeoutError', message: expect.stringMatching(/^No call came/), why: expect.stringMatching(/1 other call/) });
    expect(by(r, 'nowhere').error?.message).toMatch(/No step of this run opened/);
  });

  it('calls: 0 fails when one comes; forMs takes everything of that time; a call is given once', async () => {
    const r = await flow(
      OPEN.replace('%LISTEN%', 'true') +
        CALL('a', '{"n":1}') +
        CALL('b', '{"n":2}').replace('dependsOn: [open]', 'dependsOn: [a]') +
        `  - { id: all, name: all, type: webhook, url: "{{callbackUrl}}", dependsOn: [a, b], forMs: 200, assertions: [{ type: equals, path: "$.calls[1].json.n", expected: 2 }] }
  - { id: none, name: none, type: webhook, url: "{{callbackUrl}}", dependsOn: [all], calls: 0, forMs: 150 }
  - { id: c, name: c, type: http, method: GET, url: "{{callbackUrl}}", dependsOn: [none] }
  - { id: some, name: some, type: webhook, url: "{{callbackUrl}}", dependsOn: [c], calls: 0, forMs: 150 }
`,
    );
    expect([by(r, 'all').status, by(r, 'none').status, by(r, 'some').status]).toEqual(['passed', 'passed', 'failed']);
  });

  it('a wrong signature fails the step; the secret is not in the results', async () => {
    const secret = 'whsec-very-secret';
    const good = `sha256=${createHmac('sha256', secret).update('{"n":1}').digest('hex')}`;
    const yaml = (sig: string) => OPEN.replace('%LISTEN%', 'true') + CALL('a', '{"n":1}', `, X-Hub-Signature-256: "${sig}"`) + `  - { id: wait, name: wait, type: webhook, url: "{{callbackUrl}}", dependsOn: [a], verify: { scheme: github, secret: "{{hookSecret}}" }, timeoutMs: 3000 }\n`;
    expect(by(await flow(yaml(good), { hookSecret: secret }), 'wait').status).toBe('passed');
    const bad = by(await flow(yaml('sha256=00'), { hookSecret: secret }), 'wait');
    expect(bad.status).toBe('failed');
    expect(JSON.stringify(bad)).toMatch(/not the signature of this body/);
    expect(JSON.stringify(bad)).not.toContain(secret);
  });

  it('knows the signatures of Stripe, Slack, Standard Webhooks and a header of your own, and refuses an old call', () => {
    const raw = Buffer.from('{"a":1}');
    const now = 1_800_000_000_000;
    const t = String(now / 1000);
    const hex = (key: string | Buffer, text: string) => createHmac('sha256', key).update(text).digest('hex');
    const check = (headers: Record<string, string>, v: object, at = now) => webhookSignatureProblem({ headers, raw }, { secret: 'k', ...v } as never, at);
    const stripe = { 'stripe-signature': `t=${t},v1=bad,v1=${hex('k', `${t}.{"a":1}`)}` };
    expect(check(stripe, { scheme: 'stripe' })).toBeUndefined();
    expect(check(stripe, { scheme: 'stripe' }, now + 400_000)).toMatch(/400 s from now/);
    expect(check(stripe, { scheme: 'stripe', toleranceSec: 0 }, now + 400_000)).toBeUndefined();
    expect(check(stripe, { scheme: 'stripe', secret: 'other' })).toMatch(/not the signature/);
    expect(check({ 'x-slack-request-timestamp': t, 'x-slack-signature': `v0=${hex('k', `v0:${t}:{"a":1}`)}` }, { scheme: 'slack' })).toBeUndefined();
    const key = Buffer.from('a-key-of-32-bytes-for-the-test!!');
    const std = createHmac('sha256', key).update(`msg_1.${t}.{"a":1}`).digest('base64');
    expect(check({ 'webhook-id': 'msg_1', 'webhook-timestamp': t, 'webhook-signature': `v1,wrong v1,${std}` }, { scheme: 'standard', secret: `whsec_${key.toString('base64')}` })).toBeUndefined();
    expect(check({ 'x-sig': `H ${createHmac('sha512', 'k').update(raw).digest('base64')}` }, { scheme: 'hmac', header: 'X-Sig', algorithm: 'sha512', encoding: 'base64', prefix: 'H ' })).toBeUndefined();
    expect(check({}, { scheme: 'hmac' })).toMatch(/no x-signature header/);
  });

  it('a run that opens more addresses than are kept lets go of the oldest one nobody waits for', async () => {
    const hub = new WebhookHub(3);
    try {
      const urls = [];
      for (let i = 0; i < 5; i++) urls.push((await hub.open({})).url);
      expect(urls.map((u) => !!hub.at(u))).toEqual([false, false, true, true, true]);
      expect((await fetch(urls[0]!)).status).toBe(404);
      expect((await fetch(urls[4]!)).status).toBe(200);
      expect(new Set(urls.map((u) => new URL(u).port)).size).toBe(1);
    } finally {
      await hub.close();
    }
  });

  it('a step is written one way: what is wrong is said when the file is read', () => {
    const step = (s: string) => read(`tests:\n  - { name: w, type: webhook, ${s} }\n`);
    return Promise.all([
      expect(step('listen: true, url: x')).rejects.toThrow(/two steps/),
      expect(step('timeoutMs: 5')).rejects.toThrow(/needs listen: true/),
      expect(step('url: x, calls: 0')).rejects.toThrow(/needs forMs/),
      expect(step('url: x, verify: { scheme: paypal, secret: s }')).rejects.toThrow(/verify.scheme/),
      expect(step('listen: { prot: 1 }')).rejects.toThrow(/not prot/),
    ]);
  });
});
