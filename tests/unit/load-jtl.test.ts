import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateThresholds, importJtl, jtlCsvCells, loadHistory, readJtl } from '../../packages/core/src/index.js';

let dir: string;
const T0 = Date.UTC(2026, 10, 2, 9, 0, 0);
const HEADER = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tp-jtl-'));
  // 10 seconds, 20 samples a second: Home (100 ms) and Pay (300 ms); every 10th Pay fails with a 503
  const lines = [HEADER];
  let n = 0;
  for (let s = 0; s < 10; s++)
    for (let i = 0; i < 20; i++) {
      const pay = i % 2 === 1;
      const fail = pay && ++n % 10 === 0;
      lines.push([T0 + s * 1000 + i * 50, pay ? 300 : 100, pay ? 'Pay' : 'Home', fail ? 503 : 200, fail ? 'Service Unavailable' : 'OK', 'Buyers 1-1', 'text', !fail, fail ? '"Test failed: code expected to equal 200, got ""503"""' : '', 1200, 150, 5, 5, 'http://shop.test/x', pay ? 280 : 90, 0, i === 0 ? 12 : 0].join(','));
    }
  writeFileSync(join(dir, 'run.jtl'), lines.join('\n') + '\n');
  writeFileSync(
    join(dir, 'run.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<testResults version="1.2">\n<httpSample t="120" lt="100" ct="10" ts="${T0}" s="true" lb="Home &amp; search" rc="200" rm="OK" tn="G 1-1" by="900" ng="3" na="3"/>\n<httpSample t="480" lt="400" ts="${T0 + 500}" s="false" lb="Pay" rc="500" rm="Server Error" tn="G 1-2" by="100" ng="3" na="3">\n  <assertionResult><name>x</name></assertionResult>\n</httpSample>\n</testResults>\n`,
  );
  writeFileSync(join(dir, 'bare.jtl'), `${T0},100,Home,200,OK,G 1-1,text,true,,10,10,1,1,http://x,90,0,0\n`);
  writeFileSync(join(dir, 'other.csv'), 'name,price\nshoe,10\n');
  writeFileSync(join(dir, 'multi.jtl'), `${HEADER}\n${T0},100,Home,500,Err,G 1-1,text,false,"first line\nsecond, line",10,10,1,1,http://x,90,0,0\n${T0 + 10},100,Home,200,OK,G 1-1,text,true,,10,10,1,1,http://x,90,0,0\n`);
  mkdirSync(join(dir, 'ws', 'runs', 'load'), { recursive: true });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('a JMeter results file (.jtl)', () => {
  it('CSV cells: quotes, doubled quotes, a cell still open', () => {
    expect(jtlCsvCells('1,a,"b,c","d ""e""",')).toEqual(['1', 'a', 'b,c', 'd "e"', '']);
    expect(jtlCsvCells('1,"open')).toBeUndefined();
    expect(jtlCsvCells('1;2', ';')).toEqual(['1', '2']);
  });

  it('is read as a finished load test: totals, latency, a row per label, errors by cause, per-second points', async () => {
    const r = await readJtl(join(dir, 'run.jtl'));
    expect(r).toMatchObject({ samples: 200, threads: 5, format: 'csv', startedAt: new Date(T0).toISOString() });
    const s = r.snapshot;
    expect(s).toMatchObject({ done: true, requests: 200, errors: 10, errorRate: 0.05, statusCodes: { '200': 190, '503': 10 } });
    expect(s.elapsedSec).toBeCloseTo(10.2, 0);
    expect(s.throughput).toBeGreaterThan(19);
    expect(s.latency).toMatchObject({ min: 100, max: 300, p50: 100 });
    expect(s.perRequest!.map((p) => [p.name, p.requests, p.errors, p.latency.p95])).toEqual([['Home', 100, 0, 100], ['Pay', 100, 10, 300]]);
    expect(s.errorCauses).toEqual([{ step: 'Pay', cause: 'Test failed: code expected to equal 200, got "503"', count: 10 }]);
    expect(s.series).toHaveLength(10);
    expect(s.series[0]).toMatchObject({ t: 1, rps: 20, p95: 300, errors: 1, vus: 5 });
    // server time and connections come from the Latency and Connect columns
    expect(s.http).toMatchObject({ newConnections: 10, setupMs: 12 });
    expect(s.http!.ttfb.p95).toBe(280);
    // the same rules as a live test
    expect(evaluateThresholds(['p95<400', 'errors<1%', 'p95[Home]<150'], s).map((t) => t.passed)).toEqual([true, false, true]);
  });

  it('the XML form is read too, with its entities', async () => {
    const r = await readJtl(join(dir, 'run.xml'));
    expect(r).toMatchObject({ samples: 2, threads: 3, format: 'xml' });
    expect(r.snapshot.perRequest!.map((p) => p.name)).toEqual(['Home & search', 'Pay']);
    expect(r.snapshot.errorCauses).toEqual([{ step: 'Pay', cause: 'HTTP 500', count: 1 }]);
  });

  it('a failure message over two lines is one sample', async () => {
    const r = await readJtl(join(dir, 'multi.jtl'));
    expect(r.samples).toBe(2);
    expect(r.snapshot.errorCauses).toEqual([{ step: 'Home', cause: 'first line second, line', count: 1 }]);
  });

  it('a long test gets wider buckets: at most 600 points', async () => {
    const lines = [HEADER];
    for (let s = 0; s < 3000; s++) lines.push(`${T0 + s * 1000},50,Home,200,OK,G 1-1,text,true,,10,10,1,1,http://x,40,0,0`);
    writeFileSync(join(dir, 'long.jtl'), lines.join('\n'));
    const s = (await readJtl(join(dir, 'long.jtl'))).snapshot;
    expect(s.series).toHaveLength(600);
    expect(s.series[0]).toMatchObject({ t: 5, rps: 1 });
    expect(s.requests).toBe(3000);
  });

  it('a file that is not one is refused with the reason', async () => {
    await expect(readJtl(join(dir, 'bare.jtl'))).rejects.toThrow(/no header line/);
    await expect(readJtl(join(dir, 'other.csv'))).rejects.toThrow(/no timeStamp and elapsed columns/);
    await expect(readJtl(join(dir, 'missing.jtl'))).rejects.toThrow(/No such results file/);
    writeFileSync(join(dir, 'empty.jtl'), HEADER + '\n');
    await expect(readJtl(join(dir, 'empty.jtl'))).rejects.toThrow(/no samples/);
  });

  it('joins the load history of a workspace, with the rules asked of it', async () => {
    const store = { path: (...p: string[]) => join(dir, 'ws', ...p) };
    const r = await importJtl(store, join(dir, 'run.jtl'), { thresholds: ['p95<400', 'errors<1%'] });
    expect(r.record).toMatchObject({ name: 'JMeter run.jtl', target: 'JMeter results run.jtl', virtualUsers: 5, durationSec: 10, requests: 200, p95: 300, errorRate: 0.05, passed: false, startedAt: new Date(T0).toISOString() });
    expect(loadHistory(store)[0]).toMatchObject({ id: r.record.id, name: 'JMeter run.jtl', thresholds: [{ expr: 'p95<400', passed: true, actual: 300 }, { expr: 'errors<1%', passed: false, actual: 5 }] });
  });
});
