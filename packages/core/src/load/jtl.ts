/**
 * A JMeter results file (.jtl: CSV with a header line, or XML) read as a finished load test, so an old baseline sits in
 * the load history beside new runs and the same pass/fail rules can be asked of it.
 *
 * The file is read line by line (results files grow to gigabytes), and the numbers are counted the way a live test
 * counts them: latency recorders (exact, then a histogram), statuses, a row per label, errors by cause, per-second
 * points (wider buckets for a long test, at most 600 points).
 */
import { createReadStream, existsSync } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { ApsError } from '../errors.js';
import { LatencyRecorder } from '../util/stats.js';
import { LIVE_RECORDER, composeSnapshot, countLoadError, type LoadSnapshot, type LoadTally } from './load.js';
import { loadRunRecord, recordLoadRun, type LoadRunRecord } from './history.js';
import { evaluateThresholds } from './thresholds.js';
import type { WorkspaceStore } from '../storage/workspace.js';

/** One sample of a results file. */
interface JtlSample {
  ts: number;
  elapsed: number;
  label: string;
  code: string;
  message: string;
  success: boolean;
  failure: string;
  bytes: number;
  threads: number;
  latency?: number;
  connect?: number;
}

/** The cells of one CSV line (quotes doubled inside quotes), or undefined while a quoted cell is still open. */
export function jtlCsvCells(line: string, sep = ','): string[] | undefined {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c !== '"') cur += c;
      else if (line[i + 1] === '"') {
        cur += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && cur === '') quoted = true;
    else if (c === sep) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  if (quoted) return undefined;
  out.push(cur);
  return out;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unXml = (s: string) => s.replace(/&(#x?[0-9a-fA-F]+|\w+);/g, (m, e: string) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (XML_ENTITIES[e] ?? m)));

export interface JtlResult {
  snapshot: LoadSnapshot;
  /** When the first sample started. */
  startedAt: string;
  samples: number;
  /** The most threads the file names at once. */
  threads: number;
  format: 'csv' | 'xml';
}

/** Read a JMeter results file as the last snapshot of a load test. */
export async function readJtl(path: string, o: { apdexMs?: number } = {}): Promise<JtlResult> {
  if (!existsSync(path)) throw new ApsError('ValidationError', `No such results file: ${path}`);
  const latency = new LatencyRecorder(LIVE_RECORDER);
  const ttfb = new LatencyRecorder(LIVE_RECORDER);
  const errLatency = new LatencyRecorder(LIVE_RECORDER);
  const status: Record<string, number> = {};
  const causes: Record<string, number> = {};
  const per = new Map<string, { name: string; requests: number; errors: number; latency: LatencyRecorder }>();
  /** Per second of the test: requests, errors, the latencies (bounded), the threads. */
  const seconds = new Map<number, { n: number; err: number; lat: number[]; vus: number }>();
  let requests = 0;
  let errors = 0;
  let bytes = 0;
  let first = Infinity;
  let last = 0;
  let lastStart = 0;
  let threads = 0;
  let connectSum = 0;
  let connects = 0;

  const add = (s: JtlSample) => {
    if (!Number.isFinite(s.ts) || !Number.isFinite(s.elapsed)) return;
    requests++;
    latency.record(s.elapsed);
    if (s.latency !== undefined && s.latency > 0) ttfb.record(s.latency);
    if (s.connect !== undefined && s.connect > 0) {
      connectSum += s.connect;
      connects++;
    }
    bytes += s.bytes || 0;
    const code = s.code || (s.success ? '200' : 'error');
    status[code] = (status[code] ?? 0) + 1;
    let row = per.get(s.label);
    if (!row) per.set(s.label, (row = { name: s.label, requests: 0, errors: 0, latency: new LatencyRecorder(LIVE_RECORDER) }));
    row.requests++;
    row.latency.record(s.elapsed);
    if (!s.success) {
      errors++;
      row.errors++;
      errLatency.record(s.elapsed);
      countLoadError(causes, s.failure || (/^\d+$/.test(code) ? `HTTP ${code}` : code) + (s.message && !/^\d+$/.test(code) ? `: ${s.message}` : ''), s.label);
    }
    first = Math.min(first, s.ts);
    last = Math.max(last, s.ts + s.elapsed);
    lastStart = Math.max(lastStart, s.ts);
    threads = Math.max(threads, s.threads || 0);
    const sec = Math.floor(s.ts / 1000);
    let b = seconds.get(sec);
    if (!b) seconds.set(sec, (b = { n: 0, err: 0, lat: [], vus: 0 }));
    b.n++;
    if (!s.success) b.err++;
    if (b.lat.length < 2000) b.lat.push(s.elapsed);
    b.vus = Math.max(b.vus, s.threads || 0);
  };

  let format: 'csv' | 'xml' | undefined;
  let cols: Record<string, number> | undefined;
  let sep = ',';
  let pending = '';
  const rl = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
  for await (const raw of rl) {
    const line = pending ? `${pending}\n${raw}` : raw;
    if (!format) {
      if (!line.trim()) continue;
      const text = line.replace(/^﻿/, '');
      if (text.trimStart().startsWith('<')) format = 'xml';
      else {
        format = 'csv';
        sep = [',', ';', '\t', '|'].find((s) => text.split(s).length > 3) ?? ',';
        const head = jtlCsvCells(text, sep) ?? [];
        if (/^\d+$/.test(head[0] ?? ''))
          throw new ApsError('ValidationError', 'The results file has no header line, so its columns are not known', {
            suggestions: ['Add the header line (timeStamp,elapsed,label,responseCode,…) as the first line, or save results with jmeter.save.saveservice.print_field_names=true.'],
          });
        cols = Object.fromEntries(head.map((h, i) => [h.trim(), i]));
        if (cols.timeStamp === undefined || cols.elapsed === undefined) throw new ApsError('ValidationError', 'Not a JMeter results file: the first line has no timeStamp and elapsed columns');
        continue;
      }
    }
    if (format === 'xml') {
      for (const m of line.matchAll(/<(?:httpSample|sample)\s+([^>]*?)\/?>/g)) {
        const a: Record<string, string> = {};
        for (const kv of m[1]!.matchAll(/([\w:]+)="([^"]*)"/g)) a[kv[1]!] = unXml(kv[2]!);
        if (a.t === undefined || a.ts === undefined) continue;
        add({ ts: Number(a.ts), elapsed: Number(a.t), label: a.lb ?? '', code: a.rc ?? '', message: a.rm ?? '', success: a.s !== 'false', failure: '', bytes: Number(a.by) || 0, threads: Number(a.na) || 0, latency: a.lt === undefined ? undefined : Number(a.lt), connect: a.ct === undefined ? undefined : Number(a.ct) });
      }
      continue;
    }
    const cells = jtlCsvCells(line, sep);
    if (!cells) {
      // a quoted cell goes on in the next line (a failure message with a line break); never without end
      pending = line.length < 1_000_000 ? line : '';
      continue;
    }
    pending = '';
    if (cells.length < 2) continue;
    const c = cols!;
    const at = (name: string) => (c[name] === undefined ? '' : (cells[c[name]] ?? ''));
    add({
      ts: Number(at('timeStamp')),
      elapsed: Number(at('elapsed')),
      label: at('label'),
      code: at('responseCode'),
      message: at('responseMessage'),
      success: at('success').toLowerCase() !== 'false',
      failure: at('failureMessage'),
      bytes: Number(at('bytes')) || 0,
      threads: Number(at('allThreads')) || 0,
      latency: c.Latency === undefined ? undefined : Number(at('Latency')),
      connect: c.Connect === undefined ? undefined : Number(at('Connect')),
    });
  }
  if (!requests) throw new ApsError('ValidationError', 'The results file has no samples', { suggestions: ['A JMeter results file is CSV with a header line (timeStamp,elapsed,label,…) or XML with <httpSample> elements.'] });

  // per-second points; a long test gets wider buckets so that there are at most 600
  const firstSec = Math.floor(first / 1000);
  const span = Math.max(1, Math.floor(lastStart / 1000) - firstSec + 1);
  const width = Math.ceil(span / 600);
  const series: LoadSnapshot['series'] = [];
  for (let from = 0; from < span; from += width) {
    let n = 0;
    let err = 0;
    let vus = 0;
    const lat: number[] = [];
    for (let s = from; s < from + width; s++) {
      const b = seconds.get(firstSec + s);
      if (!b) continue;
      n += b.n;
      err += b.err;
      vus = Math.max(vus, b.vus);
      for (const v of b.lat) if (lat.length < 4000) lat.push(v);
    }
    lat.sort((a, b) => a - b);
    series.push({ t: from + width, rps: Math.round((n / width) * 100) / 100, p95: lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.95))]! : 0, errors: err, vus });
  }

  const tally: LoadTally = { requests, errors, connFail: 0, bytes, status, errKinds: {}, causes, errLatency, latency, ttfb, newConns: connects, reused: ttfb.stats().count ? Math.max(0, requests - connects) : 0, setupSum: connectSum, per: [...per.values()], iterations: 0, dropped: 0 };
  const snapshot = composeSnapshot(tally, { elapsed: Math.max(0.001, (last - first) / 1000), done: true, activeVUs: 0, series, apdexMs: o.apdexMs });
  return { snapshot, startedAt: new Date(first).toISOString(), samples: requests, threads, format: format ?? 'csv' };
}

/** Read a results file and keep it in the workspace's load history (with the rules asked of it, when given). */
export async function importJtl(store: Pick<WorkspaceStore, 'path'>, path: string, o: { name?: string; thresholds?: string[]; apdexMs?: number } = {}): Promise<JtlResult & { record: LoadRunRecord; thresholds?: ReturnType<typeof evaluateThresholds> }> {
  const r = await readJtl(path, o);
  const checked = o.thresholds?.length ? evaluateThresholds(o.thresholds, r.snapshot) : undefined;
  const file = basename(path);
  const record = loadRunRecord(r.snapshot, {
    id: `load-${Date.now().toString(36)}`,
    startedAt: r.startedAt,
    name: o.name || `JMeter ${file}`,
    target: `JMeter results ${file}`,
    virtualUsers: r.threads,
    durationSec: Math.round(r.snapshot.elapsedSec),
    thresholds: checked?.map((t) => ({ expr: t.expr, passed: t.passed, actual: t.actual })),
  });
  recordLoadRun(store, record);
  return { ...r, record, ...(checked ? { thresholds: checked } : {}) };
}
