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

/**
 * When a sample started, in ms: JMeter writes a number of milliseconds, or a date in the form its
 * jmeter.save.saveservice.timestamp_format names (`2026/11/30 10:15:02.123`, `2026-11-30 10:15:02`: the computer's own
 * time unless a zone is written). NaN when it is neither.
 */
export function jtlTime(text: string): number {
  const t = text.trim();
  if (!t) return NaN;
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,3})\d*)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(t);
  if (!m) return Date.parse(t);
  const [, y, mo, d, h, mi, s = '0', frac = '', zone] = m;
  const pad = (x: string, n = 2) => x.padStart(n, '0');
  if (zone) return Date.parse(`${y}-${pad(mo!)}-${pad(d!)}T${pad(h!)}:${mi}:${pad(s)}.${frac.padEnd(3, '0')}${zone === 'Z' ? 'Z' : /^[+-]\d{2}$/.test(zone) ? `${zone}:00` : zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`}`);
  return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), Number(frac.padEnd(3, '0'))).getTime();
}

export interface JtlResult {
  snapshot: LoadSnapshot;
  /** When the first sample started. */
  startedAt: string;
  samples: number;
  /** Rows left out because their time or their duration could not be read (an empty timeStamp, a broken line). */
  skipped?: number;
  /** What a reader should know about how the file was read. */
  notes?: string[];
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
  /** Rows whose time (or duration) could not be read, and the first such time as it was written. */
  let skipped = 0;
  let unreadTime: string | undefined;
  const time = (text: string): number => {
    const ms = jtlTime(text);
    if (!(Number.isFinite(ms) && ms > 0)) unreadTime ??= text;
    return ms;
  };

  const add = (s: JtlSample) => {
    // a row with no time (an empty timeStamp would be the year 1970) or no duration is left out, and counted
    if (!Number.isFinite(s.ts) || s.ts <= 0 || !Number.isFinite(s.elapsed)) {
      skipped++;
      return;
    }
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
  /** The lines of a record whose quoted cell is still open, and their length. */
  let open: string[] | undefined;
  let size = 0;
  let xmlDepth = 0;
  const rl = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
  for await (const raw of rl) {
    const line = raw;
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
      // a sample inside a sample (a redirect, an embedded resource) is part of its parent, which has the whole time:
      // only the samples at the top are counted, so the depth is kept from line to line
      for (const m of line.matchAll(/<(\/?)(?:httpSample|sample)(?=[\s/>])([^>]*?)(\/?)>/g)) {
        if (m[1]) {
          xmlDepth = Math.max(0, xmlDepth - 1);
          continue;
        }
        const top = xmlDepth === 0;
        if (!m[3]) xmlDepth++;
        if (!top) continue;
        const a: Record<string, string> = {};
        for (const kv of m[2]!.matchAll(/([\w:]+)="([^"]*)"/g)) a[kv[1]!] = unXml(kv[2]!);
        if (a.t === undefined || a.ts === undefined) continue;
        add({ ts: time(a.ts), elapsed: Number(a.t), label: a.lb ?? '', code: a.rc ?? '', message: a.rm ?? '', success: a.s !== 'false', failure: '', bytes: Number(a.by) || 0, threads: Number(a.na) || 0, latency: a.lt === undefined ? undefined : Number(a.lt), connect: a.ct === undefined ? undefined : Number(a.ct) });
      }
      continue;
    }
    // (a line without a quote cannot end the cell that is open: the record is not read again for it)
    const cells = open && !raw.includes('"') ? undefined : jtlCsvCells(open ? [...open, raw].join('\n') : raw, sep);
    if (!cells) {
      // a quoted cell goes on in the next line (a failure message with a line break); never without end
      size += raw.length + 1;
      if (size < 1_000_000) (open ??= []).push(raw);
      else {
        open = undefined;
        size = 0;
      }
      continue;
    }
    open = undefined;
    size = 0;
    if (cells.length < 2) continue;
    const c = cols!;
    const at = (name: string) => (c[name] === undefined ? '' : (cells[c[name]] ?? ''));
    add({
      ts: time(at('timeStamp')),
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
  if (!requests && unreadTime !== undefined)
    throw new ApsError('ValidationError', `The times of the samples could not be read (${unreadTime.trim() ? `the first is "${unreadTime.trim().slice(0, 60)}"` : 'the timeStamp is empty'}), so there is nothing to count`, {
      suggestions: ['A timeStamp is a number of milliseconds (JMeter\'s default), or a date such as 2026-11-30 10:15:02.123.', 'Save the results with jmeter.save.saveservice.timestamp_format=ms, or with a format of year, month, day and time.'],
    });
  if (!requests) throw new ApsError('ValidationError', 'The results file has no samples', { suggestions: ['A JMeter results file is CSV with a header line (timeStamp,elapsed,label,…) or XML with <httpSample> elements.'] });

  // per-second points; a long test gets wider buckets so that there are at most 600. The seconds that have samples
  // are put in their bucket (never a walk over every second from the first to the last: a file may span years)
  const firstSec = Math.floor(first / 1000);
  const span = Math.max(1, Math.floor(lastStart / 1000) - firstSec + 1);
  const width = Math.ceil(span / 600);
  const buckets = Array.from({ length: Math.ceil(span / width) }, () => ({ n: 0, err: 0, vus: 0, lat: [] as number[] }));
  for (const sec of [...seconds.keys()].sort((a, b) => a - b)) {
    const b = seconds.get(sec)!;
    const into = buckets[Math.floor((sec - firstSec) / width)];
    if (!into) continue;
    into.n += b.n;
    into.err += b.err;
    into.vus = Math.max(into.vus, b.vus);
    for (const v of b.lat) if (into.lat.length < 4000) into.lat.push(v);
  }
  const series: LoadSnapshot['series'] = buckets.map(({ n, err, vus, lat }, i) => {
    lat.sort((a, b) => a - b);
    return { t: (i + 1) * width, rps: Math.round((n / width) * 100) / 100, p95: lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.95))]! : 0, errors: err, vus };
  });
  const notes = skipped ? [`${skipped} ${skipped === 1 ? 'row was' : 'rows were'} left out: ${unreadTime !== undefined ? `the time could not be read (${unreadTime.trim() ? `"${unreadTime.trim().slice(0, 60)}"` : 'an empty timeStamp'})` : 'the duration could not be read'}`] : [];

  const tally: LoadTally = { requests, errors, connFail: 0, bytes, status, errKinds: {}, causes, errLatency, latency, ttfb, newConns: connects, reused: ttfb.stats().count ? Math.max(0, requests - connects) : 0, setupSum: connectSum, per: [...per.values()], iterations: 0, dropped: 0 };
  const snapshot = composeSnapshot(tally, { elapsed: Math.max(0.001, (last - first) / 1000), done: true, activeVUs: 0, series, apdexMs: o.apdexMs });
  return { snapshot, startedAt: new Date(first).toISOString(), samples: requests, threads, format: format ?? 'csv', ...(skipped ? { skipped, notes } : {}) };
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
