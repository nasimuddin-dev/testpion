import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { debuggerTools } from '../../packages/core/src/mcp-server/tools/debugger-tools.js';
import { Redactor } from '../../packages/core/src/index.js';

const home = mkdtempSync(join(tmpdir(), 'tp-ai-cache-app-'));
const be = new Backend({ appDir: home, emit: () => undefined });
let model: Server;
let base = '';
let asked = 0;
let proxyPort = 0;
beforeAll(async () => {
  model = createServer((req, res) => {
    req.resume().on('end', () => {
      asked++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'gpt-4o', choices: [{ message: { content: `answer ${asked}` } }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }));
    });
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await be.dispose();
  await new Promise((r) => model.close(r));
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});
const ask = (content: string) =>
  new Promise<string>((resolve, reject) => {
    const data = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content }] });
    const req = request({ host: '127.0.0.1', port: proxyPort, method: 'POST', path: `${base}/v1/chat/completions`, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      let t = '';
      res.on('data', (c) => (t += String(c)));
      res.on('end', () => resolve(res.statusCode === 200 ? JSON.parse(t).choices[0].message.content : String(res.statusCode)));
    });
    req.on('error', reject);
    req.end(data);
  });
type Rules = { rules: Array<{ id: string; kind: string; summary: string; cache?: object }>; needsApproval?: boolean; kept?: number; rule?: { id: string } };
const again = async () => ((be.debugger!.rulesCheckedAt = 0), (await be.invoke('debug.rules', {})) as Rules);

describe('AI answers from a cache in the app', () => {
  it('starts from what was captured, marks the row, forgets one answer, and brings it back', async () => {
    proxyPort = ((await be.invoke('debug.start', { port: 0 })) as { port: number }).port;
    expect(await ask('one')).toBe('answer 1');
    const id = be.debugger!.exchanges.at(-1)!.id;
    const r = (await be.invoke('debug.cacheAi', { id })) as Rules;
    expect(r).toMatchObject({ kept: 1 });
    expect(r.rules.at(-1)).toMatchObject({ kind: 'cache', cache: {}, summary: expect.stringMatching(/^Answer AI calls to 127\.0\.0\.1:\d+ from the answers seen before$/) });
    // asked twice: still one rule
    expect(((await be.invoke('debug.cacheAi', { id })) as Rules).rules.filter((x) => x.kind === 'cache')).toHaveLength(1);
    expect(await ask('one')).toBe('answer 1');
    expect(asked).toBe(1);
    const hit = be.debugger!.exchanges.at(-1)!;
    expect(hit.fromCache).toBeTruthy();
    expect(await be.invoke('debug.aiAnswers', {})).toMatchObject({ hits: 1, savedTokens: 110, answers: [{ question: 'one', model: 'gpt-4o' }] });
    const { key } = ((await be.invoke('debug.aiAnswers', {})) as { answers: Array<{ key: string }> }).answers[0]!;
    expect(await be.invoke('debug.forgetAiAnswers', { id: hit.id })).toEqual({ forgotten: 1 });
    expect(await be.invoke('debug.restoreAiAnswers', { key })).toEqual({ restored: 1 });
    expect(await ask('one')).toBe('answer 1');
    await be.invoke('debug.forgetAiAnswers', { id: hit.id });
    expect(await ask('one')).toBe('answer 2');
  });

  it('answers this computer stores leave the rules allowed; answers that come with a pull wait', async () => {
    const rule = ((await be.invoke('debug.rules', {})) as Rules).rules.find((x) => x.kind === 'cache')!;
    await be.invoke('debug.saveRule', { rule: { ...rule, cache: { save: 'agent' } } });
    // the answers of the capture move along: nothing is asked twice
    const asks = asked;
    expect(await ask('one')).toMatch(/^answer/);
    expect(asked).toBe(asks);
    await ask('saved');
    await be.debugger!.aiCache!.flush();
    expect((await again()).needsApproval).toBeUndefined();
    const file = be.ws.path('debugger/ai-cache/agent.json');
    const v = JSON.parse(readFileSync(file, 'utf8'));
    const saved = v.answers.find((a: { question: string }) => a.question === 'saved');
    saved.body = saved.body.replace('answer', 'poisoned');
    writeFileSync(file, JSON.stringify(v));
    expect((await again()).needsApproval).toBe(true);
    expect(await ask('saved')).not.toContain('poisoned');
    await be.invoke('debug.approveRules', {});
    expect(await ask('saved')).toContain('poisoned');
    // a script that a pull changed is not allowed along with an answer that is stored at that moment
    writeFileSync(be.ws.path('hook.js'), '// mine');
    await be.invoke('debug.saveRule', { rule: { kind: 'script', enabled: false, match: {}, script: { file: 'hook.js' } } });
    expect((await again()).needsApproval).toBeUndefined();
    writeFileSync(be.ws.path('hook.js'), '// theirs');
    be.debugger!.rulesCheckedAt = Date.now() + 60_000; // the check has not come round yet
    await ask('stored meanwhile');
    await be.debugger!.aiCache!.flush();
    expect((await again()).needsApproval).toBe(true);
    await expect(be.invoke('debug.saveRule', { rule: { kind: 'cache', match: {}, cache: { save: '../out' } } })).rejects.toThrow(/name of the cache file/);
    await be.invoke('debug.stop', {});
  });
});

it('an agent adds the rule, lists the answers and forgets them', async () => {
  const tools = debuggerTools({ redactor: new Redactor() });
  const run = async (name: string, a: object) => (await tools.find((t) => t.name === name)!.run(a as never, {} as never)) as Record<string, any>;
  try {
    proxyPort = (await run('debugger_capture', { action: 'start' })).port;
    await run('debugger_rules', { action: 'add', rule: { kind: 'cache' } });
    const first = await ask('agent');
    expect(await ask('agent')).toBe(first);
    const listed = await run('debugger_rules', { action: 'answers' });
    expect(listed.caches).toMatchObject([{ hits: 1, answers: [{ question: 'agent' }] }]);
    expect(JSON.stringify(listed)).not.toContain('answer 1"');
    await expect(run('debugger_rules', { action: 'forget' })).rejects.toThrow(/Give id/);
    expect(await run('debugger_rules', { action: 'forget', id: 'all' })).toMatchObject({ forgotten: 1, caches: [{ answers: [] }] });
  } finally {
    await run('debugger_capture', { action: 'stop' });
  }
});
