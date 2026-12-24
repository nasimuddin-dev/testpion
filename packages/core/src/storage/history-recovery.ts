/**
 * What a damaged history database still holds. A `database.sqlite` that cannot be used is set aside as
 * `database.sqlite.broken-<time>` and a new one starts empty; most of the old rows are usually still readable, and the
 * files they point at (runs/, traces/, payloads/) were never damaged. Recovering reads a copy of the set-aside file row by
 * row, from the start and from the end past the damaged pages, adds what the current history does not have, and lists
 * every finished run whose folder is there, whatever the database says. Nothing in the current history is replaced.
 *
 * Until it is recovered (or 30 days old) the cleaner leaves unlisted response bodies alone: rows of the set-aside file
 * may point at them (housekeeping.ts).
 */
import { copyFileSync, existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ApsError } from '../errors.js';
import { readRunSummary } from '../runner/run-records.js';
import { historyRow, openForReading, traceRow } from './metastore.js';
import type { HistoryEntry } from '../model/types.js';
import type { AiCallRecord } from './ai-usage.js';
import type { WorkspaceStore } from './workspace.js';

const SET_ASIDE = /^database\.sqlite\.broken-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;
const KEEP_MS = 30 * 86_400_000;

export interface SetAsideHistory {
  /** The file's name in the workspace folder. */
  file: string;
  /** When it was set aside (ISO). */
  at: string;
  bytes: number;
}

export interface HistoryRecovery {
  /** The files that were read, and what came back from them. */
  files: Array<{ file: string; readable: boolean; damagedParts: boolean }>;
  history: number;
  traces: number;
  runs: number;
  aiCalls: number;
}

/** The damaged databases set aside in a workspace that were not recovered yet, newest first; `now`: only those the cleaner still waits for (30 days). */
export function setAsideHistories(root: string, now?: number): SetAsideHistory[] {
  const out: SetAsideHistory[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return out;
  }
  for (const file of names) {
    const m = SET_ASIDE.exec(file);
    if (!m) continue;
    const at = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
    if (now !== undefined && now - Date.parse(at) > KEEP_MS) continue;
    try {
      out.push({ file, at, bytes: statSync(join(root, file)).size });
    } catch {
      /* gone meanwhile */
    }
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

type Row = Record<string, unknown>;
type Reader = NonNullable<ReturnType<typeof openForReading>>;

const PAGE = 200;

/**
 * Every row of a table that can be read. A damaged page ends a scan, so the table is read forward until it fails and then
 * backward from its end: what is lost is what lies between.
 */
function readableRows(db: Reader, table: string, each: (r: Row) => void): { damaged: boolean } {
  let low: number | undefined;
  try {
    for (;;) {
      const rows = (
        low === undefined
          ? db.prepare(`SELECT rowid AS _at, * FROM ${table} ORDER BY rowid LIMIT ${PAGE}`).all()
          : db.prepare(`SELECT rowid AS _at, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`).all(low)
      ) as Row[];
      rows.forEach(each);
      if (rows.length < PAGE) return { damaged: false };
      low = Number(rows.at(-1)!._at);
    }
  } catch (e) {
    if (/no such table/i.test((e as Error).message)) return { damaged: false };
  }
  let high: number | undefined;
  // smaller steps: a page of rows that ends in the damage gives none of them
  for (let size = PAGE; size >= 1;)
    try {
      const after = low ?? Number.MIN_SAFE_INTEGER;
      const rows = (
        high === undefined
          ? db.prepare(`SELECT rowid AS _at, * FROM ${table} WHERE rowid > ? ORDER BY rowid DESC LIMIT ${size}`).all(after)
          : db.prepare(`SELECT rowid AS _at, * FROM ${table} WHERE rowid > ? AND rowid < ? ORDER BY rowid DESC LIMIT ${size}`).all(after, high)
      ) as Row[];
      rows.forEach(each);
      if (rows.length < size) break;
      high = Number(rows.at(-1)!._at);
    } catch {
      size = Math.floor(size / 5);
    }
  return { damaged: true };
}

/** Bring back what the set-aside databases and the run folders still hold. */
export function recoverHistory(store: WorkspaceStore): HistoryRecovery {
  if (store.meta.problem && store.meta.problem.code !== 'damaged')
    throw new ApsError('ConfigurationError', `${store.meta.problem.message} Recover the old history when it can be opened.`, { suggestions: [] });
  const files = setAsideHistories(store.root);
  const out: HistoryRecovery = { files: [], history: 0, traces: 0, runs: 0, aiCalls: 0 };
  const calls = new Set(store.meta.listAiCalls({ limit: 1_000_000 }).map((c) => c.id));
  for (const { file } of files) out.files.push(recoverOne(store, file, calls, out));
  // a finished run has its summary in its folder: the database only lists it
  const known = store.meta.referencedFiles().runIds;
  const runs = store.path('runs');
  if (existsSync(runs))
    store.meta.batch(() => {
      for (const e of readdirSync(runs, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.') || known.has(e.name)) continue;
        try {
          const s = readRunSummary(store, e.name);
          if (!s || s.runId !== e.name) continue;
          store.meta.addRun(s, join(runs, e.name));
          out.runs++;
        } catch {
          /* a damaged summary: the run stays unlisted */
        }
      }
    });
  return out;
}

function recoverOne(store: WorkspaceStore, file: string, calls: Set<string>, out: HistoryRecovery): HistoryRecovery['files'][number] {
  const kept = join(store.root, file);
  // a copy is read: opening a database can write to it, and the original is what a repair tool would need
  const work = `${kept}.reading`;
  const parts = ['', '-wal'];
  let db: Reader | undefined;
  let readable = false;
  let damaged = false;
  try {
    for (const p of parts) if (existsSync(kept + p)) copyFileSync(kept + p, work + p);
    db = openForReading(work);
    if (db) {
      const reader = db;
      const table = (name: string, add: (r: Row) => boolean): number => {
        let n = 0;
        store.meta.batch(() => {
          const r = readableRows(reader, name, (row) => {
            readable = true;
            try {
              if (add(row)) n++;
            } catch {
              /* a row whose content is broken */
            }
          });
          damaged ||= r.damaged;
        });
        return n;
      };
      out.history += table('history', (r) => {
        const e: HistoryEntry = historyRow(r);
        if (!e.id || !e.timestamp || store.meta.getHistory(e.id)) return false;
        store.meta.addHistory(e);
        return true;
      });
      out.traces += table('traces', (r) => {
        const t = traceRow(r);
        // a trace is its file: a row without one opens nothing
        if (!t.id || store.meta.getTrace(t.id) || !existsSync(join(store.root, t.path))) return false;
        store.meta.addTrace(t);
        return true;
      });
      out.aiCalls += table('ai_calls', (r) => {
        const c = JSON.parse(String(r.doc)) as AiCallRecord;
        if (!c?.id || calls.has(c.id)) return false;
        calls.add(c.id);
        store.meta.addAiCall(c);
        return true;
      });
    }
  } catch {
    /* not a database any more: the run folders below still bring the runs back */
  } finally {
    try {
      db?.close();
    } catch {
      /* it never opened */
    }
    for (const p of [...parts, '-shm']) rmSync(work + p, { force: true });
  }
  // done with: kept under another name, so it is not offered again (housekeeping deletes it after 30 days)
  for (const p of parts) if (existsSync(kept + p)) renameSync(kept + p, `${kept.replace('.broken-', '.recovered-')}${p}`);
  return { file, readable, damagedParts: damaged || !readable };
}

/** Remove the set-aside databases that were recovered more than 30 days ago (the cleaner calls it). */
export function expireRecovered(root: string, now = Date.now()): void {
  let names: string[] = [];
  try {
    names = readdirSync(root).filter((f) => f.startsWith('database.sqlite.recovered-'));
  } catch {
    return;
  }
  for (const f of names) {
    const m = SET_ASIDE.exec(f.replace('.recovered-', '.broken-').replace(/-wal$/, ''));
    if (m && now - Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) > KEEP_MS) rmSync(join(root, f), { force: true });
  }
}
