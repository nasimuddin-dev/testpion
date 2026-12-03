import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { classicStages, formatStages, loadProfile, parseDurationSec, parseStages, parseThinkTime, presetStages, runLoadTest, thinkSampler } from '../../packages/core/src/index.js';

describe('the shape of a load test: stages', () => {
  it('moves through the stages in a straight line, or at once for a step', () => {
    const p = loadProfile([{ durationSec: 10, target: 20 }, { durationSec: 20, target: 20 }, { durationSec: 10, target: 0 }]);
    expect([p.totalSec, p.peak]).toEqual([40, 20]);
    expect([0, 5, 10, 25, 35, 40, 99].map((t) => p.at(t))).toEqual([0, 10, 20, 20, 10, 0, 0]);
    const steps = loadProfile([{ durationSec: 5, target: 10, mode: 'step' }, { durationSec: 5, target: 30, mode: 'step' }]);
    expect([0, 4.9, 5, 9].map((t) => steps.at(t))).toEqual([10, 10, 30, 30]);
  });

  it('refuses stages that cannot run, saying which', () => {
    expect(() => loadProfile([])).toThrow(/at least one stage/);
    expect(() => loadProfile([{ durationSec: 0, target: 5 }])).toThrow(/Stage 1: its duration/);
    expect(() => loadProfile([{ durationSec: 5, target: 5 }, { durationSec: 5, target: -1 }])).toThrow(/Stage 2: its target/);
    expect(() => loadProfile([{ durationSec: 5, target: 0 }])).toThrow(/would send nothing/);
  });

  it('reads and writes stages as text', () => {
    const stages = parseStages('30s:50, 2m:50, 10s:0');
    expect(stages).toEqual([{ durationSec: 30, target: 50 }, { durationSec: 120, target: 50 }, { durationSec: 10, target: 0 }]);
    expect(formatStages(stages)).toBe('30s:50, 2m:50, 10s:0');
    expect(parseStages('1m:10!\n1m:20!')).toEqual([{ durationSec: 60, target: 10, mode: 'step' }, { durationSec: 60, target: 20, mode: 'step' }]);
    expect(formatStages(parseStages('1h:5!'))).toBe('1h:5!');
    expect(() => parseStages('fast:10')).toThrow(/not a duration/);
    expect(() => parseStages('10s')).toThrow(/not a stage/);
    expect([parseDurationSec('500ms'), parseDurationSec('90'), parseDurationSec('1.5m')]).toEqual([0.5, 90, 90]);
  });

  it('the classic settings are three stages; the presets keep the peak and about the duration', () => {
    expect(classicStages(10, 15, 3, 2)).toEqual([{ durationSec: 3, target: 10 }, { durationSec: 10, target: 10, mode: 'ramp' }, { durationSec: 2, target: 0 }]);
    expect(classicStages(10, 15)).toEqual([{ durationSec: 15, target: 10, mode: 'step' }]);
    for (const preset of ['ramp', 'steps', 'spike', 'soak'] as const) {
      const p = loadProfile(presetStages(preset, 40, 100));
      expect(p.peak).toBe(40);
      expect(p.totalSec).toBe(100);
    }
    // whole seconds per stage, and still the time that was asked
    for (const preset of ['ramp', 'steps', 'spike', 'soak', 'stress'] as const) for (const d of [7, 15, 33]) expect(loadProfile(presetStages(preset, 10, d)).totalSec, `${preset} ${d}`).toBe(d);
    expect(loadProfile(presetStages('stress', 40, 100)).peak).toBe(120);
    expect(presetStages('steps', 50, 100).slice(0, 5).map((s) => s.target)).toEqual([10, 20, 30, 40, 50]);
  });
});

describe('think time', () => {
  it('reads fixed and random pauses', () => {
    expect(parseThinkTime('500')).toBe(500);
    expect(parseThinkTime(undefined)).toBeUndefined();
    expect(parseThinkTime('0')).toBeUndefined();
    expect(parseThinkTime('500±200')).toEqual({ kind: 'uniform', ms: 500, spreadMs: 200 });
    expect(parseThinkTime('500+-200')).toEqual({ kind: 'uniform', ms: 500, spreadMs: 200 });
    expect(parseThinkTime('uniform:300-700')).toEqual({ kind: 'uniform', ms: 500, spreadMs: 200 });
    expect(parseThinkTime('gaussian:500/100')).toEqual({ kind: 'gaussian', ms: 500, spreadMs: 100 });
    expect(parseThinkTime('poisson:500')).toEqual({ kind: 'poisson', ms: 500 });
    expect(() => parseThinkTime('soon')).toThrow(/not a think time/);
  });

  it('draws pauses with the asked mean and range', () => {
    let seed = 42;
    const random = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
    const mean = (f: () => number) => Array.from({ length: 20_000 }, f).reduce((a, b) => a + b, 0) / 20_000;
    expect(thinkSampler(undefined)()).toBe(0);
    expect(thinkSampler(250)()).toBe(250);
    const uniform = thinkSampler({ kind: 'uniform', ms: 500, spreadMs: 200 }, random);
    const u = Array.from({ length: 5000 }, uniform);
    expect(Math.min(...u)).toBeGreaterThanOrEqual(300);
    expect(Math.max(...u)).toBeLessThanOrEqual(700);
    expect(mean(uniform)).toBeGreaterThan(490);
    expect(mean(uniform)).toBeLessThan(510);
    const gauss = mean(thinkSampler({ kind: 'gaussian', ms: 500, spreadMs: 100 }, random));
    expect(Math.abs(gauss - 500)).toBeLessThan(5);
    const poisson = mean(thinkSampler({ kind: 'poisson', ms: 500 }, random));
    expect(Math.abs(poisson - 500)).toBeLessThan(15);
  });
});

describe('a load test with a plan', () => {
  let server: Server;
  let url: string;
  let delay = 0;
  let fail = false;
  beforeAll(async () => {
    server = createServer((req, res) => setTimeout(() => res.writeHead(fail || req.url === '/bad' ? 500 : 200).end('ok'), delay));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));
  const http = (path = '/ok') => ({ kind: 'http' as const, request: { method: 'GET', url: url + path } });

  it('users: runs for the sum of the stages and reports the plan', async () => {
    const t0 = performance.now();
    const snap = await runLoadTest({ target: http(), virtualUsers: 1, durationSec: 99, stages: [{ durationSec: 0.4, target: 4 }, { durationSec: 0.4, target: 0 }] }, {});
    expect(performance.now() - t0).toBeLessThan(2500);
    expect(snap.requests).toBeGreaterThan(10);
    expect(snap.model).toBe('users');
    expect(snap.stages).toHaveLength(2);
    expect(snap.stopped).toBeUndefined();
  });

  it('arrivals: starts iterations at the asked rate whatever the latency', async () => {
    delay = 40;
    const snap = await runLoadTest({ target: http(), virtualUsers: 1, durationSec: 1, model: 'arrivals', stages: [{ durationSec: 1, target: 100, mode: 'step' }] }, {});
    delay = 0;
    // a closed model with one user and 40 ms answers would send 25; the open model sends about 100
    expect(snap.requests).toBeGreaterThan(70);
    expect(snap.requests).toBeLessThanOrEqual(101);
    expect(snap.dropped).toBe(0);
    expect(snap.model).toBe('arrivals');
  });

  it('arrivals: an iteration that finds every user busy is dropped and counted', async () => {
    delay = 300;
    const snap = await runLoadTest({ target: http(), virtualUsers: 1, durationSec: 1, model: 'arrivals', maxUsers: 5, stages: [{ durationSec: 0.6, target: 100, mode: 'step' }] }, {});
    delay = 0;
    expect(snap.dropped).toBeGreaterThan(30);
    expect(snap.requests).toBeLessThanOrEqual(15);
  });

  it('arrivals need stages; the cap on users counts the plan', async () => {
    await expect(runLoadTest({ target: http(), virtualUsers: 5, durationSec: 1, model: 'arrivals' }, {})).rejects.toThrow(/arrivals model needs stages/);
    await expect(runLoadTest({ target: http(), virtualUsers: 1, durationSec: 1, maxVirtualUsers: 10, stages: [{ durationSec: 1, target: 50 }] }, {})).rejects.toThrow(/Virtual users \(50\) exceed/);
    // arrivals: the users are capped at the maximum by default; asking for more is refused
    await expect(runLoadTest({ target: http(), virtualUsers: 1, durationSec: 1, maxVirtualUsers: 10, model: 'arrivals', maxUsers: 50, stages: [{ durationSec: 1, target: 5 }] }, {})).rejects.toThrow(/Virtual users \(50\) exceed/);
    expect((await runLoadTest({ target: http(), virtualUsers: 1, durationSec: 1, maxVirtualUsers: 10, model: 'arrivals', stages: [{ durationSec: 0.2, target: 5, mode: 'step' }] }, {})).model).toBe('arrivals');
  });

  it('stop rules: iterations per user, iterations in all', async () => {
    const perUser = await runLoadTest({ target: http(), virtualUsers: 3, durationSec: 20, iterationsPerUser: 4 }, {});
    expect(perUser.requests).toBe(12);
    expect(perUser.stopped).toEqual({ reason: 'iterations' });
    const inAll = await runLoadTest({ target: http(), virtualUsers: 3, durationSec: 20, maxIterations: 10 }, {});
    expect(inAll.requests).toBe(10);
  });

  it('pacing: an iteration takes at least that long', async () => {
    const snap = await runLoadTest({ target: http(), virtualUsers: 1, durationSec: 0.55, pacingMs: 100 }, {});
    expect(snap.requests).toBeGreaterThanOrEqual(4);
    expect(snap.requests).toBeLessThanOrEqual(7);
  });

  it('on error: stop the user, or stop the test', async () => {
    const user = await runLoadTest({ target: http('/bad'), virtualUsers: 3, durationSec: 20, onError: 'stopUser' }, {});
    expect(user.requests).toBe(3);
    const test = await runLoadTest({ target: http('/bad'), virtualUsers: 1, durationSec: 20, onError: 'stopTest' }, {});
    expect(test.requests).toBe(1);
    expect(test.stopped).toEqual({ reason: 'error' });
  });

  it('a lost rule stops the test early and says which', async () => {
    fail = true;
    const t0 = performance.now();
    const snap = await runLoadTest({ target: http(), virtualUsers: 2, durationSec: 30, abortOn: ['errors<10%'], abortGraceSec: 1 }, {});
    fail = false;
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(snap.stopped).toEqual({ reason: 'threshold', rule: 'errors<10%' });
    await expect(runLoadTest({ target: http(), virtualUsers: 1, durationSec: 1, abortOn: ['p95<<5'] }, {})).rejects.toThrow();
  });
});
