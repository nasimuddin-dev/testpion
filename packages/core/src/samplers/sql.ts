/**
 * The SQL step: one query or statement on PostgreSQL or MySQL / MariaDB, as a step of a flow and so as a load target.
 *
 *   - name: Orders of a customer
 *     type: sql
 *     connection: "{{DATABASE_URL}}"            # or connectionEnv: DATABASE_URL (an OS environment variable)
 *     query: select id, total from orders where customer = $1
 *     params: ["{{customerId}}"]
 *     extract: { first: "$.rows[0].id" }
 *     assertions: [{ type: equals, path: $.rowCount, expected: 3 }]
 *
 * A step reads unless it says `write: true`: without it only SELECT / WITH / VALUES / SHOW / TABLE / EXPLAIN are sent,
 * on connections the server itself holds read-only. A writing step is a data-changing step: a production environment
 * asks first, like for a POST. Connections are pooled for the run (under load: shared by the virtual users).
 */
import { ApsError } from '../errors.js';
import { assertUrlAllowed } from '../net/policy.js';
import { dbKindOf, redactDbUrl, refusedConnectionParams, type DbKind } from '../runner/db-datasets.js';
import type { TestBase } from '../model/types.js';
import type { Sampler } from '../runner/samplers.js';

export interface SqlTest extends TestBase {
  type: 'sql';
  /** postgres://user:password@host:5432/db or mysql://… (use {{variables}} for the password). */
  connection?: string;
  /** Or the name of an OS environment variable that holds the URL. */
  connectionEnv?: string;
  query: string;
  /** PostgreSQL: values for $1, $2 …; MySQL: for ?, or a map for :name. */
  params?: unknown[] | Record<string, unknown>;
  /** The statement changes data (INSERT, UPDATE, DELETE, DDL, a procedure). */
  write?: boolean;
  /** The most rows kept in the result (default 1000; rowCount is always the whole count). */
  maxRows?: number;
}

export interface SqlResult {
  rows: Array<Record<string, unknown>>;
  rowCount: number;
}

/** A pool of connections to one database, read-only or not. */
export interface SqlPool {
  query(sql: string, params: unknown[] | Record<string, unknown> | undefined, timeoutMs: number): Promise<SqlResult>;
  end(): Promise<void>;
}

export type SqlPoolFactory = (url: string, o: { readOnly: boolean; max: number }) => SqlPool | Promise<SqlPool>;

/** A value as JSON: dates as ISO text, binary as base64, big integers as numbers when they fit. */
function cell(v: unknown): unknown {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString();
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v).toString('base64');
  if (typeof v === 'bigint') return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(v) : v.toString();
  return v;
}
const plain = (rows: unknown): Array<Record<string, unknown>> => (Array.isArray(rows) ? rows.map((r) => Object.fromEntries(Object.entries(r as Record<string, unknown>).map(([k, v]) => [k, cell(v)]))) : []);

const postgresPool: SqlPoolFactory = async (url, o) => {
  const pg = (await import('pg')).default;
  const pool = new pg.Pool({ connectionString: url, max: o.max, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 15_000, allowExitOnIdle: true } as never);
  // the server holds the session read-only: a statement that slipped past the check is refused there
  if (o.readOnly) pool.on('connect', (client) => void client.query('SET default_transaction_read_only = on').catch(() => undefined));
  pool.on('error', () => undefined);
  return {
    query: async (sql, params, timeoutMs) => {
      const values = params === undefined ? [] : Array.isArray(params) ? params : Object.values(params);
      const result = (r: unknown): SqlResult => {
        const one = (Array.isArray(r) ? r[r.length - 1] : r) as { rows?: unknown; rowCount?: number | null };
        const rows = plain(one.rows);
        return { rows, rowCount: one.rowCount ?? rows.length };
      };
      if (!o.readOnly) return result(await pool.query({ text: sql, values, query_timeout: timeoutMs } as never));
      // a reading step: its one statement runs in a read-only transaction of its own, which is then given up. The session
      // setting above can be changed by a statement; a transaction that began read-only cannot be made to write.
      const client = (await pool.connect()) as unknown as { query(q: { text: string; values?: unknown[]; query_timeout: number }): Promise<unknown>; release(err?: Error): void };
      let broken: Error | undefined;
      try {
        await client.query({ text: 'BEGIN READ ONLY', query_timeout: timeoutMs });
        return result(await client.query({ text: sql, values, query_timeout: timeoutMs }));
      } finally {
        // (a connection whose transaction could not be ended is closed, not handed to the next step)
        await client.query({ text: 'ROLLBACK', query_timeout: 5000 }).catch((e: unknown) => void (broken = e instanceof Error ? e : new Error(String(e))));
        client.release(broken);
      }
    },
    end: () => pool.end().catch(() => undefined),
  };
};

const mysqlPool: SqlPoolFactory = async (url, o) => {
  const mysql = await import('mysql2/promise');
  const pool = mysql.createPool({ uri: url.replace(/^mariadb:/i, 'mysql:'), connectionLimit: o.max, connectTimeout: 15_000, namedPlaceholders: true, dateStrings: false });
  if (o.readOnly) (pool as unknown as { on(e: string, f: (c: { query(sql: string, cb?: () => void): void }) => void): void }).on('connection', (c) => c.query('SET SESSION TRANSACTION READ ONLY', () => undefined));
  return mysqlPoolOver(pool as unknown as MysqlPoolLike, o.readOnly);
};

/** What the MySQL pool here needs of the driver's pool. */
export interface MysqlConnLike {
  query(sql: unknown, params?: unknown): Promise<unknown[]>;
  release(): void;
  destroy(): void;
}
export interface MysqlPoolLike {
  query(sql: unknown, params?: unknown): Promise<unknown[]>;
  getConnection(): Promise<MysqlConnLike>;
  end(): Promise<unknown>;
}

/** The pool a sql step uses, over the driver's pool (apart from it, so the read-only path is tested without a server). */
export function mysqlPoolOver(pool: MysqlPoolLike, readOnly: boolean): SqlPool {
  const o = { readOnly };
  return {
    query: async (sql, params, timeoutMs) => {
      const result = (res: unknown): SqlResult => {
        if (Array.isArray(res)) {
          const rows = plain(res);
          return { rows, rowCount: rows.length };
        }
        return { rows: [], rowCount: Number((res as { affectedRows?: number }).affectedRows ?? 0) };
      };
      const statement = { sql, timeout: timeoutMs, namedPlaceholders: !!params && !Array.isArray(params) };
      if (!o.readOnly) return result((await pool.query(statement as never, params as never))[0]);
      // a reading step: its one statement runs in a read-only transaction of its own, which is then given up
      const conn = await pool.getConnection();
      let broken = false;
      try {
        await conn.query('START TRANSACTION READ ONLY');
        return result((await conn.query(statement as never, params as never))[0]);
      } finally {
        await conn.query('ROLLBACK').catch(() => void (broken = true));
        // (a connection whose transaction could not be ended is closed, not handed to the next step)
        if (broken) conn.destroy();
        else conn.release();
      }
    },
    end: () => pool.end().then(() => undefined, () => undefined),
  };
};

const factories: Record<DbKind, SqlPoolFactory> = { postgres: postgresPool, mysql: mysqlPool };

/** Replace how pools are made (tests use an in-memory database). Returns a function that puts the real one back. */
export function setSqlPoolFactory(kind: DbKind, factory: SqlPoolFactory): () => void {
  const before = factories[kind];
  factories[kind] = factory;
  return () => {
    factories[kind] = before;
  };
}

/** The pools of one run (or one engine context): a pool for each database and way of using it, closed together. */
export class SqlPools {
  private pools = new Map<string, Promise<SqlPool>>();
  private idle?: ReturnType<typeof setTimeout>;
  /** `idleMs`: close everything after this long without a query (for holders nobody disposes). */
  constructor(private idleMs?: number) {}

  get(kind: DbKind, url: string, readOnly: boolean): Promise<SqlPool> {
    const key = `${readOnly ? 'r' : 'w'} ${url}`;
    let p = this.pools.get(key);
    if (!p) {
      p = Promise.resolve(factories[kind](url, { readOnly, max: 10 }));
      this.pools.set(key, p);
      p.catch(() => this.pools.delete(key));
    }
    if (this.idleMs) {
      clearTimeout(this.idle);
      this.idle = setTimeout(() => void this.closeAll(), this.idleMs);
      (this.idle as { unref?: () => void }).unref?.();
    }
    return p;
  }

  async closeAll(): Promise<void> {
    clearTimeout(this.idle);
    const all = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(all.map((p) => p.then((x) => x.end()).catch(() => undefined)));
  }
}

/** For services without pools of their own: closed after two seconds without a query. */
const sharedPools = new SqlPools(2000);

/** What a statement is made of once its texts, quoted names and comments are out of the way: words (lower case) and signs. */
type SqlToken = { word: string } | { sign: string } | { quoted: true };

/**
 * A statement read the way one database reads it. PostgreSQL and MySQL disagree on where a text or a comment ends
 * ($tag$ … $tag$, a backtick, `#`, `--x`, a comment inside a comment), so each is read by its own rules. `undefined`: it
 * cannot be read safely: a text or comment that never ends; a backslash before a quote, which ends the text or not
 * depending on a server setting; a comment the server acts on (MySQL's executable comments and hints, which open with
 * a slash, a star and then ! or +).
 */
function sqlTokens(sql: string, kind: DbKind): SqlToken[] | undefined {
  const out: SqlToken[] = [];
  const n = sql.length;
  let i = 0;
  const wordStart = /[A-Za-z_\u0080-￿]/;
  const wordPart = /[A-Za-z0-9_$\u0080-￿]/;
  while (i < n) {
    const c = sql[i]!;
    const d = sql[i + 1];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    // a comment to the end of the line: -- (MySQL: only before a space or the end), and MySQL's #
    if ((c === '-' && d === '-' && (kind === 'postgres' || i + 2 >= n || sql.charCodeAt(i + 2) <= 32)) || (c === '#' && kind === 'mysql')) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c === '/' && d === '*') {
      // (MariaDB's own executable comments open with M! after the star)
      if (sql[i + 2] === '!' || sql[i + 2] === '+' || (sql[i + 2] === 'M' && sql[i + 3] === '!')) return undefined;
      // PostgreSQL: a comment inside a comment is part of it; MySQL: the first */ ends it
      let depth = 1;
      let j = i + 2;
      for (; j < n && depth > 0; j++) {
        if (sql[j] === '*' && sql[j + 1] === '/') {
          depth--;
          j++;
        } else if (kind === 'postgres' && sql[j] === '/' && sql[j + 1] === '*') {
          depth++;
          j++;
        }
      }
      if (depth > 0) return undefined;
      i = j;
      continue;
    }
    // a text ('…'), a quoted name ("…"; MySQL also `…`): the quote written twice is the quote itself
    if (c === "'" || c === '"' || (c === '`' && kind === 'mysql')) {
      let j = i + 1;
      for (; ; j++) {
        if (j >= n) return undefined;
        if (sql[j] === '\\' && sql[j + 1] === c) return undefined;
        if (sql[j] === c) {
          if (sql[j + 1] === c) j++;
          else break;
        }
      }
      out.push({ quoted: true });
      i = j + 1;
      continue;
    }
    // PostgreSQL: $$ … $$ and $tag$ … $tag$ ($1 is a placeholder)
    if (c === '$' && kind === 'postgres') {
      const m = /^\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/.exec(sql.slice(i, i + 80));
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length);
        if (end < 0) return undefined;
        out.push({ quoted: true });
        i = end + m[0].length;
        continue;
      }
    }
    if (wordStart.test(c)) {
      let j = i + 1;
      while (j < n && wordPart.test(sql[j]!)) j++;
      out.push({ word: sql.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      // (digits and points only: a word right after a number, as in `1.into`, stays a word)
      let j = i + 1;
      while (j < n && /[0-9.]/.test(sql[j]!)) j++;
      out.push({ sign: '0' });
      i = j;
      continue;
    }
    out.push({ sign: c });
    i++;
  }
  return out;
}

const isWord = (t: SqlToken | undefined, ...words: string[]): boolean => !!t && 'word' in t && words.includes(t.word);
const isSign = (t: SqlToken | undefined, sign: string): boolean => !!t && 'sign' in t && t.sign === sign;

/** What a reading statement starts with. */
const READ_STARTS = ['select', 'with', 'values', 'show', 'table', 'explain', 'describe', 'desc'];
/**
 * Words a reading statement never has outside its texts and quoted names: what changes data inside a WITH or behind an
 * EXPLAIN ANALYZE, SELECT … INTO (a new table; MySQL: a file), locks, and the words that end or leave a transaction.
 * (BEGIN, START and SET are not here: they only do something at the start of a statement, where only the words above
 * are let through, and `SHOW CHARACTER SET` or a column named `start` are ordinary reads.)
 */
const NEVER = ['insert', 'update', 'delete', 'merge', 'into', 'drop', 'alter', 'create', 'truncate', 'grant', 'revoke', 'call', 'do', 'copy', 'lock', 'commit', 'rollback'];

function readsOnly(sql: string, kind: DbKind): boolean {
  const all = sqlTokens(sql, kind);
  if (!all) return false;
  // one statement: a closing semicolon is fine, a second statement is not (without parameters PostgreSQL would run every one)
  const semi = all.findIndex((t) => isSign(t, ';'));
  if (semi >= 0 && semi !== all.length - 1) return false;
  const t = semi >= 0 ? all.slice(0, -1) : all;
  let at = 0;
  while (isSign(t[at], '(')) at++;
  if (!isWord(t[at], ...READ_STARTS)) return false;
  if (t.some((x) => isWord(x, ...NEVER))) return false;
  if (isWord(t[at], 'explain') && t.some((x) => isWord(x, 'analyze'))) {
    // EXPLAIN ANALYZE runs the statement: only a reading one. After the options: (analyze, buffers), ANALYZE VERBOSE, FORMAT=…
    let i = at + 1;
    if (isSign(t[i], '(')) {
      let depth = 0;
      for (; i < t.length; i++) {
        if (isSign(t[i], '(')) depth++;
        else if (isSign(t[i], ')') && --depth === 0) break;
      }
      i++;
    }
    for (;;) {
      if (isWord(t[i], 'analyze', 'verbose')) i++;
      else if (isWord(t[i], 'format')) i += isSign(t[i + 1], '=') ? 3 : 2;
      else break;
    }
    while (isSign(t[i], '(')) i++;
    if (!isWord(t[i], 'select', 'with', 'values', 'table')) return false;
  }
  return true;
}

/**
 * One statement that only reads (comments and a closing semicolon aside). `kind`: the database it is for; without it (the
 * connection is a variable, not known yet) the statement must read by the rules of both, so a text one of them ends
 * earlier than the other cannot hide a second statement.
 */
export function isReadOnlySql(sql: string, kind?: DbKind): boolean {
  return kind ? readsOnly(sql, kind) : readsOnly(sql, 'postgres') && readsOnly(sql, 'mysql');
}

function connectionOf(test: SqlTest, scope: { resolve(text: string): string }): { url: string; kind: DbKind } {
  const url = (test.connectionEnv ? process.env[test.connectionEnv] : undefined) ?? (test.connection ? scope.resolve(test.connection) : undefined);
  if (!url) throw new ApsError('ConfigurationError', test.connectionEnv ? `The environment variable ${test.connectionEnv} (the database connection of "${test.name}") is not set` : `The sql step "${test.name}" needs connection: a postgres:// or mysql:// URL`);
  const kind = dbKindOf(url);
  if (!kind) throw new ApsError('ConfigurationError', `The connection of "${test.name}" must be a postgres:// or mysql:// URL, not ${redactDbUrl(url).slice(0, 60)}`);
  // the drivers connect to ?host= / ?hostaddr= / ?socketPath= when the query has them, not to the host the safeguards look at
  let query: URLSearchParams;
  try {
    query = new URL(asHttp(url)).searchParams;
  } catch {
    throw new ApsError('ConfigurationError', `The connection of "${test.name}" is not a URL the database host can be read from: ${redactDbUrl(url).slice(0, 60)}`);
  }
  const refused = refusedConnectionParams(query);
  if (refused.length)
    throw new ApsError('ConfigurationError', `The connection of "${test.name}" sets ${refused.join(', ')} after the ? of its URL, which is refused: put the host and port in the URL itself (postgres://user:password@host:5432/db)`, {
      why: 'The database driver would connect to the host, address or socket named there (or run several statements in one query), not to the host of the URL, which is the one the network safeguards check.',
    });
  return { url: url.trim(), kind };
}

const asHttp = (url: string) => url.trim().replace(/^[a-z]+:/i, 'http:');

export const sqlSampler: Sampler<SqlTest> = {
  type: 'sql',
  aliases: ['jdbc'],
  summary: 'sql (a query or statement on PostgreSQL or MySQL)',
  read(raw, where) {
    const query = raw.query ?? raw.sql ?? raw.statement;
    if (typeof query !== 'string' || !query.trim()) throw new ApsError('ConfigurationError', `A sql step needs query: the statement to run ${where}`);
    if (!raw.connection && !raw.connectionEnv) throw new ApsError('ConfigurationError', `A sql step needs connection: (a postgres:// or mysql:// URL, e.g. "{{DATABASE_URL}}") or connectionEnv: (an environment variable that holds it) ${where}`);
    const write = raw.write === true || raw.write === 'true';
    // (a connection written in the step says which database reads the statement; a variable does not, yet)
    if (!write && !isReadOnlySql(query, typeof raw.connection === 'string' ? dbKindOf(raw.connection) : undefined))
      throw new ApsError('ConfigurationError', `The sql step changes data (or is more than one statement): say write: true if that is meant ${where}`, {
        why: 'A sql step only reads unless it says otherwise; a writing step is asked about before it runs on a production environment.',
      });
    if (raw.params !== undefined && (typeof raw.params !== 'object' || raw.params === null)) throw new ApsError('ConfigurationError', `params: is a list of values ($1, $2 … or ?) or a map (:name) ${where}`);
    const maxRows = raw.maxRows === undefined ? undefined : Number(raw.maxRows);
    if (maxRows !== undefined && (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 100_000)) throw new ApsError('ConfigurationError', `maxRows: is how many rows the result keeps (1 to 100000) ${where}`);
    return {
      ...(raw.connection ? { connection: String(raw.connection) } : {}),
      ...(raw.connectionEnv ? { connectionEnv: String(raw.connectionEnv) } : {}),
      query,
      ...(raw.params !== undefined ? { params: raw.params } : {}),
      ...(write ? { write: true } : {}),
      ...(maxRows ? { maxRows } : {}),
    };
  },
  async run(test, scope, svc, span, signal) {
    const { url, kind } = connectionOf(test, scope);
    const shown = redactDbUrl(url);
    const sql = scope.resolve(test.query);
    // the variables are in now: what is sent must still only read
    if (!test.write && !isReadOnlySql(sql, kind)) throw new ApsError('ValidationError', `The sql step "${test.name}" would change data (or is more than one statement) after its variables were filled in: say write: true if that is meant`);
    const params = test.params === undefined ? undefined : (scope.resolveDeep(test.params) as SqlTest['params']);
    await assertUrlAllowed(new URL(asHttp(url)));
    const s = span.child(`${kind} ${test.write ? 'statement' : 'query'}`, 'internal', { attributes: { database: shown } });
    const t0 = performance.now();
    try {
      const pool = await (svc.sqlPools ?? sharedPools).get(kind, url, !test.write);
      if (signal.aborted) throw new ApsError('CancelledError', 'Cancelled');
      const r = await pool.query(sql, params, test.timeoutMs ?? svc.defaultTimeoutMs);
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      const max = test.maxRows ?? 1000;
      const body = { rows: r.rows.slice(0, max), rowCount: r.rowCount, ...(r.rows.length > max ? { truncated: true } : {}) };
      const text = JSON.stringify(body);
      s.setAttributes({ rowCount: r.rowCount, durationMs: ms });
      s.end({ status: 'ok', output: svc.redactor.redactString(text.slice(0, 16_000)) });
      return { ctx: { status: 200, body, text, latencyMs: ms }, input: `${kind} ${shown}: ${sql.replace(/\s+/g, ' ').slice(0, 200)}`, output: svc.redactor.redactString(text.slice(0, 20_000)), metadata: { database: shown, rowCount: r.rowCount, ...(test.write ? { write: true } : {}) } };
    } catch (e) {
      s.fail(e);
      if (e instanceof ApsError) throw e;
      const msg = (e as Error).message;
      const connect = /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|password authentication|Access denied|getaddrinfo|Connection terminated|timeout expired/i.test(msg);
      const timeout = /timeout|canceling statement|max_execution_time/i.test(msg) && !connect;
      throw new ApsError(connect ? 'NetworkError' : timeout ? 'TimeoutError' : 'ValidationError', `${kind === 'postgres' ? 'PostgreSQL' : 'MySQL'} ${connect ? `could not be reached at ${shown}` : timeout ? 'did not answer in time' : 'refused the statement'}: ${msg}`);
    }
  },
  production: (test) => ({ action: `SQL ${test.write ? 'statement' : 'query'} "${test.name}"`, changesData: !!test.write }),
  targets(test, resolve) {
    const url = (test.connectionEnv ? process.env[test.connectionEnv] : undefined) ?? (test.connection ? resolve(test.connection) : undefined);
    return url && dbKindOf(url) ? [asHttp(url).replace(/\/\/[^@/]*@/, '//').replace(/[?#].*$/, '')] : [];
  },
};
