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
import { dbKindOf, redactDbUrl, type DbKind } from '../runner/db-datasets.js';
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
      const r: unknown = await pool.query({ text: sql, values, query_timeout: timeoutMs } as never);
      const one = (Array.isArray(r) ? r[r.length - 1] : r) as { rows?: unknown; rowCount?: number | null };
      const rows = plain(one.rows);
      return { rows, rowCount: one.rowCount ?? rows.length };
    },
    end: () => pool.end().catch(() => undefined),
  };
};

const mysqlPool: SqlPoolFactory = async (url, o) => {
  const mysql = await import('mysql2/promise');
  const pool = mysql.createPool({ uri: url.replace(/^mariadb:/i, 'mysql:'), connectionLimit: o.max, connectTimeout: 15_000, namedPlaceholders: true, dateStrings: false });
  if (o.readOnly) (pool as unknown as { on(e: string, f: (c: { query(sql: string, cb?: () => void): void }) => void): void }).on('connection', (c) => c.query('SET SESSION TRANSACTION READ ONLY', () => undefined));
  return {
    query: async (sql, params, timeoutMs) => {
      const [res] = await pool.query({ sql, timeout: timeoutMs, namedPlaceholders: !!params && !Array.isArray(params) } as never, params as never);
      if (Array.isArray(res)) {
        const rows = plain(res);
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: Number((res as { affectedRows?: number }).affectedRows ?? 0) };
    },
    end: () => pool.end().catch(() => undefined),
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

const READS = /^\s*(?:\(\s*)*(select|with|values|show|table|explain|describe|desc)\b/i;

/** One statement that only reads (comments and a closing semicolon aside). */
export function isReadOnlySql(sql: string): boolean {
  const s = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .trim()
    .replace(/;\s*$/, '');
  if (!READS.test(s)) return false;
  // a second statement, or a WITH that writes
  const bare = s.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
  return !bare.includes(';') && !/\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|call)\b/i.test(/^\s*with\b/i.test(bare) ? bare : '');
}

function connectionOf(test: SqlTest, scope: { resolve(text: string): string }): { url: string; kind: DbKind } {
  const url = (test.connectionEnv ? process.env[test.connectionEnv] : undefined) ?? (test.connection ? scope.resolve(test.connection) : undefined);
  if (!url) throw new ApsError('ConfigurationError', test.connectionEnv ? `The environment variable ${test.connectionEnv} (the database connection of "${test.name}") is not set` : `The sql step "${test.name}" needs connection: a postgres:// or mysql:// URL`);
  const kind = dbKindOf(url);
  if (!kind) throw new ApsError('ConfigurationError', `The connection of "${test.name}" must be a postgres:// or mysql:// URL, not ${redactDbUrl(url).slice(0, 60)}`);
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
    if (!write && !isReadOnlySql(query))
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
    if (!test.write && !isReadOnlySql(sql)) throw new ApsError('ValidationError', `The sql step "${test.name}" would change data after its variables were filled in: say write: true if that is meant`);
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
