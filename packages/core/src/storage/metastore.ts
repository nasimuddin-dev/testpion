import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import type { HistoryEntry, RunSummary } from '../model/types.js';
import { MAX_AI_CALLS, type AiCallRecord } from './ai-usage.js';
import { atomicWrite } from './fsutil.js';
import { ApsError } from '../errors.js';
import { isRequestEntry, REQUEST_HISTORY_KINDS } from '../model/history-kinds.js';

/** SQL: only request entries (isRequestEntry), not capture sessions or other non-request kinds. */
const REQUEST_KIND_SQL = `kind IN (${REQUEST_HISTORY_KINDS.map((k) => `'${k}'`).join(', ')})`;

export interface TraceMeta {
  id: string;
  name: string;
  kind: string;
  status: string;
  startTime: number;
  durationMs: number;
  spanCount: number;
  runId?: string;
  path: string;
}

export interface RunMeta {
  id: string;
  name: string;
  startedAt: string;
  durationMs: number;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  errors: number;
  environment?: string;
  dir: string;
}

/** One day of workspace activity (local calendar day of the caller). */
export interface ActivityDay {
  /** YYYY-MM-DD */
  day: string;
  requests: number;
  /** Requests that failed: HTTP 4xx/5xx, transport errors, non-OK gRPC codes, MCP tool errors. */
  failedRequests: number;
  /** Median duration of that day's requests, when known. */
  medianMs?: number;
  runs: number;
  /** Runs with at least one failed or errored test. */
  failedRuns: number;
  tests: number;
  failedTests: number;
}

export interface Activity {
  days: ActivityDay[];
  /** Median duration of all the period's requests, when known. */
  medianMs?: number;
  /** Requests in the period per kind (http, graphql, grpc, mcp, llm, websocket). */
  byKind: Record<string, number>;
  /** Slowest requests of the period, by name. */
  slowest: Array<{ name: string; kind: string; durationMs: number; count: number }>;
}

/** Whether a history status means the request worked. */
export function historyOk(status: number | string | undefined): boolean {
  if (status === undefined || status === null || status === '') return true;
  const n = typeof status === 'number' ? status : Number(status);
  if (!isNaN(n)) return n > 0 && n < 400;
  return /^(ok|passed|success|connected|closed|saved)$/i.test(String(status));
}

/**
 * Per-day activity of the last `days` days, from history and runs.
 * `tzOffsetMin` is the caller's offset (Date#getTimezoneOffset) so days follow the user's calendar.
 */
export function summarizeActivity(
  history: Array<Pick<HistoryEntry, 'timestamp' | 'kind' | 'status' | 'durationMs' | 'name'> | ActivityRow>,
  runs: Array<Pick<RunMeta, 'startedAt' | 'total' | 'passed' | 'failed' | 'errors'>>,
  opts: { days?: number; tzOffsetMin?: number; now?: number } = {},
): Activity {
  const n = Math.max(1, Math.min(opts.days ?? 14, 90));
  const off = (opts.tzOffsetMin ?? 0) * 60_000;
  const dayOf = (t: number) => new Date(t - off).toISOString().slice(0, 10);
  const now = opts.now ?? Date.now();
  const days: ActivityDay[] = [];
  const index = new Map<string, ActivityDay>();
  for (let i = n - 1; i >= 0; i--) {
    const d: ActivityDay = { day: dayOf(now - i * 86_400_000), requests: 0, failedRequests: 0, runs: 0, failedRuns: 0, tests: 0, failedTests: 0 };
    days.push(d);
    index.set(d.day, d);
  }
  const durations = new Map<string, number[]>();
  const all: number[] = [];
  const byKind: Record<string, number> = {};
  const slow = new Map<string, { name: string; kind: string; total: number; count: number }>();
  for (const h of history) {
    // request statistics count requests sent: a capture session (or any non-request kind) is not one
    if (!isRequestEntry(h)) continue;
    const pre = 'day' in h ? h : undefined;
    const d = index.get(pre ? pre.day : dayOf(Date.parse((h as HistoryEntry).timestamp)));
    if (!d) continue;
    d.requests++;
    if (!(pre ? pre.ok : historyOk((h as HistoryEntry).status))) d.failedRequests++;
    byKind[h.kind] = (byKind[h.kind] ?? 0) + 1;
    if (typeof h.durationMs === 'number' && h.durationMs >= 0) {
      (durations.get(d.day) ?? durations.set(d.day, []).get(d.day)!).push(h.durationMs);
      all.push(h.durationMs);
      const key = `${h.kind} ${h.name}`;
      const s = slow.get(key) ?? { name: h.name, kind: h.kind, total: 0, count: 0 };
      s.total += h.durationMs;
      s.count++;
      slow.set(key, s);
    }
  }
  const median = (list: number[]) => {
    list.sort((a, b) => a - b);
    const m = list.length >> 1;
    return Math.round(list.length % 2 ? list[m]! : (list[m - 1]! + list[m]!) / 2);
  };
  for (const [day, list] of durations) index.get(day)!.medianMs = median(list);
  for (const r of runs) {
    const d = index.get(dayOf(Date.parse(r.startedAt)));
    if (!d) continue;
    d.runs++;
    d.tests += r.total;
    d.failedTests += r.failed + r.errors;
    if (r.failed + r.errors > 0) d.failedRuns++;
  }
  const slowest = [...slow.values()]
    .map((s) => ({ name: s.name, kind: s.kind, durationMs: Math.round(s.total / s.count), count: s.count }))
    // ties in a fixed order (by kind and name), whatever order the rows came in
    .sort((a, b) => b.durationMs - a.durationMs || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, 5);
  return { days, medianMs: all.length ? median(all) : undefined, byKind, slowest };
}

/** A history row for summarizeActivity with its local day and historyOk(status) already worked out. */
interface ActivityRow {
  day: string;
  ok: boolean | number;
  kind: string;
  name: string;
  durationMs?: number | null;
}

/** How the saved requests of a collection have been doing, from the responses sent in the app. */
export interface RequestStat {
  requestId: string;
  /** Responses recorded (the newest 50 count for the median). */
  count: number;
  failed: number;
  lastStatus?: number | string;
  lastAt: string;
  lastOk: boolean;
  medianMs?: number;
  /** The latest results, oldest first (up to 10): passed or failed. */
  recent?: string[];
}

/** Per saved request: responses, failures, the latest status and the median time of the latest 50. Rows newest first. */
export function summarizeRequestStats(rows: Array<{ requestId?: string; timestamp: string; status?: number | string; durationMs?: number; checksOk?: boolean }>): RequestStat[] {
  // a response is fine when its own checks passed (an expected 404 is), else by its status
  const ok = (r: { status?: number | string; checksOk?: boolean }) => (typeof r.checksOk === 'boolean' ? r.checksOk : historyOk(r.status));
  const by = new Map<string, { stat: RequestStat; times: number[] }>();
  for (const r of rows) {
    if (!r.requestId) continue;
    let e = by.get(r.requestId);
    if (!e) {
      e = { stat: { requestId: r.requestId, count: 0, failed: 0, lastStatus: r.status, lastAt: r.timestamp, lastOk: ok(r), recent: [] }, times: [] };
      by.set(r.requestId, e);
    }
    e.stat.count++;
    if (!ok(r)) e.stat.failed++;
    if (typeof r.durationMs === 'number' && e.times.length < 50) e.times.push(r.durationMs);
    // rows come newest first: prepend so the strip reads oldest to newest
    if (e.stat.recent!.length < 10) e.stat.recent!.unshift(ok(r) ? 'passed' : 'failed');
  }
  return [...by.values()].map(({ stat, times }) => {
    if (times.length) {
      times.sort((a, b) => a - b);
      const m = times.length >> 1;
      stat.medianMs = Math.round(times.length % 2 ? times[m]! : (times[m - 1]! + times[m]!) / 2);
    }
    return stat;
  });
}

export interface Page<T> {
  items: T[];
  total: number;
}

interface ListQuery {
  query?: string;
  kind?: string;
  /** History only: entries sent from this saved request. */
  requestId?: string;
  /** History only: only responses that failed (4xx/5xx, transport errors, non-OK gRPC codes, MCP tool errors). */
  failed?: boolean;
  /** History only: the list columns without `request` and `responseMeta` (lists that show only the summary; `getHistory` has the rest). */
  brief?: boolean;
  /** History only: requests sent only (isRequestEntry), not capture sessions. */
  requests?: boolean;
  /** History only: entries of this collection (an indexed column). */
  collectionId?: string;
  /** A list that does not show a total (a search box, a menu) skips the second scan that counts a full page: `total` is then a lower bound. */
  countTotal?: false;
  limit?: number;
  offset?: number;
}

/**
 * Metadata store for history, runs and traces. Only small metadata rows live here —
 * large payloads, traces and results are separate files on disk (spec §25).
 */
/** Why the history database could not be used as it was (shown to the user; never a silent fall back to another store). */
export interface MetaProblem {
  code: 'damaged' | 'locked' | 'newer' | 'unavailable';
  message: string;
  /** The damaged file, kept beside the new database. */
  backup?: string;
}

export interface MetaStore {
  readonly backend: 'sqlite' | 'jsonl';
  /** Set when the store opened in a degraded way (a damaged database was set aside, or nothing could be opened: then it only lives in memory). */
  readonly problem?: MetaProblem;
  addHistory(e: HistoryEntry): void;
  listHistory(q?: ListQuery): Page<HistoryEntry>;
  getHistory(id: string): HistoryEntry | undefined;
  /** The History entry a trace belongs to (a request sent from an editor), if any. */
  historyOfTrace(traceId: string): HistoryEntry | undefined;
  deleteHistory(id: string): void;
  clearHistory(): void;
  /** Which files the rows point at: response bodies (payloads/…) and run ids (runs/<id>). What no row points at is an orphan (storage/housekeeping.ts). */
  referencedFiles(): { payloads: Set<string>; runIds: Set<string> };
  addRun(summary: RunSummary, dir: string): void;
  listRuns(q?: ListQuery): Page<RunMeta>;
  deleteRun(id: string): void;
  addTrace(t: TraceMeta): void;
  listTraces(q?: ListQuery): Page<TraceMeta>;
  getTrace(id: string): TraceMeta | undefined;
  /** Workspace activity per day (requests, failures, runs) for charts. */
  activity(opts?: { days?: number; tzOffsetMin?: number }): Activity;
  /** The timing of the latest `limit` requests of a collection that have one (from the indexed collection column, not a scan of the whole history). */
  collectionTimings(collectionId: string, limit?: number): Array<Record<string, unknown>>;
  /** Delete several runs in one transaction. */
  deleteRuns(ids: string[]): void;
  /** Per saved request of a collection: responses, failures, latest status, median time. */
  requestStats(collectionId: string): RequestStat[];
  /** Per collection: how many of its saved requests were sent, and how many of those failed the last time. */
  historyByCollection(): Record<string, { sent: number; failing: number }>;
  /** The AI usage ledger (ai-usage.ts): one row per AI feature call. */
  addAiCall(c: AiCallRecord): void;
  /** Ledger rows since `since` (ISO), newest first. */
  listAiCalls(q?: { since?: string; limit?: number }): AiCallRecord[];
  /** The judge cache (eval/rag/judge.ts): a verdict by the hash of the exact prompt, so an unchanged input is never judged twice. */
  getJudgeCache(key: string): string | undefined;
  putJudgeCache(key: string, doc: string): void;
  /** Empties the cache; returns how many verdicts it held. */
  clearJudgeCache(): number;
  /** Run `fn` in one transaction (a burst of inserts: a run's traces). Nested calls join the outer one. */
  batch<T>(fn: () => T): T;
  close(): void;
}

/** Longest string kept in a history entry's request (a body, a prompt): history is for finding and re-sending, not archiving. */
export const HISTORY_VALUE_MAX = 64 * 1024;

/** The request with every string longer than HISTORY_VALUE_MAX cut to that length, and whether anything was cut. */
function capHistoryRequest(v: unknown): { value: unknown; cut: boolean } {
  let cut = false;
  const walk = (x: unknown, depth: number): unknown => {
    if (typeof x === 'string') {
      if (x.length <= HISTORY_VALUE_MAX) return x;
      cut = true;
      return x.slice(0, HISTORY_VALUE_MAX);
    }
    if (!x || typeof x !== 'object' || depth > 20) return x;
    if (Array.isArray(x)) {
      let out: unknown[] | undefined;
      x.forEach((e, i) => {
        const w = walk(e, depth + 1);
        if (w !== e) (out ??= [...x])[i] = w;
      });
      return out ?? x;
    }
    let out: Record<string, unknown> | undefined;
    for (const [k, e] of Object.entries(x)) {
      const w = walk(e, depth + 1);
      if (w !== e) (out ??= { ...(x as Record<string, unknown>) })[k] = w;
    }
    return out ?? x;
  };
  const value = walk(v, 0);
  return { value, cut };
}

/** Start of the activity window (one extra day so any time zone's first day is complete). */
const activitySince = (days = 14) => new Date(Date.now() - (Math.min(Math.max(days, 1), 90) + 1) * 86_400_000).toISOString();

type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): { run(...a: unknown[]): unknown; all(...a: unknown[]): unknown[]; get(...a: unknown[]): unknown };
  close(): void;
};

let sqliteModule: { DatabaseSync: new (path: string) => SqliteDb } | null | undefined;
function loadSqlite() {
  if (sqliteModule !== undefined) return sqliteModule;
  try {
    // silence the ExperimentalWarning printed by some Node versions
    const emit = process.emitWarning;
    process.emitWarning = (() => undefined) as typeof process.emitWarning;
    try {
      // getBuiltinModule works in both ESM and bundled CJS (Electron main process)
      const gbm = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
      sqliteModule = (gbm ? gbm('node:sqlite') : createRequire(import.meta.url)('node:sqlite')) as typeof sqliteModule;
    } finally {
      process.emitWarning = emit;
    }
  } catch {
    sqliteModule = null;
  }
  return sqliteModule;
}

/** v3: history.checks_ok (the response's own check verdict) and the composite (collection, request, time) index. v2: history has collection_id, request_id and status_ok columns (indexed) instead of reading them out of `doc`. */
const SQLITE_SCHEMA_VERSION = 3;

/** History entries and traces kept; older ones are pruned, with their files. */
const MAX_HISTORY = 20_000;
const MAX_TRACES = 50_000;
/** Pruning runs once per this many inserts (not on every one: a run can add thousands of traces). */
const PRUNE_EVERY = 200;
/** Verdicts kept in the judge cache; the oldest go first. */
const MAX_JUDGE_CACHE = 200_000;

/**
 * Delete the files of removed history entries (response bodies in payloads/) and traces (traces/…).
 * Only files inside those two folders of the workspace are touched, whatever the stored path says.
 */
function removeFiles(root: string, paths: Array<string | null | undefined>): void {
  const allowed = [resolve(root, 'payloads') + sep, resolve(root, 'traces') + sep];
  for (const p of paths) {
    if (!p) continue;
    const file = resolve(root, p);
    if (!allowed.some((a) => file.startsWith(a))) continue;
    try {
      rmSync(file, { force: true });
    } catch {
      /* in use or already gone: it stays until the next clean-up */
    }
  }
}

/** `removeFiles` without holding the caller: a prune drops about 200 files at once, inside the send that triggered it. */
function removeFilesLater(root: string, paths: Array<string | null | undefined>): void {
  const allowed = [resolve(root, 'payloads') + sep, resolve(root, 'traces') + sep];
  const files = paths.filter((p): p is string => !!p).map((p) => resolve(root, p)).filter((file) => allowed.some((a) => file.startsWith(a)));
  void Promise.all(files.map((file) => rm(file, { force: true }).catch(() => undefined)));
}

class SqliteMetaStore implements MetaStore {
  readonly backend = 'sqlite' as const;
  private db: SqliteDb;
  private root: string;
  private path: string;
  /** Prepared once: inserts happen for every request sent and every trace of a run. */
  private statements = new Map<string, ReturnType<SqliteDb['prepare']>>();
  private inserts = { history: 0, traces: 0, ai: 0, judge: 0 };
  /** Every PRUNE_EVERY inserts - but not at the first of a process (every CLI command), which would count the table for nothing. */
  private pruneDue(k: keyof SqliteMetaStore['inserts']): boolean {
    const n = this.inserts[k]++;
    return n > 0 && n % PRUNE_EVERY === 0;
  }
  private batchDepth = 0;

  private stmt(sql: string) {
    let s = this.statements.get(sql);
    if (!s) this.statements.set(sql, (s = this.db.prepare(sql)));
    return s;
  }

  problem?: MetaProblem;

  constructor(path: string, Db: new (p: string) => SqliteDb, root = dirname(path)) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.root = root;
    this.path = path;
    this.db = new Db(path);
    // another process may be writing (the app and a CLI run, CI jobs side by side): wait for its lock instead of failing
    // at once — a failed open fell back to metadata.jsonl, and the runs recorded there were missing from the history
    this.db.exec('PRAGMA busy_timeout=10000;');
    try {
      // WAL checkpoints: automatic every 1,000 pages, and the file is cut back to 32 MB after a checkpoint (a burst of traces must not leave a huge -wal behind)
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-16000; PRAGMA wal_autocheckpoint=1000; PRAGMA journal_size_limit=33554432; PRAGMA analysis_limit=1000;');
      this.migrate();
      // let the planner refresh its statistics where they are stale (cheap when nothing changed)
      this.optimize();
    } catch (e) {
      // an open handle would keep the file locked (Windows cannot move it aside)
      try {
        this.db.close();
      } catch {
        /* already closed */
      }
      throw e;
    }
  }

  private migrate(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
    // the AI usage ledger (a table of its own: no schema bump, older databases get it on open)
    this.db.exec('CREATE TABLE IF NOT EXISTS ai_calls (id TEXT PRIMARY KEY, at TEXT, doc TEXT); CREATE INDEX IF NOT EXISTS ai_calls_at ON ai_calls(at DESC);');
    // the judge cache (a table of its own too): a verdict by the content hash of its prompt
    this.db.exec('CREATE TABLE IF NOT EXISTS judge_cache (key TEXT PRIMARY KEY, at TEXT, doc TEXT); CREATE INDEX IF NOT EXISTS judge_cache_at ON judge_cache(at);');
    const row = this.db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value: string } | undefined;
    const v = row ? Number(row.value) : 0;
    if (v > SQLITE_SCHEMA_VERSION) throw new ApsError('ConfigurationError', `The history database was written by a newer TestPion (format ${v}; this version reads up to ${SQLITE_SCHEMA_VERSION})`, { suggestions: ['Update TestPion, or open the workspace with the newer version.'], details: { code: 'newer' } });
    // a copy before a migration rewrites rows (small enough to copy; the database stays usable if a migration is cut short)
    if (v >= 1 && v < SQLITE_SCHEMA_VERSION) this.backupBeforeMigration(v);
    if (v < 1) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS history (id TEXT PRIMARY KEY, ts TEXT, kind TEXT, name TEXT, method TEXT, url TEXT, status TEXT, duration REAL, size INTEGER, trace_id TEXT, payload TEXT, doc TEXT);
        CREATE INDEX IF NOT EXISTS history_ts ON history(ts DESC);
        CREATE INDEX IF NOT EXISTS history_kind ON history(kind);
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, name TEXT, started TEXT, duration REAL, total INTEGER, passed INTEGER, failed INTEGER, skipped INTEGER, errors INTEGER, environment TEXT, dir TEXT);
        CREATE INDEX IF NOT EXISTS runs_started ON runs(started DESC);
        CREATE TABLE IF NOT EXISTS traces (id TEXT PRIMARY KEY, name TEXT, kind TEXT, status TEXT, start INTEGER, duration REAL, spans INTEGER, run_id TEXT, path TEXT);
        CREATE INDEX IF NOT EXISTS traces_start ON traces(start DESC);
      `);
    }
    if (v < 2) {
      // columns the lists filter on, backfilled from each row's doc, in one transaction with the schema bump
      this.batch(() => {
        const cols = new Set((this.db.prepare('PRAGMA table_info(history)').all() as Array<{ name: string }>).map((c) => c.name));
        for (const [c, type] of [
          ['collection_id', 'TEXT'],
          ['request_id', 'TEXT'],
          ['status_ok', 'INTEGER'],
        ] as const)
          if (!cols.has(c)) this.db.exec(`ALTER TABLE history ADD COLUMN ${c} ${type}`);
        this.db.exec("UPDATE history SET collection_id = json_extract(doc, '$.collectionId'), request_id = json_extract(doc, '$.requestId') WHERE json_valid(doc)");
        const set = this.db.prepare('UPDATE history SET status_ok = ? WHERE rowid = ?');
        for (const r of this.db.prepare('SELECT rowid AS id, status FROM history').all() as Array<{ id: number; status: string | null }>) set.run(historyOk(statusOf(r.status)) ? 1 : 0, r.id);
        this.db.exec(`
          DROP INDEX IF EXISTS history_kind;
          CREATE INDEX IF NOT EXISTS history_kind_ts ON history(kind, ts DESC);
          CREATE INDEX IF NOT EXISTS history_collection_ts ON history(collection_id, ts DESC);
          CREATE INDEX IF NOT EXISTS history_request_ts ON history(request_id, ts DESC);
        `);
        this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('schema', '2')").run();
      });
    }
    if (v < 3) {
      // checks_ok: the stats read it from a column instead of parsing every row's doc; a composite index for "newest row of each saved request"
      this.batch(() => {
        const cols = new Set((this.db.prepare('PRAGMA table_info(history)').all() as Array<{ name: string }>).map((c) => c.name));
        if (!cols.has('checks_ok')) this.db.exec('ALTER TABLE history ADD COLUMN checks_ok INTEGER');
        this.db.exec("UPDATE history SET checks_ok = json_extract(doc, '$.responseMeta.checksOk') WHERE json_valid(doc) AND json_type(doc, '$.responseMeta.checksOk') IN ('true', 'false')");
        this.db.exec('CREATE INDEX IF NOT EXISTS history_coll_req_ts ON history(collection_id, request_id, ts DESC)');
        this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('schema', ?)").run(String(SQLITE_SCHEMA_VERSION));
      });
      try {
        this.db.exec('ANALYZE');
      } catch {
        /* statistics are an optimisation */
      }
    }
  }

  /** `PRAGMA optimize`: statistics for the tables the queries ran on, only when they went stale. Best-effort. */
  private optimize(): void {
    try {
      this.db.exec('PRAGMA optimize;');
    } catch {
      /* busy or read-only: the next open tries again */
    }
  }

  private backupBeforeMigration(from: number): void {
    if (this.path === ':memory:') return;
    try {
      if (statSync(this.path).size > 1024 ** 3) return; // too big to copy for a safety net: the migration is one transaction
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const backup = `${this.path}.bak-v${from}`;
      if (!existsSync(backup)) copyFileSync(this.path, backup);
    } catch {
      /* the backup is best-effort */
    }
  }

  batch<T>(fn: () => T): T {
    if (this.batchDepth > 0) return fn();
    this.db.exec('BEGIN');
    this.batchDepth++;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw e;
    } finally {
      this.batchDepth--;
    }
  }

  /** Bound a table to `max` rows: counted first (the common case is "nothing to do"), then the oldest by `order` go, by rowid, with their files. */
  addAiCall(c: AiCallRecord): void {
    this.stmt('INSERT OR REPLACE INTO ai_calls (id, at, doc) VALUES (?,?,?)').run(c.id, c.at, JSON.stringify(c));
    if (this.pruneDue('ai')) this.prune('ai_calls', 'at', 'NULL', MAX_AI_CALLS);
  }

  listAiCalls(q: { since?: string; limit?: number } = {}): AiCallRecord[] {
    const limit = Math.min(Math.max(q.limit ?? 1000, 1), MAX_AI_CALLS);
    const rows = (q.since ? this.stmt('SELECT doc FROM ai_calls WHERE at >= ? ORDER BY at DESC, rowid DESC LIMIT ?').all(q.since, limit) : this.stmt('SELECT doc FROM ai_calls ORDER BY at DESC, rowid DESC LIMIT ?').all(limit)) as Array<{ doc: string }>;
    const out: AiCallRecord[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.doc) as AiCallRecord);
      } catch {
        /* a broken row is skipped */
      }
    }
    return out;
  }

  getJudgeCache(key: string): string | undefined {
    return (this.stmt('SELECT doc FROM judge_cache WHERE key = ?').get(key) as { doc: string } | undefined)?.doc;
  }

  putJudgeCache(key: string, doc: string): void {
    this.stmt('INSERT OR REPLACE INTO judge_cache (key, at, doc) VALUES (?,?,?)').run(key, new Date().toISOString(), doc);
    if (this.pruneDue('judge')) this.prune('judge_cache', 'at', 'NULL', MAX_JUDGE_CACHE);
  }

  clearJudgeCache(): number {
    return Number((this.stmt('DELETE FROM judge_cache').run() as { changes?: number | bigint }).changes ?? 0);
  }

  private prune(table: 'history' | 'traces' | 'ai_calls' | 'judge_cache', order: string, fileCol: string, max: number): void {
    const n = (this.stmt(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    if (n <= max) return;
    const old = this.stmt(`SELECT rowid AS id, ${fileCol} AS file FROM ${table} ORDER BY ${order} ASC LIMIT ?`).all(n - max) as Array<{ id: number; file: string | null }>;
    this.batch(() => {
      const del = this.stmt(`DELETE FROM ${table} WHERE rowid = ?`);
      for (const r of old) del.run(r.id);
    });
    removeFilesLater(this.root, old.map((r) => r.file));
    // a prune is the one place a lot of pages change at once: fold the WAL back in without waiting for anyone
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      /* busy: the automatic checkpoint gets it */
    }
  }

  /** `total` of a page: free when the page is not full, else counted (indexed filters are cheap; a text query scans). */
  private total(from: string, w: { sql: string; args: unknown[] }, q: ListQuery, got: number): number {
    const limit = q.limit ?? 100;
    if (got < limit && (got > 0 || !q.offset)) return (q.offset ?? 0) + got;
    if (q.countTotal === false) return (q.offset ?? 0) + got;
    return (this.stmt(`SELECT COUNT(*) AS n FROM ${from} ${w.sql}`).get(...w.args) as { n: number }).n;
  }

  addHistory(e: HistoryEntry): void {
    // long bodies are cut: the entry is then a preview of what was sent
    const req = capHistoryRequest(e.request);
    const doc = { request: req.value, responseMeta: e.responseMeta, collectionId: e.collectionId, requestId: e.requestId, ...(req.cut || e.requestPreview ? { requestPreview: true } : {}), ...(e.capture ? { capture: e.capture } : {}) };
    this.stmt('INSERT OR REPLACE INTO history (id, ts, kind, name, method, url, status, duration, size, trace_id, payload, doc, collection_id, request_id, status_ok, checks_ok) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      e.id,
      e.timestamp,
      e.kind,
      e.name,
      e.method ?? null,
      e.url ?? null,
      e.status === undefined ? null : String(e.status),
      e.durationMs ?? null,
      e.size ?? null,
      e.traceId ?? null,
      e.payloadPath ?? null,
      JSON.stringify(doc),
      e.collectionId ?? null,
      e.requestId ?? null,
      historyOk(e.status) ? 1 : 0,
      typeof (e.responseMeta as { checksOk?: unknown } | undefined)?.checksOk === 'boolean' ? ((e.responseMeta as { checksOk: boolean }).checksOk ? 1 : 0) : null,
    );
    // bound history size (and delete the saved response bodies of what goes)
    if (this.pruneDue('history')) this.prune('history', 'ts', 'payload', MAX_HISTORY);
  }

  private where(q: ListQuery, cols: string[]): { sql: string; args: unknown[] } {
    const parts: string[] = [];
    const args: unknown[] = [];
    if (q.kind) {
      parts.push('kind = ?');
      args.push(q.kind);
    }
    if (q.query) {
      parts.push('(' + cols.map((c) => `${c} LIKE ?`).join(' OR ') + ')');
      for (const _ of cols) args.push(`%${q.query}%`);
    }
    return { sql: parts.length ? 'WHERE ' + parts.join(' AND ') : '', args };
  }

  listHistory(q: ListQuery = {}): Page<HistoryEntry> {
    const w = this.where(q, ['name', 'url', 'method', 'status']);
    if (q.requestId) {
      w.sql = (w.sql ? w.sql + ' AND ' : 'WHERE ') + 'request_id = ?';
      w.args.push(q.requestId);
    }
    // status_ok is historyOk(status), set on insert
    if (q.collectionId) {
      w.sql = (w.sql ? w.sql + ' AND ' : 'WHERE ') + 'collection_id = ?';
      w.args.push(q.collectionId);
    }
    if (q.failed) w.sql = (w.sql ? w.sql + ' AND ' : 'WHERE ') + 'status_ok = 0';
    if (q.requests) w.sql = (w.sql ? w.sql + ' AND ' : 'WHERE ') + REQUEST_KIND_SQL;
    // a brief list leaves the request out; a capture session's doc is small and says what it became (its row opens that)
    const cols = q.brief ? "id, ts, kind, name, method, url, status, duration, size, trace_id, payload, collection_id, request_id, CASE WHEN kind = 'capture' THEN doc END AS doc" : '*';
    const rows = this.stmt(`SELECT ${cols} FROM history ${w.sql} ORDER BY ts DESC LIMIT ? OFFSET ?`).all(...w.args, q.limit ?? 100, q.offset ?? 0) as Array<Record<string, unknown>>;
    return { total: this.total('history', w, q, rows.length), items: rows.map(historyRow) };
  }

  getHistory(id: string): HistoryEntry | undefined {
    const r = this.stmt('SELECT * FROM history WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? historyRow(r) : undefined;
  }

  private traceIndexed = false;
  historyOfTrace(traceId: string): HistoryEntry | undefined {
    // indexed the first time it is asked (a trace's links), never at start-up
    if (!this.traceIndexed) {
      this.db.exec('CREATE INDEX IF NOT EXISTS history_trace ON history(trace_id)');
      this.traceIndexed = true;
    }
    const r = this.stmt('SELECT * FROM history WHERE trace_id = ? LIMIT 1').get(traceId) as Record<string, unknown> | undefined;
    return r ? historyRow(r) : undefined;
  }

  deleteHistory(id: string): void {
    const row = this.stmt('SELECT payload FROM history WHERE id = ?').get(id) as { payload: string | null } | undefined;
    this.stmt('DELETE FROM history WHERE id = ?').run(id);
    removeFiles(this.root, [row?.payload]);
  }

  referencedFiles(): { payloads: Set<string>; runIds: Set<string> } {
    const payloads = new Set((this.db.prepare('SELECT payload FROM history WHERE payload IS NOT NULL').all() as Array<{ payload: string }>).map((r) => r.payload));
    const runIds = new Set((this.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>).map((r) => r.id));
    return { payloads, runIds };
  }

  clearHistory(): void {
    // the saved response bodies go too: "clear" must not leave them on disk
    const rows = this.db.prepare('SELECT payload FROM history WHERE payload IS NOT NULL').all() as Array<{ payload: string }>;
    this.db.exec('DELETE FROM history');
    removeFiles(this.root, rows.map((r) => r.payload));
  }

  addRun(s: RunSummary, dir: string): void {
    this.stmt('INSERT OR REPLACE INTO runs (id, name, started, duration, total, passed, failed, skipped, errors, environment, dir) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(s.runId, s.name, s.startedAt, s.durationMs, s.total, s.passed, s.failed, s.skipped, s.errors, s.environment ?? null, dir);
  }

  listRuns(q: ListQuery = {}): Page<RunMeta> {
    const w = this.where({ query: q.query }, ['name']);
    // two runs started in the same millisecond: the one recorded later first (rowid), never an arbitrary order
    const rows = this.stmt(`SELECT * FROM runs ${w.sql} ORDER BY started DESC, rowid DESC LIMIT ? OFFSET ?`).all(...w.args, q.limit ?? 100, q.offset ?? 0) as Array<Record<string, unknown>>;
    return {
      total: this.total('runs', w, q, rows.length),
      items: rows.map((r) => ({
        id: r.id as string,
        name: r.name as string,
        startedAt: r.started as string,
        durationMs: r.duration as number,
        total: r.total as number,
        passed: r.passed as number,
        failed: r.failed as number,
        skipped: r.skipped as number,
        errors: r.errors as number,
        environment: (r.environment as string) ?? undefined,
        dir: r.dir as string,
      })),
    };
  }

  deleteRun(id: string): void {
    this.stmt('DELETE FROM runs WHERE id = ?').run(id);
  }

  deleteRuns(ids: string[]): void {
    this.batch(() => {
      for (const id of ids) this.deleteRun(id);
    });
  }

  activity(opts: { days?: number; tzOffsetMin?: number } = {}): Activity {
    const since = activitySince(opts.days);
    const runs = (this.stmt('SELECT started, total, passed, failed, errors FROM runs WHERE started >= ?').all(since) as Array<Record<string, number | string>>).map((r) => ({
      startedAt: r.started as string,
      total: Number(r.total),
      passed: Number(r.passed),
      failed: Number(r.failed),
      errors: Number(r.errors),
    }));
    // only the columns counted, with the local day and the status verdict worked out by SQLite (no date parsing per row)
    const hist = this.stmt(`SELECT date(ts, ?) AS day, kind, name, status_ok AS ok, duration AS durationMs FROM history WHERE ts >= ? AND ${REQUEST_KIND_SQL}`).all(`${-(opts.tzOffsetMin ?? 0)} minutes`, since) as unknown as ActivityRow[];
    return summarizeActivity(hist, runs, opts);
  }

  requestStats(collectionId: string): RequestStat[] {
    const rows = this.stmt(`SELECT ts, status, duration, request_id AS rid, checks_ok AS cok FROM history WHERE collection_id = ? AND ${REQUEST_KIND_SQL} ORDER BY ts DESC LIMIT 5000`).all(
      collectionId,
    ) as Array<Record<string, unknown>>;
    return summarizeRequestStats(
      rows.map((r) => ({
        requestId: (r.rid as string) ?? undefined,
        timestamp: r.ts as string,
        status: statusOf(r.status),
        durationMs: (r.duration as number) ?? undefined,
        checksOk: r.cok === null || r.cok === undefined ? undefined : !!r.cok,
      })),
    );
  }

  historyByCollection(): Record<string, { sent: number; failing: number }> {
    // the newest row of each saved request (one index probe each), then per collection; a response is fine when
    // its own checks passed, else by its status (as summarizeRequestStats decides)
    const rows = this.stmt(
      `SELECT k.cid, COUNT(*) AS sent, SUM(CASE WHEN COALESCE(h.checks_ok, h.status_ok) THEN 0 ELSE 1 END) AS failing
       FROM (SELECT DISTINCT collection_id AS cid, request_id AS rid FROM history WHERE collection_id IS NOT NULL AND request_id IS NOT NULL AND ${REQUEST_KIND_SQL}) k
       JOIN history h ON h.rowid = (SELECT rowid FROM history WHERE request_id = k.rid AND collection_id = k.cid AND ${REQUEST_KIND_SQL} ORDER BY ts DESC LIMIT 1)
       GROUP BY k.cid`,
    ).all() as Array<{ cid: string; sent: number; failing: number }>;
    return Object.fromEntries(rows.map((r) => [r.cid, { sent: r.sent, failing: r.failing }]));
  }

  addTrace(t: TraceMeta): void {
    this.stmt('INSERT OR REPLACE INTO traces (id, name, kind, status, start, duration, spans, run_id, path) VALUES (?,?,?,?,?,?,?,?,?)').run(t.id, t.name, t.kind, t.status, t.startTime, t.durationMs, t.spanCount, t.runId ?? null, t.path);
    if (this.pruneDue('traces')) this.prune('traces', 'start', 'path', MAX_TRACES);
  }

  listTraces(q: ListQuery = {}): Page<TraceMeta> {
    const w = this.where({ ...q, failed: undefined }, ['name', 'status']);
    // traces that ended in an error
    if (q.failed) {
      w.sql = (w.sql ? w.sql + ' AND ' : 'WHERE ') + "status <> 'ok'";
    }
    const rows = this.stmt(`SELECT * FROM traces ${w.sql} ORDER BY start DESC LIMIT ? OFFSET ?`).all(...w.args, q.limit ?? 100, q.offset ?? 0) as Array<Record<string, unknown>>;
    return { total: this.total('traces', w, q, rows.length), items: rows.map(traceRow) };
  }

  getTrace(id: string): TraceMeta | undefined {
    const r = this.stmt('SELECT * FROM traces WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? traceRow(r) : undefined;
  }

  collectionTimings(collectionId: string, limit = 2000): Array<Record<string, unknown>> {
    const rows = this.stmt(`SELECT json_extract(doc, '$.responseMeta.timing') AS t FROM history WHERE collection_id = ? AND ${REQUEST_KIND_SQL} AND json_extract(doc, '$.responseMeta.timing.ttfbMs') IS NOT NULL ORDER BY ts DESC LIMIT ?`).all(collectionId, limit) as Array<{ t: string | null }>;
    const out: Array<Record<string, unknown>> = [];
    for (const r of rows) {
      try {
        if (r.t) out.push(JSON.parse(r.t) as Record<string, unknown>);
      } catch {
        /* a broken row is skipped */
      }
    }
    return out;
  }

  close(): void {
    this.statements.clear();
    // leave the file tidy: statistics, then the WAL folded back in (never waiting long for another process that is reading)
    try {
      this.db.exec('PRAGMA busy_timeout=250;');
      this.optimize();
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      /* another process holds it: its own close does this */
    }
    this.db.close();
  }
}

/** A stored status: numbers come back as numbers. */
function statusOf(s: unknown): number | string | undefined {
  return s === null || s === undefined ? undefined : isNaN(Number(s)) ? (s as string) : Number(s);
}

export function historyRow(r: Record<string, unknown>): HistoryEntry {
  // a brief list has no doc: the ids come from their columns
  const doc = r.doc ? JSON.parse(r.doc as string) : { collectionId: r.collection_id ?? undefined, requestId: r.request_id ?? undefined };
  return {
    id: r.id as string,
    timestamp: r.ts as string,
    kind: r.kind as HistoryEntry['kind'],
    name: r.name as string,
    method: (r.method as string) ?? undefined,
    url: (r.url as string) ?? undefined,
    status: r.status === null ? undefined : isNaN(Number(r.status)) ? (r.status as string) : Number(r.status),
    durationMs: (r.duration as number) ?? undefined,
    size: (r.size as number) ?? undefined,
    traceId: (r.trace_id as string) ?? undefined,
    payloadPath: (r.payload as string) ?? undefined,
    request: doc.request,
    responseMeta: doc.responseMeta,
    collectionId: doc.collectionId,
    requestId: doc.requestId,
    ...(doc.requestPreview ? { requestPreview: true } : {}),
    ...(doc.capture ? { capture: doc.capture } : {}),
  };
}

export function traceRow(r: Record<string, unknown>): TraceMeta {
  return {
    id: r.id as string,
    name: r.name as string,
    kind: r.kind as string,
    status: r.status as string,
    startTime: r.start as number,
    durationMs: r.duration as number,
    spanCount: r.spans as number,
    runId: (r.run_id as string) ?? undefined,
    path: r.path as string,
  };
}

/** Insert keeping `arr` in ascending `key` order; an equal key goes after those already there (the later added is the newer). */
function insertByKey<T>(arr: T[], v: T, key: (x: T) => string | number): void {
  const k = key(v);
  // the common case: the newest comes last
  if (!arr.length || key(arr[arr.length - 1]!) <= k) return void arr.push(v);
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(arr[mid]!) <= k) lo = mid + 1;
    else hi = mid;
  }
  arr.splice(lo, 0, v);
}

/** Sort by a key, ascending; a stable sort, so equal keys stay in the order they were added. */
const byKey = <T>(arr: T[], key: (x: T) => string | number): T[] => arr.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
const historyKey = (h: HistoryEntry) => h.timestamp;
const runKey = (r: RunMeta) => r.startedAt;
const traceKey = (t: TraceMeta) => t.startTime;

/**
 * Fallback when `node:sqlite` is unavailable: append-only JSON-lines files with periodic compaction. It keeps what the
 * database keeps (history and traces capped, the oldest dropped with their files), loads in one pass (entries indexed by
 * id) and keeps history, runs and traces in time order, so a page is read from the end instead of sorting everything.
 */
class JsonlMetaStore implements MetaStore {
  readonly backend = 'jsonl' as const;
  private data: { history: HistoryEntry[]; runs: RunMeta[]; traces: TraceMeta[]; ai: AiCallRecord[]; judge: Map<string, string> } = { history: [], runs: [], traces: [], ai: [], judge: new Map() };

  private root: string;

  constructor(private path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.root = dirname(path);
    if (existsSync(path)) {
      // by id, in the order first written (a later put replaces in place, as before)
      const byId: Record<'history' | 'runs' | 'traces' | 'ai' | 'judge', Map<string, unknown>> = { history: new Map(), runs: new Map(), traces: new Map(), ai: new Map(), judge: new Map() };
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const { t, v, op } = JSON.parse(line);
          const m = byId[t as keyof typeof byId];
          if (!m) continue;
          if (op === 'del') m.delete(v);
          else if (op === 'clear') m.clear();
          else m.set(v.id, v);
        } catch {
          /* skip corrupt line */
        }
      }
      this.data.history = byKey([...byId.history.values()] as HistoryEntry[], historyKey);
      this.data.runs = byKey([...byId.runs.values()] as RunMeta[], runKey);
      this.data.traces = byKey([...byId.traces.values()] as TraceMeta[], traceKey);
      this.data.ai = [...byId.ai.values()] as AiCallRecord[];
      for (const j of byId.judge.values() as Iterable<{ id: string; doc: string }>) if (j.id) this.data.judge.set(j.id, j.doc);
      this.cap();
    }
  }

  /** The database's limits: the oldest history entries and traces beyond them go, with their files. */
  private cap(): void {
    const { history, traces } = this.data;
    if (history.length > MAX_HISTORY) removeFiles(this.root, history.splice(0, history.length - MAX_HISTORY).map((h) => h.payloadPath));
    if (traces.length > MAX_TRACES) removeFiles(this.root, traces.splice(0, traces.length - MAX_TRACES).map((t) => t.path));
  }

  private log(t: string, v: unknown, op = 'put'): void {
    appendFileSync(this.path, JSON.stringify({ t, v, op }) + '\n');
  }

  /** A page of a list kept in time order: newest first; equal times the later added first, as the database does (rowid). */
  private page<T>(arr: T[], q: ListQuery, match: (x: T, s: string) => boolean): Page<T> {
    let items = q.query ? arr.filter((x) => match(x, q.query!.toLowerCase())) : arr;
    if (q.kind) items = items.filter((x) => (x as { kind?: string }).kind === q.kind);
    const out: T[] = [];
    const limit = q.limit ?? 100;
    for (let i = items.length - 1 - (q.offset ?? 0); i >= 0 && out.length < limit; i--) out.push(items[i]!);
    return { total: items.length, items: out };
  }

  addHistory(e: HistoryEntry) {
    const req = capHistoryRequest(e.request);
    if (req.cut) e = { ...e, request: req.value, requestPreview: true };
    insertByKey(this.data.history, e, historyKey);
    this.log('history', e);
    this.cap();
  }
  listHistory(q: ListQuery = {}) {
    const all = q.requests ? this.data.history.filter(isRequestEntry) : this.data.history;
    const byCollection = q.collectionId ? all.filter((h) => h.collectionId === q.collectionId) : all;
    const base = q.requestId ? byCollection.filter((h) => h.requestId === q.requestId) : byCollection;
    return this.page(q.failed ? base.filter((h) => !historyOk(h.status)) : base, q, (h, s) => `${h.name} ${h.url} ${h.method} ${h.status}`.toLowerCase().includes(s));
  }
  getHistory(id: string) {
    return this.data.history.find((h) => h.id === id);
  }
  historyOfTrace(traceId: string) {
    return this.data.history.find((h) => h.traceId === traceId);
  }
  deleteHistory(id: string) {
    removeFiles(this.root, [this.data.history.find((h) => h.id === id)?.payloadPath]);
    this.data.history = this.data.history.filter((h) => h.id !== id);
    this.log('history', id, 'del');
  }
  referencedFiles() {
    return { payloads: new Set(this.data.history.flatMap((h) => (h.payloadPath ? [h.payloadPath] : []))), runIds: new Set(this.data.runs.map((r) => r.id)) };
  }
  clearHistory() {
    removeFiles(this.root, this.data.history.map((h) => h.payloadPath));
    this.data.history = [];
    this.log('history', null, 'clear');
  }
  addRun(s: RunSummary, dir: string) {
    const r: RunMeta = { id: s.runId, name: s.name, startedAt: s.startedAt, durationMs: s.durationMs, total: s.total, passed: s.passed, failed: s.failed, skipped: s.skipped, errors: s.errors, environment: s.environment, dir };
    insertByKey(this.data.runs, r, runKey);
    this.log('runs', r);
  }
  listRuns(q: ListQuery = {}) {
    return this.page(this.data.runs, q, (r, s) => r.name.toLowerCase().includes(s));
  }
  deleteRun(id: string) {
    this.data.runs = this.data.runs.filter((r) => r.id !== id);
    this.log('runs', id, 'del');
  }
  activity(opts: { days?: number; tzOffsetMin?: number } = {}) {
    const since = activitySince(opts.days);
    return summarizeActivity(
      this.data.history.filter((h) => h.timestamp >= since),
      this.data.runs.filter((r) => r.startedAt >= since),
      opts,
    );
  }
  private statsOf(entries: HistoryEntry[]) {
    return summarizeRequestStats(
      entries
        .sort((x, y) => (x.timestamp < y.timestamp ? 1 : -1))
        .slice(0, 5000)
        .map((h) => ({ ...h, checksOk: (h.responseMeta as { checksOk?: boolean } | undefined)?.checksOk })),
    );
  }
  requestStats(collectionId: string) {
    return this.statsOf(this.data.history.filter((h) => h.collectionId === collectionId && isRequestEntry(h)));
  }
  historyByCollection() {
    // grouped in one pass (it was a filter and a sort of the whole history for every collection)
    const groups = new Map<string, HistoryEntry[]>();
    for (const h of this.data.history) if (h.collectionId && isRequestEntry(h)) (groups.get(h.collectionId) ?? groups.set(h.collectionId, []).get(h.collectionId)!).push(h);
    return Object.fromEntries(
      [...groups].map(([c, entries]) => {
        const stats = this.statsOf(entries);
        return [c, { sent: stats.length, failing: stats.filter((x) => !x.lastOk).length }];
      }),
    );
  }
  batch<T>(fn: () => T): T {
    return fn();
  }
  deleteRuns(ids: string[]) {
    for (const id of ids) this.deleteRun(id);
  }
  collectionTimings(collectionId: string, limit = 2000) {
    const out: Array<Record<string, unknown>> = [];
    for (let i = this.data.history.length - 1; i >= 0 && out.length < limit; i--) {
      const h = this.data.history[i]!;
      const t = (h.responseMeta as { timing?: Record<string, unknown> } | undefined)?.timing;
      if (h.collectionId === collectionId && isRequestEntry(h) && t && t.ttfbMs !== undefined) out.push(t);
    }
    return out;
  }
  addTrace(t: TraceMeta) {
    insertByKey(this.data.traces, t, traceKey);
    this.log('traces', t);
    this.cap();
  }
  listTraces(q: ListQuery = {}) {
    return this.page(q.failed ? this.data.traces.filter((t) => t.status !== 'ok') : this.data.traces, q, (t, s) => `${t.name} ${t.status}`.toLowerCase().includes(s));
  }
  getTrace(id: string) {
    return this.data.traces.find((t) => t.id === id);
  }
  addAiCall(c: AiCallRecord) {
    this.data.ai.push(c);
    if (this.data.ai.length > MAX_AI_CALLS) this.data.ai.splice(0, this.data.ai.length - MAX_AI_CALLS);
    this.log('ai', c);
  }
  listAiCalls(q: { since?: string; limit?: number } = {}) {
    const rows = q.since ? this.data.ai.filter((c) => c.at >= q.since!) : this.data.ai;
    return [...rows].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, Math.min(Math.max(q.limit ?? 1000, 1), MAX_AI_CALLS));
  }
  getJudgeCache(key: string) {
    return this.data.judge.get(key);
  }
  putJudgeCache(key: string, doc: string) {
    const judge = this.data.judge;
    judge.set(key, doc);
    // the oldest go first (a Map keeps the order its keys were first set)
    for (const k of judge.keys()) {
      if (judge.size <= 20_000) break;
      judge.delete(k);
    }
    this.log('judge', { id: key, doc });
  }
  clearJudgeCache() {
    const n = this.data.judge.size;
    this.data.judge.clear();
    this.log('judge', { id: '' }, 'clear');
    return n;
  }
  close() {
    // compact
    const lines = [
      ...this.data.history.map((v) => ({ t: 'history', v })),
      ...this.data.runs.map((v) => ({ t: 'runs', v })),
      ...this.data.traces.map((v) => ({ t: 'traces', v })),
      ...this.data.ai.map((v) => ({ t: 'ai', v })),
      ...[...this.data.judge].map(([id, doc]) => ({ t: 'judge', v: { id, doc } })),
    ];
    atomicWrite(this.path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
}

/** A database file opened as it is, to read its tables (history-recovery.ts); undefined when this Node has no SQLite. */
export function openForReading(path: string): SqliteDb | undefined {
  const sqlite = loadSqlite();
  return sqlite ? new sqlite.DatabaseSync(path) : undefined;
}

/** What went wrong opening a database: damaged (not a database, malformed), busy, read-only, or newer than this version reads. */
function classifyOpenError(e: unknown): MetaProblem['code'] {
  const err = e as { message?: string; errcode?: number; details?: { code?: string } };
  if (err?.details?.code === 'newer') return 'newer';
  const msg = String(err?.message ?? '');
  if (err?.errcode === 26 || err?.errcode === 11 || /not a database|malformed|disk image|corrupt/i.test(msg)) return 'damaged';
  if (err?.errcode === 5 || err?.errcode === 6 || /locked|busy/i.test(msg)) return 'locked';
  return 'unavailable';
}

/** Moves a damaged database (and its -wal / -shm files) aside as `database.sqlite.broken-<time>`; the answer is the kept file. */
function setAside(file: string): string {
  const backup = `${file}.broken-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  renameSync(file, backup);
  // the last writes may only be in the -wal: it goes along, for history-recovery.ts
  try {
    if (existsSync(`${file}-wal`)) renameSync(`${file}-wal`, `${backup}-wal`);
  } catch {
    /* held by another program: removed below, or in the way of nothing */
  }
  for (const ext of ['-wal', '-shm']) rmSync(file + ext, { force: true });
  return backup;
}

/**
 * Opens the history store. With `node:sqlite` available it is always the database: a file that is damaged is set aside (kept, and said)
 * and a new one started; one that is locked, read-only or newer than this version reads gets a store in memory with `problem` set — never
 * a second store on disk (metadata.jsonl) that would diverge from the database. Only a Node without `node:sqlite` (or `{ backend: 'jsonl' }`,
 * for tests of that store) uses the JSONL file.
 */
export function openMetaStore(dir: string, o: { backend?: 'jsonl' } = {}): MetaStore {
  const sqlite = o.backend === 'jsonl' ? undefined : loadSqlite();
  if (!sqlite) return new JsonlMetaStore(`${dir}/metadata.jsonl`);
  const file = `${dir}/database.sqlite`;
  try {
    return new SqliteMetaStore(file, sqlite.DatabaseSync);
  } catch (e) {
    const code = classifyOpenError(e);
    const why = (e as Error)?.message ?? String(e);
    if (code === 'damaged' && existsSync(file)) {
      try {
        const backup = setAside(file);
        const fresh = new SqliteMetaStore(file, sqlite.DatabaseSync);
        fresh.problem = { code, backup, message: `The history database was damaged (${why}). It was set aside as ${basename(backup)} and a new one started: History, Runs and Traces start empty. Recover brings back what can still be read.` };
        return fresh;
      } catch {
        /* the folder is not writable either: below */
      }
    }
    const mem = new SqliteMetaStore(':memory:', sqlite.DatabaseSync, dir);
    mem.problem = {
      code,
      message:
        code === 'locked'
          ? `The history database is locked by another program (${why}). History is not saved in this session.`
          : code === 'newer'
            ? `${why}. History is not saved in this session.`
            : `The history database could not be opened (${why}). History is not saved in this session.`,
    };
    return mem;
  }
}
