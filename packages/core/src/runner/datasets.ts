import { CsvReader, csvDelimiter, markdownCells } from '@testpion/shared';
import { assertHostPath, assertUrlAllowed } from '../net/policy.js';
import { appendFileSync, closeSync, createReadStream, existsSync, mkdirSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileLines } from '../util/file-lines.js';
import { dirname, extname, join, relative, sep } from 'node:path';
import { ApsError } from '../errors.js';
import { queryAll } from '../util/jsonpath.js';
import { dbKindOf, dbRecords } from './db-datasets.js';
import { noteOwnChange, plainFileInside } from '../storage/fsutil.js';
import { DATA_FILE, sharedDataFile, sharedDirs } from '../storage/shared-sources.js';
import type { Workspace } from '../model/types.js';
import { BoundedMap } from '../util/collections.js';
import { cursorOf, offsetOfCursor } from '../util/page.js';
import { netFetch } from '../net/proxy.js';

export type DatasetRecord = Record<string, unknown>;

export interface DatasetSource {
  /** Local file (.jsonl, .ndjson, .json, .csv, .md), or a SQLite database (.db, .sqlite, .sqlite3) with `query`. */
  path?: string;
  /** SQL for a SQLite, PostgreSQL or MySQL database: one record per row, columns as fields. Read-only (SELECT / WITH / VALUES). */
  query?: string;
  /** A PostgreSQL or MySQL database: postgres://user:password@host:5432/db or mysql://… (a `path` with such a URL works too). */
  connection?: string;
  /** The name of an OS environment variable holding the connection URL (keeps the password out of files; CI friendly). */
  connectionEnv?: string;
  /** Values for `?` (array) or `:name` / `$name` / `@name` (object) placeholders in `query`. */
  params?: unknown[] | Record<string, unknown>;
  /** Remote JSON / JSONL (API response dataset). */
  url?: string;
  /** JSONPath to the array of records inside a JSON document. */
  recordsPath?: string;
  /** Inline records. */
  records?: DatasetRecord[];
  format?: 'jsonl' | 'json' | 'csv' | 'markdown' | 'sqlite';
  limit?: number;
  offset?: number;
}

/**
 * Stream dataset records without loading large files fully into memory.
 * JSONL and CSV are read line by line; JSON/Markdown are parsed whole (use JSONL for very large datasets).
 */
export async function* readDataset(src: DatasetSource): AsyncGenerator<DatasetRecord> {
  const limit = src.limit ?? Infinity;
  const offset = src.offset ?? 0;
  let i = 0;
  let emitted = 0;
  for await (const r of rawRecords(src)) {
    if (i++ < offset) continue;
    if (emitted >= limit) return;
    emitted++;
    yield r;
  }
}

function formatOf(src: DatasetSource): NonNullable<DatasetSource['format']> {
  if (src.format) return src.format;
  if (src.query) return 'sqlite';
  const ext = extname(src.path ?? new URL(src.url ?? 'http://x/a.json').pathname).toLowerCase();
  if (ext === '.jsonl' || ext === '.ndjson') return 'jsonl';
  if (ext === '.csv' || ext === '.tsv') return 'csv';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (SQLITE_EXT.test(ext)) return 'sqlite';
  return 'json';
}

async function* rawRecords(src: DatasetSource): AsyncGenerator<DatasetRecord> {
  if (src.records) {
    yield* src.records;
    return;
  }
  // a database: a connection URL, given directly, in an OS environment variable, or as the path
  // `env:NAME` as the path (CLI, agents, the app's data box) names the variable too
  const envName = src.connectionEnv ?? (src.path && /^env:[A-Za-z_][A-Za-z0-9_]*$/.test(src.path) ? src.path.slice(4) : undefined);
  const conn = src.connection ?? (envName ? process.env[envName] : undefined) ?? (dbKindOf(src.path) ? src.path : undefined);
  if (envName && !conn)
    throw new ApsError('ConfigurationError', `The environment variable ${envName} is not set: it should hold the database URL`, { suggestions: [`Set ${envName}=postgres://user:password@host:5432/db (or mysql://…) before running.`] });
  if (conn) {
    yield* dbRecords(conn, src.query, src.params);
    return;
  }
  const fmt = formatOf(src);
  if (src.url) {
    await assertUrlAllowed(src.url);
    yield* parseText(await fetchDatasetText(src.url), fmt, src.recordsPath, /\.tsv$/i.test(new URL(src.url).pathname) ? '\t' : undefined);
    return;
  }
  if (!src.path) throw new ApsError('ConfigurationError', 'Dataset needs `path`, `url` or `records`');
  assertHostPath(src.path, 'Data file');
  if (fmt === 'sqlite') {
    yield* sqliteRecords(src.path, src.query, src.params);
    return;
  }
  if (fmt === 'jsonl') {
    const rl = fileLines(src.path);
    let line = 0;
    for await (const l of rl) {
      line++;
      const t = l.trim();
      if (!t || t.startsWith('//')) continue;
      try {
        yield toRecord(JSON.parse(t));
      } catch (e) {
        throw new ApsError('ValidationError', `Invalid JSON on line ${line} of ${src.path}: ${(e as Error).message}`);
      }
    }
    return;
  }
  if (fmt === 'csv') {
    const rl = fileLines(src.path);
    let rows: CsvRows | undefined;
    for await (const l of rl) {
      const rec = (rows ??= new CsvRows(/\.tsv$/i.test(src.path) ? '\t' : csvDelimiter(l))).line(l);
      if (rec) yield rec;
    }
    rows?.end();
    return;
  }
  const text = await readFile(src.path, 'utf8');
  yield* parseText(text, fmt, src.recordsPath);
}

/** The largest dataset read from a URL (it is held in memory whole), and the longest the download may take. */
export const datasetUrlLimits = { maxBytes: 64 * 1024 * 1024, timeoutMs: 60_000 };

/** The text of a dataset URL: an answer that is too large or too slow is refused, not read to the end. */
async function fetchDatasetText(url: string): Promise<string> {
  const { maxBytes, timeoutMs } = datasetUrlLimits;
  const tooLarge = () => new ApsError('ValidationError', `The dataset at the URL is larger than ${Math.round(maxBytes / (1024 * 1024))} MB`, { suggestions: ['Download it to datasets/ and name the file (JSONL and CSV files are read line by line, whatever their size).'] });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await netFetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new ApsError('NetworkError', `Dataset URL returned HTTP ${res.status}`);
    if (Number(res.headers.get('content-length')) > maxBytes) throw tooLarge();
    if (!res.body) return await res.text();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > maxBytes) throw tooLarge();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (e) {
    if (ctrl.signal.aborted && !(e instanceof ApsError)) throw new ApsError('TimeoutError', `The dataset URL did not answer within ${Math.round(timeoutMs / 1000)} s`);
    throw e;
  } finally {
    clearTimeout(timer);
    if (!ctrl.signal.aborted) ctrl.abort(); // (ends a download that was refused part-way)
  }
}

const SQLITE_EXT = /^\.(db|db3|sqlite|sqlite3)$/;

/** Whether a data file is a SQLite database (it needs a query). */
export const isSqliteDataset = (path: string) => SQLITE_EXT.test(extname(path).toLowerCase());

type SqliteStatement = { setReadBigInts?(on: boolean): void; all(...a: unknown[]): unknown[]; iterate?(...a: unknown[]): IterableIterator<unknown>; columns?(): Array<{ name: string }> };
type SqliteModule = { DatabaseSync: new (path: string, opts?: { readOnly?: boolean; open?: boolean }) => { prepare(sql: string): SqliteStatement; close(): void } };

function sqliteModule(): SqliteModule {
  const gbm = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const emit = process.emitWarning;
  process.emitWarning = (() => undefined) as typeof process.emitWarning;
  try {
    const m = gbm?.('node:sqlite') as SqliteModule | undefined;
    if (m?.DatabaseSync) return m;
  } catch {
    /* fall through */
  } finally {
    process.emitWarning = emit;
  }
  throw new ApsError('ConfigurationError', 'SQLite datasets need Node.js 22.5 or newer (node:sqlite)', { suggestions: ['Update Node.js, or export the rows to CSV or JSON.'] });
}

/**
 * Rows of a read-only query on a SQLite database. The database is opened read-only and only
 * SELECT / WITH / VALUES statements are accepted, so a dataset can never change it.
 */
function* sqliteRecords(path: string, query: string | undefined, params?: DatasetSource['params']): Generator<DatasetRecord> {
  const sql = query?.trim().replace(/;\s*$/, '');
  const where = ['In a test file: dataset: { path: app.db, query: "SELECT …" }.', 'With run-collection: --iteration-query "SELECT …".', 'In the app: the query box under the data file in the Collection Runner.'];
  if (!sql) throw new ApsError('ConfigurationError', `${path} is a SQLite database: add a query (for example SELECT * FROM users)`, { suggestions: where });
  if (!/^(select|with|values)\b/i.test(sql) || sql.includes(';'))
    throw new ApsError('ValidationError', 'A dataset query must be one SELECT, WITH or VALUES statement', { why: 'Datasets only read data; the database is opened read-only.', suggestions: ['Write a single SELECT (WITH … SELECT and VALUES work too), without a trailing second statement.'] });
  const { DatabaseSync } = sqliteModule();
  let db: InstanceType<SqliteModule['DatabaseSync']>;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (e) {
    throw new ApsError('ConfigurationError', `Could not open the SQLite database ${path}: ${(e as Error).message}`);
  }
  try {
    let stmt: SqliteStatement;
    try {
      stmt = db.prepare(sql);
    } catch (e) {
      throw new ApsError('ValidationError', `The dataset query failed: ${(e as Error).message}`, { suggestions: ["Check the table and column names; SELECT name FROM sqlite_master WHERE type = 'table' lists the tables."] });
    }
    stmt.setReadBigInts?.(true); // (an integer over 2^53 is an error otherwise)
    const args = params === undefined ? [] : Array.isArray(params) ? params : [params];
    const rows = stmt.iterate ? stmt.iterate(...args) : stmt.all(...args)[Symbol.iterator]();
    for (const row of rows as Iterable<Record<string, unknown>>) {
      // BLOBs become base64 text, integers no number can hold exactly text; numbers, strings and NULL stay as they are
      const rec: DatasetRecord = {};
      for (const [k, v] of Object.entries(row)) rec[k] = v instanceof Uint8Array ? Buffer.from(v).toString('base64') : typeof v === 'bigint' ? (Number.isSafeInteger(Number(v)) ? Number(v) : String(v)) : v;
      yield rec;
    }
  } finally {
    db.close();
  }
}

/** The records of a CSV text, line by line: the first record names the columns. */
class CsvRows {
  private header?: string[];
  private readonly reader: CsvReader;
  constructor(delim: string) {
    this.reader = new CsvReader(delim);
  }
  line(text: string): DatasetRecord | undefined {
    const cells = this.reader.line(text);
    if (!cells || (cells.length === 1 && !cells[0]!.trim())) return undefined;
    if (!this.header) {
      this.header = cells.map((c) => c.trim());
      return undefined;
    }
    const rec: DatasetRecord = {};
    this.header.forEach((h, i) => (rec[h] = coerce(cells[i] ?? '')));
    return rec;
  }
  /** A quote that is never closed holds every row after it: an error, not a dataset that ends early. */
  end(): void {
    const at = this.reader.openedAt;
    if (at) throw new ApsError('ValidationError', `The quote that opens a cell on line ${at} of the CSV is never closed`, { suggestions: ['Close it, or write a quote that belongs to the text twice ("").'] });
  }
}

function* parseText(text: string, fmt: string, recordsPath?: string, delim?: string): Generator<DatasetRecord> {
  if (fmt === 'jsonl') {
    for (const l of text.split(/\r?\n/)) if (l.trim()) yield toRecord(JSON.parse(l));
    return;
  }
  if (fmt === 'markdown') {
    yield* parseMarkdownTable(text);
    return;
  }
  if (fmt === 'csv') {
    const rows = new CsvRows(delim ?? csvDelimiter(text));
    for (const l of text.split(/\r?\n/)) {
      const rec = rows.line(l);
      if (rec) yield rec;
    }
    rows.end();
    return;
  }
  const data = JSON.parse(text.replace(/^\uFEFF/, ''));
  const arr = recordsPath ? queryAll(data, recordsPath).flat() : Array.isArray(data) ? data : Array.isArray(data?.records) ? data.records : Array.isArray(data?.data) ? data.data : [data];
  for (const r of arr) yield toRecord(r);
}

function toRecord(v: unknown): DatasetRecord {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as DatasetRecord) : { input: v };
}

/** CSV text as records of cells (RFC 4180: quoted fields may contain the delimiter, quotes and line breaks); blank lines are skipped. */
export { csvRecords, parseCsvLine } from '@testpion/shared';

function coerce(s: string): unknown {
  const t = s.trim();
  if (t === '') return '';
  // a number when the text is how the number is written: 007, 1.50 and 1.0 stay text (an id, a zip code, a price as it was typed)
  if (/^-?\d+(\.\d+)?$/.test(t) && t.length < 16 && String(Number(t)) === t) return Number(t);
  if (t === 'true' || t === 'false') return t === 'true';
  if (/^[[{]/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      /* keep string */
    }
  }
  return s;
}

function* parseMarkdownTable(md: string): Generator<DatasetRecord> {
  const rows = md
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|'));
  if (rows.length < 2) return;
  const header = markdownCells(rows[0]!);
  // (the line under the header is no row)
  for (const r of rows.slice(markdownCells(rows[1]!).every((x) => /^:?-+:?$/.test(x)) ? 2 : 1)) {
    const c = markdownCells(r);
    const rec: DatasetRecord = {};
    header.forEach((h, i) => (rec[h] = coerce(c[i] ?? '')));
    yield rec;
  }
}

/** Tables and views of a SQLite database (read-only), for suggesting a dataset query. */
export function sqliteTables(path: string): string[] {
  const { DatabaseSync } = sqliteModule();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as Array<{ name: string }>).map((r) => r.name);
  } finally {
    db.close();
  }
}

interface WorkspaceDataset {
  /** Path inside the workspace, e.g. datasets/users.csv (what run_collection's `data` and `-d` take). */
  path: string;
  size: number;
  modified: string;
  format: 'csv' | 'json' | 'jsonl' | 'markdown' | 'sqlite';
  /** SQLite: its tables (a dataset needs a query). */
  tables?: string[];
  /** Given by a shared folder (workspace.json `shared`): its name; `path` is then ../<folder>/datasets/… and the file is read, never written. */
  shared?: string;
}

/**
 * Add one record to a JSONL dataset in the workspace's datasets/ folder, made when missing: a Playground answer
 * worth keeping becomes an evaluation case (its inputs and the answer as `expected`). `name` is a file under
 * datasets/ (`.jsonl` is added when it has no extension). Returns the file and how many records it now has.
 */
export async function appendDatasetRow(
  store: { root: string; path(...p: string[]): string; safePath(rel: string, base?: string): string },
  name: string,
  row: Record<string, unknown>,
): Promise<{ path: string; rows: number }> {
  const clean = name.trim().replace(/^datasets[\\/]/, '');
  if (!clean) throw new ApsError('ValidationError', 'A dataset name is needed');
  const rel = extname(clean) ? clean : `${clean}.jsonl`;
  if (!/\.(jsonl|ndjson)$/i.test(rel)) throw new ApsError('ValidationError', `Records are added to JSONL datasets, not ${extname(rel)}`, { suggestions: ['Use a name ending in .jsonl, or no extension.'] });
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new ApsError('ValidationError', 'A record is an object of fields');
  const file = store.safePath(rel, store.path('datasets'));
  mkdirSync(dirname(file), { recursive: true });
  // a file that does not end in a newline gets one first (the last byte says), then the record; the whole file is
  // never read into memory: the count streams through it
  const size = existsSync(file) ? statSync(file).size : 0;
  let needsNewline = false;
  if (size) {
    const fd = openSync(file, 'r');
    try {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      needsNewline = last[0] !== 0x0a;
    } finally {
      closeSync(fd);
    }
  }
  appendFileSync(file, (needsNewline ? '\n' : '') + JSON.stringify(row) + '\n');
  noteOwnChange(file, { stat: true }); // the app's own change: the views hear of it, the watcher does not report it (by size and time: the file is not read and hashed for every record)
  // the rows are counted once per file; an append that found the file as counted adds one (a loop of appends was a pass over the whole file each)
  const cached = appendedRows.get(file);
  const rows = cached && cached.size === size ? cached.rows + 1 : await countLines(file);
  appendedRows.set(file, { size: statSync(file).size, rows });
  return { path: relative(store.root, file).split(sep).join('/'), rows };
}

/** Size and non-blank line count of a dataset after its last append (so the next append need not count the file again). */
const appendedRows = new BoundedMap<string, { size: number; rows: number }>(64);

/** Non-blank lines of a file, streamed. */
async function countLines(file: string): Promise<number> {
  let n = 0;
  const rl = fileLines(file);
  for await (const l of rl) if (l.trim()) n++;
  return n;
}

/** Data files in the workspace's datasets/ folder (up to three levels deep), newest first. */
/**
 * The data files of datasets/ (newest first, at most 500); with `includeShared`, then those of the shared folders' datasets/
 * (workspace.json `shared`), named by their path from the workspace and marked `shared` (plain files only: a link is skipped).
 */
export function listWorkspaceDatasets(store: { root: string; path(...p: string[]): string; workspace?: Pick<Workspace, 'shared'>; sharedView?: Pick<Workspace, 'shared'> }, opts: { includeShared?: boolean } = {}): WorkspaceDataset[] {
  const root = store.path('datasets');
  const out: WorkspaceDataset[] = [];
  const walk = (dir: string, depth: number, from?: { name: string; dir: string }) => {
    if (!existsSync(dir) || depth > 3) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1, from);
      // inline-*: copies older versions made for evaluation runs
      else if (from && plainFileInside(from.dir, p) === undefined) continue;
      else if (DATA_FILE.test(e.name) && !e.name.startsWith('inline-')) {
        const st = statSync(p);
        const format = formatOf({ path: p });
        let tables: string[] | undefined;
        if (format === 'sqlite')
          try {
            tables = sqliteTables(p);
          } catch {
            tables = [];
          }
        out.push({ path: relative(store.root, p).split(sep).join('/'), size: st.size, modified: st.mtime.toISOString(), format: format === 'markdown' ? 'markdown' : format, ...(tables ? { tables } : {}), ...(from ? { shared: from.name } : {}) });
      }
    }
  };
  walk(root, 0);
  const own = out.sort((a, b) => (a.modified < b.modified ? 1 : -1)).slice(0, 500);
  if (!opts.includeShared || !store.workspace) return own;
  out.length = 0;
  for (const s of sharedDirs(store.sharedView ?? store.workspace, store.root, 'datasets')) walk(s.dir, 0, s);
  return [...own, ...out.sort((a, b) => (a.modified < b.modified ? 1 : -1)).slice(0, 500)];
}

/** A column of a dataset and the kind of value it holds (a hint from the rows read: CSV cells that are all numbers count as numbers). */
interface DatasetColumn {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null' | 'mixed';
}

/** The columns of records in first-seen order, each with the kind of value it holds across the rows. */
export function datasetColumns(rows: DatasetRecord[]): DatasetColumn[] {
  const seen = new Map<string, Set<string>>();
  for (const r of rows)
    for (const [k, v] of Object.entries(r)) {
      const kinds = seen.get(k) ?? new Set<string>();
      seen.set(k, kinds);
      if (v === null || v === undefined || v === '') continue;
      kinds.add(Array.isArray(v) ? 'array' : typeof v === 'object' ? 'object' : typeof v === 'string' ? (/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v.trim()) ? 'numeric-text' : /^(true|false)$/i.test(v.trim()) ? 'boolean-text' : 'string') : typeof v);
    }
  return [...seen].map(([name, kinds]) => {
    if (!kinds.size) return { name, type: 'null' };
    // text that always looks like a number (or true/false) is a number (CSV cells are text)
    const all = [...kinds];
    if (all.every((k) => k === 'numeric-text' || k === 'number')) return { name, type: 'number' };
    if (all.every((k) => k === 'boolean-text' || k === 'boolean')) return { name, type: 'boolean' };
    const plain = new Set(all.map((k) => (k === 'numeric-text' || k === 'boolean-text' ? 'string' : k)));
    return { name, type: plain.size === 1 ? ([...plain][0] as DatasetColumn['type']) : 'mixed' };
  });
}

interface WorkspaceDatasetPreview {
  /** Path inside the workspace (datasets/users.csv). */
  path: string;
  /** The file under datasets/ (users.csv). */
  name: string;
  format: WorkspaceDataset['format'];
  size: number;
  modified: string;
  /** Records in the whole dataset (the rows of the query, for a database). */
  count: number;
  columns: DatasetColumn[];
  /** The records of this page (the first `limit` unless an `offset` or `cursor` was given). */
  rows: DatasetRecord[];
  /** More records follow this page: ask again with `cursor: nextCursor`. */
  truncated: boolean;
  nextCursor?: string;
  /** SQLite: its tables (rows need a `query`). */
  tables?: string[];
  query?: string;
}

/**
 * The first rows of a dataset in the workspace's datasets/ folder with its columns (and their kinds of value) and how
 * many records it holds: what the app's dataset tab, `testpion datasets show` and the read_dataset MCP tool show.
 * `name` is the file under datasets/ (with or without the folder). A SQLite database lists its tables and reads
 * rows only with `query`.
 */
type DatasetStore = { root: string; path(...p: string[]): string; safePath(rel: string, base?: string): string; workspace?: Pick<Workspace, 'shared'>; sharedView?: Pick<Workspace, 'shared'> };

/** The file of a dataset of the workspace by its name (`users.csv`, `datasets/users.csv`, or a shared one by its path). */
export function workspaceDatasetFile(store: DatasetStore, name: string): { file: string; clean: string } {
  const clean = String(name ?? '')
    .trim()
    .replace(/^datasets[\/]/, '');
  if (!clean) throw new ApsError('ValidationError', 'A dataset name is needed', { suggestions: ['Name a file of the datasets/ folder, e.g. users.csv (list_datasets / `testpion datasets` show them).'] });
  // one a shared folder gives: ../platform-shared/datasets/users.csv (read there, never written)
  const shared = clean.startsWith('../') && store.workspace ? sharedDataFile({ root: store.root, workspace: store.workspace, sharedView: store.sharedView }, clean) : undefined;
  if (clean.startsWith('../') && !shared) throw new ApsError('ValidationError', `No shared dataset ${clean}`, { suggestions: ['`testpion datasets` (or the list_datasets tool) lists the datasets, the shared ones by their path.'] });
  const file = shared ?? store.safePath(clean, store.path('datasets'));
  if (!existsSync(file)) throw new ApsError('ValidationError', `No dataset datasets/${clean}`, { suggestions: ['`testpion datasets` (or the list_datasets tool) lists the datasets of the workspace.'] });
  return { file, clean };
}

export async function readWorkspaceDataset(store: { root: string; path(...p: string[]): string; safePath(rel: string, base?: string): string; workspace?: Pick<Workspace, 'shared'>; sharedView?: Pick<Workspace, 'shared'> }, name: string, opts: { limit?: number; query?: string; cursor?: string | number; offset?: number } = {}): Promise<WorkspaceDatasetPreview> {
  const { file, clean } = workspaceDatasetFile(store, name);
  const st = statSync(file);
  const format = formatOf({ path: file });
  const limit = Math.max(0, Math.min(Number(opts.limit ?? 200) || 200, 10_000));
  const offset = opts.cursor !== undefined ? offsetOfCursor(opts.cursor) : Math.max(0, Math.floor(opts.offset ?? 0));
  const base = { path: relative(store.root, file).split(sep).join('/'), name: clean.split('\\').join('/'), format: format === 'markdown' ? ('markdown' as const) : format, size: st.size, modified: st.mtime.toISOString() };
  if (format === 'sqlite') {
    let tables: string[] = [];
    try {
      tables = sqliteTables(file);
    } catch {
      /* unreadable database: no tables */
    }
    if (!opts.query) return { ...base, count: 0, columns: [], rows: [], truncated: false, tables, query: '' };
  }
  const rows: DatasetRecord[] = [];
  let count = 0;
  for await (const r of readDataset({ path: file, query: opts.query })) {
    if (count >= offset && rows.length < limit) rows.push(r);
    count++;
  }
  const truncated = offset + rows.length < count;
  return { ...base, count, columns: datasetColumns(rows), rows, truncated, ...(truncated ? { nextCursor: cursorOf(offset + rows.length) } : {}), ...(format === 'sqlite' ? { tables: sqliteTables(file), query: opts.query } : {}) };
}
