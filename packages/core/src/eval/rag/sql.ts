/**
 * Comparing the results of two SQL queries (planning/rag-testing.md §4k; Ragas' DataCompyScore): the values are normalised
 * (numbers and numeric text, dates, NULL, trimmed text), rows are compared as multisets (or in order), columns by name or by
 * position. Precision = matching rows / response rows, recall = matching rows / reference rows; `mode: columns` does the same
 * with columns. No model, no database: the executor (runner/sql-exec.ts) produces the result sets this compares.
 */
import { csvRecords } from '@testpion/shared';
import { tryParseJson } from '../../util/jsonpath.js';

export interface ResultSet {
  columns: string[];
  rows: unknown[][];
}

/** A SQL query in an answer: the first ```sql fence, else the whole text without a trailing semicolon. */
export function sqlOf(answer: string): string {
  const fence = /```(?:sql|sqlite|postgresql|postgres|mysql)?\s*\n([\s\S]*?)```/i.exec(answer);
  return (fence ? fence[1]! : answer).trim();
}

/** A result set written as CSV (a header line) or JSON (a list of objects, or of lists). */
export function parseResultText(text: string): ResultSet {
  const t = text.trim();
  const j = /^[[{]/.test(t) ? tryParseJson(t) : ({ ok: false } as const);
  if (j.ok) {
    const v = Array.isArray(j.value) ? j.value : Array.isArray((j.value as { rows?: unknown }).rows) ? ((j.value as { rows: unknown[] }).rows) : undefined;
    if (v) {
      if (v.every((r) => r && typeof r === 'object' && !Array.isArray(r))) {
        const columns = [...new Set(v.flatMap((r) => Object.keys(r as object)))];
        return { columns, rows: v.map((r) => columns.map((c) => (r as Record<string, unknown>)[c])) };
      }
      if (v.every(Array.isArray)) {
        const [head, ...rest] = v as unknown[][];
        return { columns: (head ?? []).map(String), rows: rest };
      }
    }
  }
  const [head, ...rest] = csvRecords(t.replace(/^﻿/, ''));
  return { columns: (head ?? []).map((c) => c.trim()), rows: rest };
}

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const ISO = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[-+]\d{2}:?\d{2})?)?$/;

const INTEGER = /^[-+]?\d+$/;

/**
 * One cell in a form two equal values share: NULL, numbers, ISO dates, booleans, trimmed text. Whole numbers are exact
 * whatever their size (an id of 19 digits, a time in milliseconds: one apart is different); other numbers are equal to 12
 * significant digits (0.1 + 0.2 is 0.3). With `epsilon` a number goes to the nearest multiple of it (a grid: two numbers
 * closer than epsilon can still fall on two sides of a line; `compareResults` compares by distance instead).
 */
export function normalizeCell(v: unknown, epsilon = 0): string {
  if (v === null || v === undefined) return 'n:';
  if (typeof v === 'boolean') return `b:${v}`;
  if (typeof v === 'bigint') return epsilon > 0 ? num(Number(v), epsilon) : `n:${v}`;
  if (typeof v === 'number') return num(v, epsilon);
  if (v instanceof Date) return `d:${v.toISOString()}`;
  const s = String(v).normalize('NFKC').trim();
  if (s === '' || /^(null|none|nan)$/i.test(s)) return 'n:';
  if (/^(true|false)$/i.test(s)) return `b:${s.toLowerCase()}`;
  // a whole number written out: kept digit for digit (a double holds only 15 to 17 of them)
  if (INTEGER.test(s) && !(epsilon > 0)) return `n:${BigInt(s)}`;
  if (NUMBER.test(s)) return num(Number(s), epsilon);
  if (ISO.test(s)) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `d:${s}`;
    const ms = Date.parse(/[Zz]|[-+]\d{2}:?\d{2}$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
    return Number.isNaN(ms) ? `s:${s}` : `d:${new Date(ms).toISOString().replace(/\.000Z$/, 'Z')}`;
  }
  return `s:${s}`;
}

function num(n: number, epsilon: number): string {
  if (!Number.isFinite(n)) return `s:${n}`;
  if (epsilon > 0) return `n:${Number((Math.round(n / epsilon) * epsilon).toPrecision(12))}`;
  // a whole number is itself (rounding 1765432100123 to 12 digits would make it equal to 1765432100124)
  if (Number.isInteger(n)) return `n:${BigInt(n)}`;
  return `n:${Number(n.toPrecision(12))}`;
}

/** The number of a normalised cell, undefined for anything else (`n:` alone is NULL). */
const numberOf = (cell: string): number | undefined => (cell.length > 2 && cell.startsWith('n:') ? Number(cell.slice(2)) : undefined);

/** Two normalised cells are the same value: equal, or two numbers no further apart than the epsilon. */
function closeCell(a: string, b: string, eps: number): boolean {
  if (a === b) return true;
  if (!(eps > 0)) return false;
  const x = numberOf(a);
  const y = numberOf(b);
  // (a hair of slack: 1.2 − 1.1 is 0.09999999999999987 or 0.10000000000000009 depending on the pair)
  return x !== undefined && y !== undefined && Math.abs(x - y) <= eps * (1 + 1e-9) + Number.EPSILON * Math.max(Math.abs(x), Math.abs(y));
}

const closeRow = (a: string[], b: string[], eps: number): boolean => a.length === b.length && a.every((c, i) => closeCell(c, b[i]!, eps));

/** Above this many pairs of unmatched rows the pairing by distance is not tried (it is quadratic); the note says so. */
const MAX_CLOSE_PAIRS = 4_000_000;

interface CompareOptions {
  mode?: 'rows' | 'columns';
  metric?: 'f1' | 'precision' | 'recall';
  /** Rows must come in the same order (the default compares them as a multiset). */
  ordered?: boolean;
  /** Numbers no further apart than this are equal (by their distance, not by a grid). */
  epsilon?: number;
  /** How the columns of the two results are paired: by name when both have the same names, else by position (`auto`). */
  columns?: 'name' | 'position' | 'auto';
}

export interface Comparison {
  precision: number;
  recall: number;
  f1: number;
  score: number;
  matching: number;
  responseCount: number;
  referenceCount: number;
  /** Reference rows (or columns) the response does not have, and response ones the reference does not have. */
  missing: string[];
  extra: string[];
  paired: 'name' | 'position' | 'none';
  note?: string;
}

const show = (cells: string[]) => cells.map((c) => c.slice(2)).join(' | ').slice(0, 200);

export function compareResults(resp: ResultSet, ref: ResultSet, o: CompareOptions = {}): Comparison {
  const eps = o.epsilon ?? 0;
  const metric = o.metric ?? 'f1';
  const names = (rs: ResultSet) => rs.columns.map((c) => c.trim().toLowerCase());
  const rn = names(resp);
  const fn = names(ref);
  const sameNames = rn.length === fn.length && [...rn].sort().join('\u0000') === [...fn].sort().join('\u0000') && new Set(rn).size === rn.length;
  const pairing = o.columns ?? 'auto';
  let paired: Comparison['paired'] = 'none';
  let order: number[] = []; // for each reference column, the response column
  if ((pairing === 'name' || pairing === 'auto') && sameNames) {
    paired = 'name';
    order = fn.map((n) => rn.indexOf(n));
  } else if ((pairing === 'position' || pairing === 'auto') && resp.columns.length === ref.columns.length) {
    paired = 'position';
    order = fn.map((_, i) => i);
  }
  const finish = (matching: number, responseCount: number, referenceCount: number, missing: string[], extra: string[], note?: string): Comparison => {
    const precision = responseCount ? matching / responseCount : 0;
    const recall = referenceCount ? matching / referenceCount : 0;
    const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
    // two empty results are the same result
    const both = responseCount === 0 && referenceCount === 0;
    const score = both ? 1 : metric === 'precision' ? precision : metric === 'recall' ? recall : f1;
    return { precision: both ? 1 : precision, recall: both ? 1 : recall, f1: both ? 1 : f1, score, matching, responseCount, referenceCount, missing, extra, paired, ...(note ? { note } : {}) };
  };
  if (paired === 'none') {
    const note = `the columns differ (${resp.columns.join(', ') || 'none'} against ${ref.columns.join(', ') || 'none'}) and cannot be paired`;
    return finish(0, o.mode === 'columns' ? resp.columns.length : resp.rows.length, o.mode === 'columns' ? ref.columns.length : ref.rows.length, o.mode === 'columns' ? ref.columns : [], o.mode === 'columns' ? resp.columns : [], note);
  }
  if (o.mode === 'columns') {
    // a column is its name with its values in order (or as a multiset when rows are unordered)
    // numbers first by value, so that with an epsilon the two columns line up value by value
    const byValue = (a: string, b: string) => {
      const x = numberOf(a);
      const y = numberOf(b);
      return x !== undefined && y !== undefined ? x - y || (a < b ? -1 : a > b ? 1 : 0) : x !== undefined ? -1 : y !== undefined ? 1 : a < b ? -1 : a > b ? 1 : 0;
    };
    const colOf = (rs: ResultSet, i: number) => {
      const vals = rs.rows.map((r) => normalizeCell(r[i]));
      return o.ordered ? vals : [...vals].sort(byValue);
    };
    const respCols = order.map((i) => colOf(resp, i));
    const refCols = ref.columns.map((_, i) => colOf(ref, i));
    const missing: string[] = [];
    let matching = 0;
    refCols.forEach((k, i) => (closeRow(k, respCols[i]!, eps) ? matching++ : missing.push(ref.columns[i]!)));
    return finish(matching, ref.columns.length, ref.columns.length, missing, missing.map((m) => `${m} (different values)`));
  }
  // rows: the response row, its cells in the reference's column order
  // (cells are normalised exactly; the epsilon is a distance between two numbers, applied when rows are compared)
  const respRows = resp.rows.map((r) => order.map((i) => normalizeCell(r[i])));
  const refRows = ref.rows.map((r) => ref.columns.map((_, i) => normalizeCell(r[i])));
  if (o.ordered) {
    let matching = 0;
    const missing: string[] = [];
    const extra: string[] = [];
    for (let i = 0; i < Math.max(respRows.length, refRows.length); i++) {
      const a = respRows[i];
      const b = refRows[i];
      if (a && b && closeRow(a, b, eps)) matching++;
      else {
        if (b) missing.push(show(b));
        if (a) extra.push(show(a));
      }
    }
    return finish(matching, respRows.length, refRows.length, missing, extra);
  }
  const counts = new Map<string, number>();
  for (const r of refRows) counts.set(r.join('\u0001'), (counts.get(r.join('\u0001')) ?? 0) + 1);
  let matching = 0;
  let extraRows: string[][] = [];
  for (const r of respRows) {
    const k = r.join('\u0001');
    const c = counts.get(k) ?? 0;
    if (c > 0) {
      counts.set(k, c - 1);
      matching++;
    } else extraRows.push(r);
  }
  let missingRows: string[][] = [];
  for (const r of refRows) {
    const k = r.join('\u0001');
    const c = counts.get(k) ?? 0;
    if (c > 0) {
      counts.set(k, c - 1);
      missingRows.push(r);
    }
  }
  // with an epsilon: the rows left on both sides are paired when every number is close enough (each reference row once)
  let note: string | undefined;
  if (eps > 0 && extraRows.length && missingRows.length) {
    if (extraRows.length * missingRows.length > MAX_CLOSE_PAIRS) note = `too many rows differ (${extraRows.length} and ${missingRows.length}) to pair them within the epsilon: they are compared exactly`;
    else {
      const used = new Array<boolean>(missingRows.length).fill(false);
      const still: string[][] = [];
      for (const r of extraRows) {
        const j = missingRows.findIndex((m, i) => !used[i] && closeRow(r, m, eps));
        if (j >= 0) {
          used[j] = true;
          matching++;
        } else still.push(r);
      }
      extraRows = still;
      missingRows = missingRows.filter((_, i) => !used[i]);
    }
  }
  return finish(matching, respRows.length, refRows.length, missingRows.map(show), extraRows.map(show), note);
}
