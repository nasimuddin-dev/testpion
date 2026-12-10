import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { parse } from 'yaml';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { recordingTools } from '../../packages/core/src/mcp-server/tools/recording-tools.js';
import { tempDir } from '../helpers.js';

// "Keep think times" has two settings in the Create flow dialog and for agents: the pause that starts a new
// transaction and the longest pause kept (the CLI's --gap and --max-think). A recording with known times: a login,
// the cart half a second later, an order after 2.3 s and a logout after a 46.9 s break.
const tmp = tempDir('tp-think-app-');
const be = new Backend({ appDir: join(tmp.dir, 'app'), emit: () => undefined, noMonitors: true });
afterAll(async () => {
  await be.dispose();
  tmp.cleanup();
});

const T0 = Date.parse('2026-12-05T09:00:00Z');
const entry = (ms: number, method: string, path: string, status = 200) => ({
  startedDateTime: new Date(T0 + ms).toISOString(),
  time: 100,
  request: { method, url: `http://shop.test${path}`, httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
  response: {
    status,
    statusText: 'OK',
    httpVersion: 'HTTP/1.1',
    headers: [{ name: 'content-type', value: 'application/json' }],
    cookies: [],
    content: { size: 2, mimeType: 'application/json', text: '{}' },
    redirectURL: '',
    headersSize: -1,
    bodySize: 2,
  },
  cache: {},
  timings: { send: 1, wait: 98, receive: 1 },
});
const har = JSON.stringify({
  log: {
    version: '1.2',
    creator: { name: 't', version: '1' },
    entries: [entry(0, 'POST', '/api/login'), entry(600, 'GET', '/api/cart'), entry(3000, 'POST', '/api/orders', 201), entry(50_000, 'POST', '/api/logout', 204)],
  },
});
const since = '2026-01-01T00:00:00Z';

type Flow = {
  text: string;
  written: boolean;
  file: string;
  transactions?: Array<{ name: string; thinkMs: number; steps: string[] }>;
  delays?: Array<{ id: string; ms: number; before: string }>;
  think?: { gapMs: number; maxThinkMs: number };
  thinkProblems?: { thinkGap?: string; thinkMax?: string };
};
const preview = (p: Record<string, unknown> = {}) => be.invoke('debug.createFlow', { since, name: 'Visit', dryRun: true, thinkTimes: true, ...p }) as Promise<Flow>;
const shape = (r: Flow) => r.transactions!.map((t) => [t.name, t.thinkMs, t.steps.length]);

beforeAll(async () => {
  await be.invoke('debug.openSession', { text: har });
});

describe('debug.createFlow: the settings of Keep think times', () => {
  it('the defaults: a new transaction after 1 s, at most 30 s kept', async () => {
    const r = await preview();
    expect(r.think).toEqual({ gapMs: 1000, maxThinkMs: 30_000 });
    expect(shape(r)).toEqual([
      ['POST /api/login', 0, 2],
      ['POST /api/orders', 2300, 1],
      ['POST /api/logout', 30_000, 1],
    ]);
    expect(r.thinkProblems).toBeUndefined();
    // without the toggle the settings are not read: no transactions, no delays
    const plain = (await be.invoke('debug.createFlow', { since, name: 'Visit', dryRun: true, thinkGap: '200ms', thinkMax: 'soon' })) as Flow;
    expect([plain.transactions, plain.think, plain.thinkProblems]).toEqual([undefined, undefined, undefined]);
    expect(plain.text).not.toContain('type: delay');
  });

  it('another gap changes the transactions', async () => {
    const fine = await preview({ thinkGap: '200ms' });
    expect(fine.think).toEqual({ gapMs: 200, maxThinkMs: 30_000 });
    expect(shape(fine)).toEqual([
      ['POST /api/login', 0, 1],
      ['GET /api/cart', 500, 1],
      ['POST /api/orders', 2300, 1],
      ['POST /api/logout', 30_000, 1],
    ]);
    // a bare number is seconds, as on the command line
    const coarse = await preview({ thinkGap: '5' });
    expect(coarse.think!.gapMs).toBe(5000);
    expect(shape(coarse)).toEqual([
      ['POST /api/login', 0, 3],
      ['POST /api/logout', 30_000, 1],
    ]);
  });

  it('a lower longest pause caps the delays; a higher one keeps the break', async () => {
    const capped = await preview({ thinkMax: '2s' });
    expect(capped.delays!.map((d) => d.ms)).toEqual([2000, 2000]);
    expect(shape(capped).map((t) => t[1])).toEqual([0, 2000, 2000]);
    const whole = await preview({ thinkMax: '2m' });
    expect(whole.delays!.map((d) => d.ms)).toEqual([2300, 46_900]);
    // both together, written: the file has the delay steps and the transactions
    const made = (await be.invoke('debug.createFlow', { since, name: 'Visit', thinkTimes: true, thinkGap: '200ms', thinkMax: '1s' })) as Flow;
    expect(made).toMatchObject({ written: true, file: 'tests/recorded/visit.yaml' });
    const file = parse(be.ws.readTestFile('recorded/visit.yaml')) as { tests: Array<Record<string, any>> };
    expect(file.tests.map((t) => t.load?.transaction ?? t.ms)).toEqual(['POST /api/login', 500, 'GET /api/cart', 1000, 'POST /api/orders', 1000, 'POST /api/logout']);
  });

  it('a setting that is not a duration: the preview says which and uses the default, nothing is written', async () => {
    const r = await preview({ thinkGap: 'soon', thinkMax: '2s' });
    expect(r.thinkProblems).toEqual({ thinkGap: '"soon" is not a duration: write 1s, 500ms or 2m' });
    expect(r.think).toEqual({ gapMs: 1000, maxThinkMs: 2000 });
    expect(shape(r).length).toBe(3);
    expect((await preview({ thinkMax: '-1s' })).thinkProblems).toEqual({ thinkMax: '"-1s" is not a duration: write 1s, 500ms or 2m' });
    // an empty field is the default
    expect((await preview({ thinkGap: ' ', thinkMax: '' })).think).toEqual({ gapMs: 1000, maxThinkMs: 30_000 });
    await expect(be.invoke('debug.createFlow', { since, name: 'Refused', thinkTimes: true, thinkMax: 'soon' })).rejects.toThrow(/"soon" is not a duration/);
    expect(() => be.ws.readTestFile('recorded/refused.yaml')).toThrow();
  });
});

describe('flow_from_exchanges (MCP): think_gap_ms and think_max_ms', () => {
  type Result = { written: boolean; text: string; transactions?: Array<{ name: string; thinkMs: number; steps: string[] }>; delays?: Array<{ ms: number }> };
  const tool = () => recordingTools({ store: be.ws, redactor: be.logger.redactor, session: be.debugger!.exchanges })[0]!;
  const run = async (a: Record<string, unknown>) => (await tool().run({ name: 'Agent visit', dry_run: true, ...a })) as Result;

  it('are in the schema as numbers', () => {
    const props = (tool().inputSchema as { properties: Record<string, unknown> }).properties;
    expect([props.think_times, props.think_gap_ms, props.think_max_ms]).toEqual([{ type: 'boolean' }, { type: 'number' }, { type: 'number' }]);
    expect(tool().description).toMatch(/`think_gap_ms` \(default 1000\).*`think_max_ms` \(default 30000\)/);
  });

  it('change the transactions and cap the delays; either one asks for think times', async () => {
    const usual = await run({ think_times: true });
    expect(usual.transactions!.map((t) => [t.name, t.thinkMs])).toEqual([
      ['POST /api/login', 0],
      ['POST /api/orders', 2300],
      ['POST /api/logout', 30_000],
    ]);
    const fine = await run({ think_times: true, think_gap_ms: 200, think_max_ms: 1000 });
    expect(fine.transactions!.map((t) => [t.name, t.thinkMs])).toEqual([
      ['POST /api/login', 0],
      ['GET /api/cart', 500],
      ['POST /api/orders', 1000],
      ['POST /api/logout', 1000],
    ]);
    // without think_times: a setting means it, unless think_times is false
    expect((await run({ think_max_ms: 120_000 })).delays!.map((d) => d.ms)).toEqual([2300, 46_900]);
    expect((await run({ think_gap_ms: 5000 })).transactions!.length).toBe(2);
    const off = await run({ think_times: false, think_gap_ms: 200 });
    expect([off.transactions, off.text.includes('type: delay')]).toEqual([undefined, false]);
    expect((await run({})).transactions).toBeUndefined();
  });

  it('refuse what is not a number of milliseconds', async () => {
    await expect(run({ think_gap_ms: '2s' })).rejects.toThrow(/think_gap_ms is a number of milliseconds \(0 or more\), not "2s"/);
    await expect(run({ think_times: true, think_max_ms: -5 })).rejects.toThrow(/think_max_ms is a number of milliseconds/);
  });
});
