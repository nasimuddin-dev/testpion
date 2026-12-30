/**
 * jq filters (https://jqlang.org): `.items[] | select(.price > 10) | {id, name}` on a parsed JSON value. An own reader of the
 * part of the language people type to look at an answer: paths and slices, pipes, commas, arithmetic, comparisons, `//`,
 * `if`, `try`, `reduce`, `as $x`, objects and arrays, texts with `\(…)`, `@base64` and friends, `|=` and `del`, and the usual
 * functions. Not here: `def`, modules, `input`, `env`, and `label`; each is named in the error.
 *
 * Nothing in a filter reaches outside its input. A filter stops with an error when it takes too many steps or makes a value
 * that is too big. Regular expressions (`test`, `match`, `sub` …) run only where the caller gives a guarded one: a pattern
 * can take minutes.
 */

export class JqError extends Error {
  constructor(
    message: string,
    /** What `error(value)` was given: `try … catch .` sees it. */
    readonly value: unknown = message,
  ) {
    super(message);
    this.name = 'JqError';
  }
}
/** A limit was passed: `try` does not catch it. */
class JqLimit extends JqError {}

export interface JqOptions {
  /** All matches of a user's pattern in a text, guarded against patterns that take minutes. */
  matchAll?: (pattern: string, flags: string, text: string) => RegExpExecArray[];
  maxSteps?: number;
  maxResults?: number;
}

type Node =
  | { t: 'id' | 'rec' | 'loc' }
  | { t: 'lit'; v: unknown }
  | { t: 'var'; name: string }
  | { t: 'str'; parts: Array<string | Node>; format?: string }
  | { t: 'fmt'; name: string }
  | { t: 'field'; of: Node; key: Node }
  | { t: 'slice'; of: Node; from?: Node; to?: Node }
  | { t: 'each'; of: Node }
  | { t: 'opt'; of: Node }
  | { t: 'neg'; of: Node }
  | { t: 'pipe' | 'comma' | 'alt' | 'and' | 'or'; a: Node; b: Node }
  | { t: 'bin'; op: string; a: Node; b: Node }
  | { t: 'set'; op: string; a: Node; b: Node }
  | { t: 'as'; of: Node; name: string; body: Node }
  | { t: 'reduce' | 'foreach'; of: Node; name: string; init: Node; update: Node; extract?: Node }
  | { t: 'if'; cond: Node; then: Node; else?: Node }
  | { t: 'try'; of: Node; catch?: Node }
  | { t: 'array'; of?: Node }
  | { t: 'object'; entries: Array<{ key: Node; value: Node }> }
  | { t: 'call'; name: string; args: Node[] };

const MAX_TEXT = 10_000;
const MAX_SIZE = 5_000_000;
const NOT_HERE: Record<string, string> = { def: 'own functions (def)', import: 'modules', include: 'modules', input: 'input', inputs: 'inputs', env: 'env', $ENV: '$ENV', label: 'label and break', debug: 'debug' };

/* ------------------------------------------------------------------ reading a filter */

const WORDS = new Set(['and', 'or', 'as', 'then', 'elif', 'else', 'end', 'catch', '__loc__']);

class Reader {
  private i = 0;
  constructor(private s: string) {}

  fail(message: string): never {
    throw new JqError(`${message}${this.i < this.s.length ? ` at "${this.s.slice(this.i, this.i + 20)}"` : ' at the end'}`);
  }
  private space(): void {
    for (;;) {
      while (/\s/.test(this.s[this.i] ?? '')) this.i++;
      if (this.s[this.i] !== '#') return;
      while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++;
    }
  }
  /** The operator `op` when it is next (and not the beginning of a longer one). */
  private take(op: string, notBefore = ''): boolean {
    this.space();
    if (!this.s.startsWith(op, this.i) || (notBefore && notBefore.includes(this.s[this.i + op.length] ?? '\0'))) return false;
    this.i += op.length;
    return true;
  }
  private need(op: string): void {
    if (!this.take(op)) this.fail(`"${op}" expected`);
  }
  private word(): string | undefined {
    this.space();
    return /^[A-Za-z_]\w*/.exec(this.s.slice(this.i, this.i + 200))?.[0];
  }
  private takeWord(w: string): boolean {
    if (this.word() !== w) return false;
    this.i += w.length;
    return true;
  }
  private needWord(w: string): void {
    if (!this.takeWord(w)) this.fail(`"${w}" expected`);
  }

  whole(): Node {
    const n = this.pipe();
    this.space();
    if (this.i < this.s.length) this.fail('Not understood');
    return n;
  }

  private pipe(noComma = false): Node {
    const a = noComma ? this.alt() : this.comma();
    return this.take('|', '=') ? { t: 'pipe', a, b: this.pipe(noComma) } : a;
  }
  private comma(): Node {
    let a = this.alt();
    while (this.take(',')) a = { t: 'comma', a, b: this.alt() };
    return a;
  }
  private alt(): Node {
    const a = this.assign();
    return this.take('//', '=') ? { t: 'alt', a, b: this.alt() } : a;
  }
  private assign(): Node {
    const a = this.or();
    for (const op of ['|=', '+=', '-=', '*=', '/=', '%=', '//=']) if (this.take(op)) return { t: 'set', op, a, b: this.or() };
    return this.take('=', '=') ? { t: 'set', op: '=', a, b: this.or() } : a;
  }
  private or(): Node {
    let a = this.and();
    while (this.takeWord('or')) a = { t: 'or', a, b: this.and() };
    return a;
  }
  private and(): Node {
    let a = this.compare();
    while (this.takeWord('and')) a = { t: 'and', a, b: this.compare() };
    return a;
  }
  private compare(): Node {
    const a = this.sum();
    for (const op of ['==', '!=', '<=', '>=', '<', '>']) if (this.take(op)) return { t: 'bin', op, a, b: this.sum() };
    return a;
  }
  private sum(): Node {
    let a = this.product();
    for (;;) {
      if (this.take('+', '=')) a = { t: 'bin', op: '+', a, b: this.product() };
      else if (this.take('-', '=')) a = { t: 'bin', op: '-', a, b: this.product() };
      else return a;
    }
  }
  private product(): Node {
    let a = this.unary();
    for (;;) {
      if (this.take('*', '=')) a = { t: 'bin', op: '*', a, b: this.unary() };
      else if (this.take('/', '/=')) a = { t: 'bin', op: '/', a, b: this.unary() };
      else if (this.take('%', '=')) a = { t: 'bin', op: '%', a, b: this.unary() };
      else return a;
    }
  }
  private unary(): Node {
    return this.take('-') ? { t: 'neg', of: this.postfix() } : this.postfix();
  }

  /** A term and what is written behind it; `term as $x | …` takes the rest, but for `reduce` and `foreach`, whose `as` it is not. */
  private postfix(binds = true): Node {
    const n = this.suffixed();
    if (!binds || !this.takeWord('as')) return n;
    const name = this.variable();
    this.need('|');
    return { t: 'as', of: n, name, body: this.pipe() };
  }
  private suffixed(): Node {
    let n = this.term();
    for (;;) {
      // (a space before `.` or `[` does not end the term: `.a .b` is `.a.b`)
      this.space();
      const c = this.s[this.i];
      if (c === '?' && !this.s.startsWith('?//', this.i)) {
        this.i++;
        n = { t: 'opt', of: n };
      } else if (c === '.' && this.s[this.i + 1] !== '.') {
        this.i++;
        n = this.after(n);
      } else if (c === '[') n = this.bracket(n);
      else return n;
    }
  }
  /** What follows a dot: a name, a text or a bracket. */
  private after(of: Node): Node {
    const c = this.s[this.i];
    if (c === '"') return { t: 'field', of, key: this.text() };
    if (c === '[') return this.bracket(of);
    const w = this.word();
    if (!w || c !== w[0]) this.fail('A name expected after the dot');
    this.i += w.length;
    return { t: 'field', of, key: { t: 'lit', v: w } };
  }
  private bracket(of: Node): Node {
    this.need('[');
    if (this.take(']')) return { t: 'each', of };
    if (this.take(':')) {
      const to = this.pipe();
      this.need(']');
      return { t: 'slice', of, to };
    }
    const key = this.pipe();
    if (this.take(':')) {
      if (this.take(']')) return { t: 'slice', of, from: key };
      const to = this.pipe();
      this.need(']');
      return { t: 'slice', of, from: key, to };
    }
    this.need(']');
    return { t: 'field', of, key };
  }
  private variable(): string {
    this.space();
    if ('[{'.includes(this.s[this.i] ?? '\0')) this.fail('Taking a value apart (as [$a, $b]) is not supported here: name one variable');
    this.need('$');
    const w = this.word();
    if (!w) this.fail('The name of a variable expected');
    this.i += w.length;
    return w;
  }

  private text(format?: string): Node {
    this.space();
    this.need('"');
    const parts: Array<string | Node> = [];
    let raw = '';
    const push = () => {
      if (!raw) return;
      try {
        parts.push(JSON.parse(`"${raw.replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`) as string);
      } catch {
        this.fail('A text with a wrong escape');
      }
      raw = '';
    };
    for (;;) {
      const c = this.s[this.i++];
      if (c === undefined) this.fail('A text that does not end');
      if (c === '"') break;
      if (c !== '\\') {
        raw += c;
        continue;
      }
      const e = this.s[this.i++];
      if (e === '(') {
        push();
        parts.push(this.pipe());
        this.need(')');
      } else raw += `\\${e ?? ''}`;
    }
    push();
    return !format && parts.every((p) => typeof p === 'string') ? { t: 'lit', v: parts.join('') } : { t: 'str', parts, format };
  }

  private term(): Node {
    this.space();
    const c = this.s[this.i];
    if (c === undefined) this.fail('A filter expected');
    if (c === '.') {
      if (this.s.startsWith('..', this.i)) {
        this.i += 2;
        return { t: 'rec' };
      }
      this.i++;
      return /[A-Za-z_"[]/.test(this.s[this.i] ?? '') ? this.after({ t: 'id' }) : { t: 'id' };
    }
    const num = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(this.s.slice(this.i, this.i + 60));
    if (num) {
      this.i += num[0].length;
      return { t: 'lit', v: Number(num[0]) };
    }
    if (c === '"') return this.text();
    if (c === '(') {
      this.i++;
      const n = this.pipe();
      this.need(')');
      return n;
    }
    if (c === '[') {
      this.i++;
      if (this.take(']')) return { t: 'array' };
      const of = this.pipe();
      this.need(']');
      return { t: 'array', of };
    }
    if (c === '{') return this.object();
    if (c === '@') {
      const m = /^@\w+/.exec(this.s.slice(this.i, this.i + 40));
      if (!m || !(m[0] in FORMATS)) this.fail('A format expected (@base64, @csv, @json …)');
      this.i += m[0].length;
      this.space();
      return this.s[this.i] === '"' ? this.text(m[0]) : { t: 'fmt', name: m[0] };
    }
    if (c === '$') {
      const name = this.variable();
      if (name === 'ENV') this.fail('$ENV is not supported here');
      return { t: 'var', name };
    }
    const w = this.word();
    if (!w || WORDS.has(w)) this.fail('Not understood');
    if (Object.hasOwn(NOT_HERE, w)) this.fail(`${NOT_HERE[w]} is not supported here`);
    this.i += w.length;
    switch (w) {
      case 'if':
        return this.condition();
      case 'try': {
        const of = this.postfix();
        return { t: 'try', of, ...(this.takeWord('catch') ? { catch: this.postfix() } : {}) };
      }
      case 'reduce':
      case 'foreach': {
        const of = this.postfix(false);
        this.needWord('as');
        const name = this.variable();
        this.need('(');
        const init = this.pipe();
        this.need(';');
        const update = this.pipe();
        const extract = w === 'foreach' && this.take(';') ? this.pipe() : undefined;
        this.need(')');
        return { t: w, of, name, init, update, extract };
      }
      case 'null':
        return { t: 'lit', v: null };
      case 'true':
      case 'false':
        return { t: 'lit', v: w === 'true' };
    }
    const args: Node[] = [];
    if (this.take('(')) {
      do args.push(this.pipe());
      while (this.take(';'));
      this.need(')');
    }
    if (!Object.hasOwn(CALLS, `${w}/${args.length}`)) {
      const arities = Object.keys(CALLS).filter((k) => k.startsWith(`${w}/`)).map((k) => k.slice(w.length + 1));
      throw new JqError(arities.length ? `${w} takes ${arities.join(' or ')} argument${arities.join() === '1' ? '' : 's'}, not ${args.length}` : `There is no function "${w}" here`);
    }
    return { t: 'call', name: `${w}/${args.length}`, args };
  }

  private condition(): Node {
    const cond = this.pipe();
    this.needWord('then');
    const then = this.pipe();
    if (this.takeWord('elif')) return { t: 'if', cond, then, else: this.condition() };
    const other = this.takeWord('else') ? this.pipe() : undefined;
    this.needWord('end');
    return { t: 'if', cond, then, else: other };
  }

  private object(): Node {
    this.need('{');
    const entries: Array<{ key: Node; value: Node }> = [];
    if (this.take('}')) return { t: 'object', entries };
    do {
      this.space();
      const c = this.s[this.i];
      let key: Node;
      let short: Node | undefined;
      if (c === '(') {
        this.i++;
        key = this.pipe();
        this.need(')');
      } else if (c === '$') {
        const name = this.variable();
        key = { t: 'lit', v: name };
        short = { t: 'var', name };
      } else if (c === '"' || c === '@') {
        key = c === '"' ? this.text() : this.term();
        short = { t: 'field', of: { t: 'id' }, key };
      } else {
        const w = this.word() ?? /^\d+/.exec(this.s.slice(this.i, this.i + 40))?.[0];
        if (!w) this.fail('The name of a field expected');
        this.i += w.length;
        key = { t: 'lit', v: w };
        short = { t: 'field', of: { t: 'id' }, key };
      }
      if (this.take(':')) entries.push({ key, value: this.objectValue() });
      else if (short) entries.push({ key, value: short });
      else this.fail('":" expected');
    } while (this.take(','));
    this.need('}');
    return { t: 'object', entries };
  }
  /** A value of an object: no comma in it, a pipe is fine. */
  private objectValue(): Node {
    const a = this.alt();
    return this.take('|', '=') ? { t: 'pipe', a, b: this.pipe(true) } : a;
  }
}

/* ------------------------------------------------------------------ values */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const truthy = (v: unknown) => v !== null && v !== false && v !== undefined;
const typeOf = (v: unknown): string => (v === null || v === undefined ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const put = (o: Obj, k: string, v: unknown): void => void (k === '__proto__' ? Object.defineProperty(o, k, { value: v, enumerable: true, configurable: true, writable: true }) : (o[k] = v));
const own = (o: Obj, k: string): unknown => (Object.hasOwn(o, k) ? (o[k] ?? null) : null);
const shown = (v: unknown): string => {
  const s = JSON.stringify(v ?? null);
  return `${typeOf(v)} (${s.length > 40 ? `${s.slice(0, 39)}…` : s})`;
};
const RANK: Record<string, number> = { null: 0, boolean: 1, number: 3, string: 4, array: 5, object: 6 };
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** jq's order of values: null, false, true, numbers, texts, arrays, objects. */
function compare(a: unknown, b: unknown): number {
  const [x, y] = [typeOf(a), typeOf(b)];
  if (x !== y) return RANK[x]! - RANK[y]!;
  if (x === 'number' || x === 'boolean') return Number(a) - Number(b);
  if (x === 'string') return byCode(a as string, b as string);
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = compare(a[i], b[i]);
      if (c) return c;
    }
    return a.length - b.length;
  }
  if (isObj(a) && isObj(b)) {
    const [ka, kb] = [Object.keys(a).sort(byCode), Object.keys(b).sort(byCode)];
    const c = compare(ka, kb);
    if (c) return c;
    for (const k of ka) {
      const d = compare(a[k], b[k]);
      if (d) return d;
    }
  }
  return 0;
}
const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v ?? null));

function small<T extends string | unknown[]>(v: T): T {
  if (v.length > MAX_SIZE) throw new JqLimit('The filter makes a value that is too big');
  return v;
}

const utf8 = (s: string) => new TextEncoder().encode(s);
const cell = (quote: (s: string) => string, name: string) => (v: unknown) => {
  if (!Array.isArray(v)) throw new JqError(`${shown(v)} cannot be a row of ${name}: an array is needed`);
  return v.map((x) => {
    if (typeof x === 'object' && x !== null) throw new JqError(`${shown(x)} cannot be a cell of ${name}`);
    return x === null ? '' : typeof x === 'string' ? quote(x) : String(x);
  });
};
const FORMATS: Record<string, (v: unknown) => string> = {
  '@text': text,
  '@json': (v) => JSON.stringify(v ?? null),
  '@base64': (v) => {
    let bin = '';
    for (const b of utf8(text(v))) bin += String.fromCharCode(b);
    return btoa(bin);
  },
  '@base64d': (v) => {
    try {
      return new TextDecoder().decode(Uint8Array.from(atob(text(v).replace(/-/g, '+').replace(/_/g, '/').replace(/[\s=]+/g, '')), (c) => c.charCodeAt(0)));
    } catch {
      throw new JqError(`${shown(v)} is not base64`);
    }
  },
  '@uri': (v) => encodeURIComponent(text(v)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
  '@html': (v) => text(v).replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[c]!),
  '@csv': (v) => cell((s) => `"${s.replace(/"/g, '""')}"`, 'CSV')(v).join(','),
  '@tsv': (v) => cell((s) => s.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r'), 'TSV')(v).join('\t'),
  '@sh': (v) => (Array.isArray(v) ? v : [v]).map((x) => (typeof x === 'string' ? `'${x.replace(/'/g, "'\\''")}'` : text(x))).join(' '),
};

function binary(op: string, a: unknown, b: unknown): unknown {
  switch (op) {
    case '==':
      return compare(a, b) === 0;
    case '!=':
      return compare(a, b) !== 0;
    case '<':
      return compare(a, b) < 0;
    case '<=':
      return compare(a, b) <= 0;
    case '>':
      return compare(a, b) > 0;
    case '>=':
      return compare(a, b) >= 0;
  }
  const [x, y] = [typeOf(a), typeOf(b)];
  const numbers = x === 'number' && y === 'number';
  const [m, n] = [a as number, b as number];
  if (op === '+') {
    if (x === 'null') return b;
    if (y === 'null') return a;
    if (numbers) return m + n;
    if (x === 'string' && y === 'string') return small((a as string) + (b as string));
    if (x === 'array' && y === 'array') return small([...(a as unknown[]), ...(b as unknown[])]);
    if (isObj(a) && isObj(b)) return { ...a, ...b };
  } else if (op === '-') {
    if (numbers) return m - n;
    if (Array.isArray(a) && Array.isArray(b)) return a.filter((v) => !b.some((w) => compare(v, w) === 0));
  } else if (op === '*') {
    if (numbers) return m * n;
    if (x === 'string' && y === 'number') {
      if (n <= 0) return null;
      if ((a as string).length * n > MAX_SIZE) throw new JqLimit('The filter makes a value that is too big');
      return (a as string).repeat(Math.max(1, Math.floor(n)));
    }
    if (isObj(a) && isObj(b)) return merge(a, b);
  } else if (op === '/') {
    if (numbers) {
      if (n === 0) throw new JqError(`${shown(a)} and ${shown(b)} cannot be divided because the divisor is zero`);
      return m / n;
    }
    if (x === 'string' && y === 'string') return splitText(a as string, b as string);
  } else if (op === '%' && numbers) {
    const d = Math.trunc(n);
    if (!d) throw new JqError(`${shown(a)} and ${shown(b)} cannot be divided because the divisor is zero`);
    return Math.trunc(m) % Math.abs(d) || 0;
  }
  const doing = { '+': 'added', '-': 'subtracted', '*': 'multiplied', '/': 'divided', '%': 'divided' }[op];
  throw new JqError(`${shown(a)} and ${shown(b)} cannot be ${doing}`);
}
function merge(a: Obj, b: Obj): Obj {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) put(out, k, isObj(v) && isObj(own(out, k)) ? merge(own(out, k) as Obj, v) : v);
  return out;
}
const splitText = (s: string, by: string) => (s ? s.split(by) : []);

/* ------------------------------------------------------------------ paths */

type Slice = { start: number | null; end: number | null };
type Step = string | number | Slice;

function sliceOf(length: number, s: Slice): [number, number] {
  const at = (v: number | null, none: number, up: boolean) => (v === null ? none : Math.min(length, Math.max(0, (up ? Math.ceil : Math.floor)(v < 0 ? v + length : v))));
  const from = at(s.start, 0, false);
  return [from, Math.max(from, at(s.end, length, true))];
}

function get(v: unknown, k: unknown): unknown {
  if (isObj(k) && (Object.hasOwn(k, 'start') || Object.hasOwn(k, 'end'))) {
    if (v === null || v === undefined) return null;
    if (!Array.isArray(v) && typeof v !== 'string') throw new JqError(`Cannot take a slice of ${typeOf(v)}`);
    const s = k as unknown as Slice;
    for (const n of [s.start, s.end]) if (n !== null && n !== undefined && typeof n !== 'number') throw new JqError('The ends of a slice are numbers');
    const [a, b] = sliceOf(v.length, { start: s.start ?? null, end: s.end ?? null });
    return v.slice(a, b);
  }
  if (v === null || v === undefined) {
    if (typeof k === 'string' || typeof k === 'number' || k === null) return null;
  } else if (isObj(v) && typeof k === 'string') return own(v, k);
  else if (Array.isArray(v) && typeof k === 'number') {
    const i = Math.floor(k);
    return v[i < 0 ? i + v.length : i] ?? null;
  } else if (Array.isArray(v) && Array.isArray(k)) return indices(v, k);
  throw new JqError(typeof k === 'string' ? `Cannot index ${typeOf(v)} with "${k}"` : `Cannot index ${typeOf(v)} with ${typeOf(k)}`);
}

function set(v: unknown, path: Step[], to: (old: unknown) => unknown, at = 0): unknown {
  if (at === path.length) return to(v ?? null);
  const k = path[at]!;
  if (typeof k === 'object') {
    const list = v ?? [];
    if (!Array.isArray(list)) throw new JqError(`Cannot change a slice of ${typeOf(v)}`);
    const [a, b] = sliceOf(list.length, k);
    const part = set(list.slice(a, b), path, to, at + 1);
    if (!Array.isArray(part)) throw new JqError('A slice can only be replaced by an array');
    return [...list.slice(0, a), ...part, ...list.slice(b)];
  }
  const old = get(v, k);
  const next = set(old, path, to, at + 1);
  if (typeof k === 'string') {
    const out = { ...((v ?? {}) as Obj) };
    put(out, k, next);
    return out;
  }
  const list = [...((v ?? []) as unknown[])];
  const i = k < 0 ? k + list.length : k;
  if (i < 0) throw new JqError('Out of bounds: a negative index before the beginning');
  if (i > MAX_SIZE) throw new JqLimit('The filter makes a value that is too big');
  while (list.length < i) list.push(null);
  list[i] = next;
  return list;
}

function remove(v: unknown, path: Step[]): unknown {
  if (!path.length) return null;
  const parent = path.slice(0, -1);
  const k = path[path.length - 1]!;
  let there: unknown = v;
  for (const p of parent) {
    if (there === null || there === undefined) return v;
    there = get(there, p);
  }
  if (there === null || there === undefined) return v;
  return set(v, parent, (old) => {
    if (typeof k === 'object') {
      if (!Array.isArray(old)) throw new JqError(`Cannot delete a slice of ${typeOf(old)}`);
      const [a, b] = sliceOf(old.length, k);
      return [...old.slice(0, a), ...old.slice(b)];
    }
    if (isObj(old) && typeof k === 'string') return Object.fromEntries(Object.entries(old).filter(([x]) => x !== k));
    if (Array.isArray(old) && typeof k === 'number') return old.filter((_, i) => i !== (k < 0 ? k + old.length : k));
    throw new JqError(`Cannot delete ${typeof k === 'string' ? `field "${k}"` : 'an index'} of ${typeOf(old)}`);
  });
}

function indices(v: unknown, what: unknown): unknown {
  if (v === null || v === undefined) return null;
  const out: number[] = [];
  if (typeof v === 'string' && typeof what === 'string') {
    if (what) for (let i = v.indexOf(what); i >= 0; i = v.indexOf(what, i + 1)) out.push(i);
  } else if (Array.isArray(v) && Array.isArray(what)) {
    if (what.length) for (let i = 0; i + what.length <= v.length; i++) if (what.every((w, j) => compare(v[i + j], w) === 0)) out.push(i);
  } else if (Array.isArray(v)) v.forEach((x, i) => compare(x, what) === 0 && out.push(i));
  else throw new JqError(`Cannot look for ${typeOf(what)} in ${typeOf(v)}`);
  return out;
}

function contains(a: unknown, b: unknown): boolean {
  if (isObj(a) && isObj(b)) return Object.keys(b).every((k) => Object.hasOwn(a, k) && contains(a[k], b[k]));
  if (Array.isArray(a) && Array.isArray(b)) return b.every((y) => a.some((x) => typeOf(x) === typeOf(y) && contains(x, y)));
  if (typeof a === 'string' && typeof b === 'string') return a.includes(b);
  if (typeOf(a) === typeOf(b)) return compare(a, b) === 0;
  throw new JqError(`${shown(a)} and ${shown(b)} cannot have their containment checked`);
}

/* ------------------------------------------------------------------ running */

type Env = { name: string; v: unknown; up?: Env } | undefined;
type Out = Generator<unknown, void>;
type At = { p: Step[]; v: unknown };
type Call = (r: Run, v: unknown, args: Node[], env: Env) => Out | Iterable<unknown>;

const list = (v: unknown, doing: string): unknown[] => {
  if (!Array.isArray(v)) throw new JqError(`${shown(v)} cannot be ${doing}: it is not an array`);
  return v;
};
const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string') throw new JqError(`${name} needs a text, not ${shown(v)}`);
  return v;
};
const num = (v: unknown, name: string): number => {
  if (typeof v !== 'number') throw new JqError(`${name} needs a number, not ${shown(v)}`);
  return v;
};
const keysOf = (v: unknown, sorted: boolean): unknown[] => {
  if (Array.isArray(v)) return v.map((_, i) => i);
  if (!isObj(v)) throw new JqError(`${shown(v)} has no keys`);
  return sorted ? Object.keys(v).sort(byCode) : Object.keys(v);
};
const each = (v: unknown): unknown[] => {
  if (Array.isArray(v)) return v;
  if (isObj(v)) return Object.values(v);
  throw new JqError(`Cannot iterate over ${v === null || v === undefined ? 'null' : shown(v)}`);
};
const add = (xs: unknown[]): unknown => {
  // (texts and arrays are put together once, not one by one)
  if (xs.length && xs.every((x) => typeof x === 'string')) return small(xs.join(''));
  if (xs.length && xs.every(Array.isArray)) return small((xs as unknown[][]).flat());
  return xs.reduce((a, b) => binary('+', a, b), null);
};

class Run {
  private steps = 0;
  constructor(readonly o: JqOptions) {}

  tick(n = 1): void {
    this.steps += n;
    if (this.steps > (this.o.maxSteps ?? 2_000_000)) throw new JqLimit('The filter takes too many steps and was stopped');
  }

  all(n: Node, v: unknown, env: Env): unknown[] {
    return [...this.ev(n, v, env)];
  }
  /** The first value, or null when there is none. */
  one(n: Node, v: unknown, env: Env): unknown {
    for (const x of this.ev(n, v, env)) return x;
    return null;
  }

  *ev(n: Node, v: unknown, env: Env): Out {
    this.tick();
    switch (n.t) {
      case 'id':
        return yield v;
      case 'lit':
        return yield n.v;
      case 'rec':
        return yield* recurse(this, v);
      case 'var':
        for (let e = env; e; e = e.up) if (e.name === n.name) return yield e.v;
        throw new JqError(`$${n.name} is not defined`);
      case 'fmt':
        return yield small(FORMATS[n.name]!(v));
      case 'str':
        return yield* this.texts(n.parts, 0, '', FORMATS[n.format ?? '@text']!, v, env);
      case 'field':
        for (const o of this.ev(n.of, v, env)) for (const k of this.ev(n.key, v, env)) yield get(o, k);
        return;
      case 'slice':
        for (const o of this.ev(n.of, v, env)) for (const s of this.slices(n, v, env)) yield get(o, s);
        return;
      case 'each':
        for (const o of this.ev(n.of, v, env))
          for (const x of each(o)) {
            this.tick();
            yield x ?? null;
          }
        return;
      case 'opt':
      case 'try':
        try {
          yield* this.ev(n.of, v, env);
        } catch (e) {
          if (!(e instanceof JqError) || e instanceof JqLimit) throw e;
          if (n.t === 'try' && n.catch) yield* this.ev(n.catch, e.value ?? null, env);
        }
        return;
      case 'neg':
        for (const x of this.ev(n.of, v, env)) yield -num(x, 'Minus');
        return;
      case 'pipe':
        for (const x of this.ev(n.a, v, env)) yield* this.ev(n.b, x, env);
        return;
      case 'comma':
        yield* this.ev(n.a, v, env);
        return yield* this.ev(n.b, v, env);
      case 'alt': {
        let any = false;
        try {
          for (const x of this.ev(n.a, v, env))
            if (truthy(x)) {
              any = true;
              yield x;
            }
        } catch (e) {
          if (!(e instanceof JqError) || e instanceof JqLimit) throw e;
        }
        if (!any) yield* this.ev(n.b, v, env);
        return;
      }
      case 'and':
      case 'or':
        for (const a of this.ev(n.a, v, env)) {
          if (truthy(a) === (n.t === 'or')) yield n.t === 'or';
          else for (const b of this.ev(n.b, v, env)) yield truthy(b);
        }
        return;
      case 'bin':
        for (const b of this.ev(n.b, v, env)) for (const a of this.ev(n.a, v, env)) yield binary(n.op, a, b);
        return;
      case 'set':
        return yield* this.change(n, v, env);
      case 'as':
        for (const x of this.ev(n.of, v, env)) yield* this.ev(n.body, v, { name: n.name, v: x, up: env });
        return;
      case 'reduce':
      case 'foreach':
        for (const start of this.ev(n.init, v, env)) {
          let acc: unknown = start;
          for (const x of this.ev(n.of, v, env)) {
            const inner = { name: n.name, v: x, up: env };
            if (n.t === 'reduce') {
              // (the last value counts, none at all is null: as jq 1.7)
              const got = this.all(n.update, acc, inner);
              acc = got.length ? got[got.length - 1] : null;
            } else
              for (const next of this.ev(n.update, acc, inner)) {
                acc = next;
                if (n.extract) yield* this.ev(n.extract, next, inner);
                else yield next;
              }
          }
          if (n.t === 'reduce') yield acc;
        }
        return;
      case 'if':
        for (const c of this.ev(n.cond, v, env)) {
          const next = truthy(c) ? n.then : n.else;
          if (next) yield* this.ev(next, v, env);
          else yield v;
        }
        return;
      case 'array': {
        const out: unknown[] = [];
        if (n.of) for (const x of this.ev(n.of, v, env)) out.push(x);
        return yield out;
      }
      case 'object':
        return yield* this.objects(n.entries, 0, {}, v, env);
      case 'call':
        return yield* CALLS[n.name]!(this, v, n.args, env);
      default:
        throw new JqError('Not supported here');
    }
  }

  private *texts(parts: Array<string | Node>, i: number, so: string, format: (v: unknown) => string, v: unknown, env: Env): Out {
    if (i === parts.length) return yield small(so);
    const p = parts[i]!;
    if (typeof p === 'string') return yield* this.texts(parts, i + 1, so + p, format, v, env);
    for (const x of this.ev(p, v, env)) yield* this.texts(parts, i + 1, so + format(x), format, v, env);
  }
  private *objects(entries: Array<{ key: Node; value: Node }>, i: number, so: Obj, v: unknown, env: Env): Out {
    if (i === entries.length) return yield so;
    const e = entries[i]!;
    for (const k of this.ev(e.key, v, env)) {
      if (typeof k !== 'string') throw new JqError(`The key of an object is a text, not ${shown(k)}`);
      for (const x of this.ev(e.value, v, env)) {
        const next = { ...so };
        put(next, k, x);
        yield* this.objects(entries, i + 1, next, v, env);
      }
    }
  }
  private *slices(n: { from?: Node; to?: Node }, v: unknown, env: Env): Generator<Slice, void> {
    for (const end of n.to ? this.ev(n.to, v, env) : [null]) for (const start of n.from ? this.ev(n.from, v, env) : [null]) yield { start, end } as Slice;
  }

  /** The places a filter names, for `path`, `del`, `|=` and `paths`. */
  *at(n: Node, x: At, env: Env): Generator<At, void> {
    this.tick();
    switch (n.t) {
      case 'id':
        return yield x;
      case 'field':
        for (const o of this.at(n.of, x, env)) for (const k of this.ev(n.key, x.v, env)) yield { p: [...o.p, k as Step], v: get(o.v, k) };
        return;
      case 'slice':
        for (const o of this.at(n.of, x, env)) for (const s of this.slices(n, x.v, env)) yield { p: [...o.p, s], v: get(o.v, s) };
        return;
      case 'each':
        for (const o of this.at(n.of, x, env)) {
          const items = each(o.v);
          const keys = keysOf(o.v, false) as Step[];
          for (let i = 0; i < items.length; i++) yield { p: [...o.p, keys[i]!], v: items[i] ?? null };
        }
        return;
      case 'rec': {
        const stack = [x];
        while (stack.length) {
          this.tick();
          const o = stack.pop()!;
          yield o;
          if (typeof o.v !== 'object' || o.v === null) continue;
          const keys = keysOf(o.v, false) as Step[];
          for (let i = keys.length - 1; i >= 0; i--) stack.push({ p: [...o.p, keys[i]!], v: get(o.v, keys[i]) });
        }
        return;
      }
      case 'opt':
      case 'try':
        try {
          yield* this.at(n.of, x, env);
        } catch (e) {
          if (!(e instanceof JqError) || e instanceof JqLimit) throw e;
        }
        return;
      case 'pipe':
        for (const o of this.at(n.a, x, env)) yield* this.at(n.b, o, env);
        return;
      case 'comma':
        yield* this.at(n.a, x, env);
        return yield* this.at(n.b, x, env);
      case 'if':
        for (const c of this.ev(n.cond, x.v, env)) {
          const next = truthy(c) ? n.then : n.else;
          if (next) yield* this.at(next, x, env);
          else yield x;
        }
        return;
      case 'alt': {
        const there = [...this.at(n.a, x, env)].filter((o) => truthy(o.v));
        if (there.length) return yield* there;
        return yield* this.at(n.b, x, env);
      }
      case 'as':
        for (const v of this.ev(n.of, x.v, env)) yield* this.at(n.body, x, { name: n.name, v, up: env });
        return;
      case 'call':
        if (n.name === 'empty/0') return;
        if (n.name === 'select/1') {
          for (const c of this.ev(n.args[0]!, x.v, env)) if (truthy(c)) yield x;
          return;
        }
        if (n.name === 'recurse/0') return yield* this.at({ t: 'rec' }, x, env);
        if (n.name === 'first/0' || n.name === 'last/0') return yield { p: [...x.p, n.name === 'first/0' ? 0 : -1], v: get(x.v, n.name === 'first/0' ? 0 : -1) };
        if (n.name === 'first/1') {
          for (const o of this.at(n.args[0]!, x, env)) return yield o;
          return;
        }
    }
    throw new JqError('This filter names no place in the input: a path such as .a.b or .items[] is needed');
  }

  private *change(n: { op: string; a: Node; b: Node }, v: unknown, env: Env): Out {
    const places = () => [...this.at(n.a, { p: [], v }, env)].map((o) => o.p);
    if (n.op === '|=') {
      let out = v;
      const gone: Step[][] = [];
      for (const p of places())
        out = set(out, p, (old) => {
          for (const x of this.ev(n.b, old, env)) return x;
          gone.push(p); // nothing comes back: the place goes away
          return old;
        });
      return yield this.without(out, gone);
    }
    for (const x of this.ev(n.b, v, env)) {
      let out = v;
      for (const p of places()) out = set(out, p, (old) => (n.op === '=' ? x : n.op === '//=' ? (truthy(old) ? old : x) : binary(n.op[0]!, old, x)));
      yield out;
    }
  }
  /** The value without these places, the later ones first so that an index stays right. */
  without(v: unknown, paths: Step[][]): unknown {
    this.tick(paths.length);
    return [...paths].sort((a, b) => compare(b, a)).reduce(remove, v);
  }

  matches(v: unknown, args: Node[], env: Env, name: string, defaults = ''): RegExpExecArray[] {
    const given = this.one(args[0]!, v, env);
    const [re, own] = Array.isArray(given) ? [given[0], given[1]] : [given, args[1] ? this.one(args[1], v, env) : null];
    const flags = `${own ?? ''}${defaults}`;
    if (!this.o.matchAll) throw new JqError(`${name} (a regular expression) does not run in this filter: use contains, startswith or endswith here`);
    const js = [...new Set([...flags].filter((f) => 'ixsngl'.includes(f)))];
    if (/[^gimnpslx]/.test(flags)) throw new JqError(`${flags} is not a valid flag of a regular expression`);
    if (js.includes('x')) throw new JqError('The flag x of a regular expression is not supported here');
    const all = this.o.matchAll(str(re, name), `u${flags.includes('i') ? 'i' : ''}${flags.includes('s') || flags.includes('p') ? 's' : ''}`, str(v, name));
    this.tick(all.length);
    return (flags.includes('g') ? all : all.slice(0, 1)).filter((m) => !flags.includes('n') || m[0]);
  }
}

function* recurse(r: Run, v: unknown, f?: (x: unknown) => Iterable<unknown>): Out {
  const stack: Array<Iterator<unknown>> = [[v][Symbol.iterator]()];
  while (stack.length) {
    r.tick();
    const next = stack[stack.length - 1]!.next();
    if (next.done) {
      stack.pop();
      continue;
    }
    yield next.value ?? null;
    if (stack.length > 10_000) throw new JqLimit('The filter goes too deep and was stopped');
    if (f) stack.push(f(next.value)[Symbol.iterator]());
    else if (typeof next.value === 'object' && next.value !== null) stack.push(each(next.value)[Symbol.iterator]());
  }
}

/** A function of the input alone. */
const plain =
  (f: (v: unknown) => unknown): Call =>
  (_r, v) => [f(v)];
/** A function of the input and one value of its argument, once for each value. */
const withArg =
  (f: (v: unknown, a: unknown) => unknown): Call =>
  function* (r, v, args, env) {
    for (const a of r.ev(args[0]!, v, env)) yield f(v, a);
  };
const only =
  (...types: string[]): Call =>
  (_r, v) => (types.includes(typeOf(v)) ? [v] : []);
/** The items of the input with the key a filter gives each. */
const keyed = (r: Run, v: unknown, n: Node, env: Env, doing: string) => list(v, doing).map((x) => ({ x, k: r.all(n, x, env) }));
const sortKeyed = (xs: Array<{ x: unknown; k: unknown[] }>) => xs.sort((a, b) => compare(a.k, b.k));
const groups = (xs: Array<{ x: unknown; k: unknown[] }>): unknown[][] => {
  const out: Array<{ k: unknown[]; xs: unknown[] }> = [];
  for (const { x, k } of sortKeyed(xs)) {
    const last = out[out.length - 1];
    if (last && compare(last.k, k) === 0) last.xs.push(x);
    else out.push({ k, xs: [x] });
  }
  return out.map((g) => g.xs);
};
const extreme = (xs: Array<{ x: unknown; k: unknown[] }>, max: boolean): unknown => (xs.length ? xs.reduce((a, b) => (max ? (compare(b.k, a.k) >= 0 ? b : a) : compare(b.k, a.k) < 0 ? b : a)).x : null);
const flat = (v: unknown[], depth: number): unknown[] => {
  if (depth < 0) throw new JqError('The depth of flatten must not be negative');
  return v.flat(Math.min(depth, 1000));
};
const entriesOf = (v: unknown) => {
  if (!isObj(v)) throw new JqError(`${shown(v)} has no entries`);
  return Object.entries(v).map(([key, value]) => ({ key, value }));
};
const fromEntries = (v: unknown): Obj => {
  const out: Obj = {};
  for (const e of list(v, 'made into an object')) {
    const o = isObj(e) ? e : {};
    const k = ['key', 'k', 'name', 'Name', 'Key', 'K'].map((x) => own(o, x)).find((x) => x !== null && x !== false) ?? (own(o, 'key') === false ? false : null);
    if (typeof k === 'object' && k !== null) throw new JqError(`The key of an entry is a text, not ${shown(k)}`);
    put(out, k === null ? 'null' : String(k), ['value', 'v', 'Value', 'V'].map((x) => own(o, x)).find((x) => x !== null) ?? null);
  }
  return out;
};
const matchObject = (m: RegExpExecArray, input: string) => {
  const points = (s: string) => [...s].length;
  const names = Object.keys(m.groups ?? {});
  // (which name a group has is not in the match: the ones with a name are the ones whose text is the same, in order)
  let next = 0;
  return {
    offset: points(input.slice(0, m.index)),
    length: points(m[0]),
    string: m[0],
    captures: m.slice(1).map((s) => {
      const name = next < names.length && m.groups![names[next]!] === s ? names[next++]! : null;
      return { offset: s === undefined ? -1 : points(input.slice(0, m.index + m[0].indexOf(s))), length: s === undefined ? 0 : points(s), string: s ?? null, name };
    }),
  };
};
const captures = (m: RegExpExecArray): Obj => {
  const o: Obj = {};
  for (const [k, x] of Object.entries(m.groups ?? {})) put(o, k, x ?? null);
  return o;
};
const seconds = (v: unknown) => {
  const d = new Date(num(v, 'todate') * 1000);
  if (Number.isNaN(d.getTime())) throw new JqError(`${shown(v)} is not a time`);
  return d.toISOString().replace(/\.\d+Z$/, 'Z');
};
const fromDate = (v: unknown) => {
  const t = Date.parse(str(v, 'fromdate'));
  if (Number.isNaN(t)) throw new JqError(`${shown(v)} is not a date (2026-12-30T10:00:00Z)`);
  return Math.floor(t / 1000);
};
const math = (name: string, f: (x: number) => number): Call => plain((v) => f(num(v, name)));
function substitute(global: boolean): Call {
  return function* (r, v, args, env) {
    const s = str(v, 'sub');
    const ms = r.matches(v, args.length > 2 ? [args[0]!, args[2]!] : [args[0]!], env, 'sub', global ? 'g' : '');
    let out = '';
    let at = 0;
    for (const m of ms) {
      out += s.slice(at, m.index) + str(r.one(args[1]!, captures(m), env), 'sub');
      at = m.index + m[0].length;
    }
    yield small(out + s.slice(at));
  };
}
const anyAll =
  (all: boolean): Call =>
  function* (r, v, args, env) {
    // any / all; any(f); any(generator; f)
    const items = args.length === 2 ? r.ev(args[0]!, v, env) : each(v);
    const f = args[args.length - 1];
    for (const x of items) for (const c of f ? r.ev(f, x, env) : [x]) if (truthy(c) !== all) return yield !all;
    yield all;
  };

const CALLS: Record<string, Call> = {
  'empty/0': () => [],
  'not/0': plain((v) => !truthy(v)),
  'error/0': (_r, v) => {
    throw new JqError(text(v), v);
  },
  'error/1': (r, v, a, env) => {
    const e = r.one(a[0]!, v, env);
    throw new JqError(text(e), e);
  },
  'length/0': plain((v) => (v === null || v === undefined ? 0 : typeof v === 'string' ? [...v].length : typeof v === 'number' ? Math.abs(v) : typeof v === 'boolean' ? (() => { throw new JqError(`${shown(v)} has no length`); })() : Object.keys(v).length)),
  'utf8bytelength/0': plain((v) => utf8(str(v, 'utf8bytelength')).length),
  'type/0': plain(typeOf),
  'keys/0': plain((v) => keysOf(v, true)),
  'keys_unsorted/0': plain((v) => keysOf(v, false)),
  'has/1': withArg((v, k) => {
    if (isObj(v) && typeof k === 'string') return Object.hasOwn(v, k);
    if (Array.isArray(v) && typeof k === 'number') return k >= 0 && k < v.length;
    throw new JqError(`Cannot check whether ${typeOf(v)} has a ${typeOf(k)} key`);
  }),
  'in/1': withArg((k, o) => (isObj(o) ? Object.hasOwn(o, String(k)) : Array.isArray(o) && typeof k === 'number' && k >= 0 && k < o.length)),
  'contains/1': withArg(contains),
  'inside/1': withArg((v, a) => contains(a, v)),
  'select/1': function* (r, v, a, env) {
    for (const c of r.ev(a[0]!, v, env)) if (truthy(c)) yield v;
  },
  'map/1': (r, v, a, env) => [each(v).flatMap((x) => r.all(a[0]!, x, env))],
  'map_values/1': (r, v, a, env) => r.ev({ t: 'set', op: '|=', a: { t: 'each', of: { t: 'id' } }, b: a[0]! }, v, env),
  'to_entries/0': plain(entriesOf),
  'from_entries/0': plain(fromEntries),
  'with_entries/1': (r, v, a, env) => [fromEntries(entriesOf(v).flatMap((e) => r.all(a[0]!, e, env)))],
  'add/0': plain((v) => add(each(v))),
  'add/1': (r, v, a, env) => [add(r.all(a[0]!, v, env))],
  'any/0': anyAll(false),
  'any/1': anyAll(false),
  'any/2': anyAll(false),
  'all/0': anyAll(true),
  'all/1': anyAll(true),
  'all/2': anyAll(true),
  'range/1': (r, v, a, env) => CALLS['range/3']!(r, v, [{ t: 'lit', v: 0 }, a[0]!, { t: 'lit', v: 1 }], env),
  'range/2': (r, v, a, env) => CALLS['range/3']!(r, v, [a[0]!, a[1]!, { t: 'lit', v: 1 }], env),
  'range/3': function* (r, v, a, env) {
    for (const from of r.ev(a[0]!, v, env))
      for (const to of r.ev(a[1]!, v, env))
        for (const by of r.ev(a[2]!, v, env)) {
          const [i0, n, s] = [num(from, 'range'), num(to, 'range'), num(by, 'range')];
          if (s) for (let i = i0; s > 0 ? i < n : i > n; i += s) (r.tick(), yield i);
        }
  },
  'floor/0': math('floor', Math.floor),
  'ceil/0': math('ceil', Math.ceil),
  'round/0': math('round', (x) => Math.sign(x) * Math.round(Math.abs(x))),
  'sqrt/0': math('sqrt', Math.sqrt),
  'abs/0': math('abs', Math.abs),
  'log/0': math('log', Math.log),
  'log2/0': math('log2', Math.log2),
  'log10/0': math('log10', Math.log10),
  'exp/0': math('exp', Math.exp),
  'pow/2': (r, v, a, env) => [num(r.one(a[0]!, v, env), 'pow') ** num(r.one(a[1]!, v, env), 'pow')],
  'tostring/0': plain(text),
  'tonumber/0': plain((v) => {
    if (typeof v === 'number') return v;
    if (typeof v === 'string' && /^\s*-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(v)) return Number(v);
    throw new JqError(`${shown(v)} cannot be parsed as a number`);
  }),
  'toboolean/0': plain((v) => {
    if (typeof v === 'boolean') return v;
    if (v === 'true' || v === 'false') return v === 'true';
    throw new JqError(`${shown(v)} cannot be parsed as a boolean`);
  }),
  'tojson/0': plain((v) => JSON.stringify(v ?? null)),
  'fromjson/0': plain((v) => {
    try {
      return JSON.parse(str(v, 'fromjson')) as unknown;
    } catch (e) {
      if (e instanceof JqError) throw e;
      throw new JqError(`${shown(v)} is not JSON`);
    }
  }),
  'ascii_downcase/0': plain((v) => str(v, 'ascii_downcase').replace(/[A-Z]/g, (c) => c.toLowerCase())),
  'ascii_upcase/0': plain((v) => str(v, 'ascii_upcase').replace(/[a-z]/g, (c) => c.toUpperCase())),
  'trim/0': plain((v) => str(v, 'trim').trim()),
  'ltrim/0': plain((v) => str(v, 'ltrim').trimStart()),
  'rtrim/0': plain((v) => str(v, 'rtrim').trimEnd()),
  'startswith/1': withArg((v, a) => str(v, 'startswith').startsWith(str(a, 'startswith'))),
  'endswith/1': withArg((v, a) => str(v, 'endswith').endsWith(str(a, 'endswith'))),
  'ltrimstr/1': withArg((v, a) => (typeof v === 'string' && typeof a === 'string' && v.startsWith(a) ? v.slice(a.length) : v)),
  'rtrimstr/1': withArg((v, a) => (typeof v === 'string' && typeof a === 'string' && a && v.endsWith(a) ? v.slice(0, -a.length) : v)),
  'split/1': withArg((v, a) => splitText(str(v, 'split'), str(a, 'split'))),
  'join/1': withArg((v, a) => {
    const by = str(a, 'join');
    return small(
      list(v, 'joined')
        .map((x) => {
          if (typeof x === 'object' && x !== null) throw new JqError(`${shown(x)} cannot be joined`);
          return x === null ? '' : String(x);
        })
        .join(by),
    );
  }),
  'explode/0': plain((v) => [...str(v, 'explode')].map((c) => c.codePointAt(0)!)),
  'implode/0': plain((v) => {
    try {
      return list(v, 'imploded').map((c) => String.fromCodePoint(num(c, 'implode'))).join('');
    } catch (e) {
      throw e instanceof JqError ? e : new JqError('implode needs the numbers of characters');
    }
  }),
  'sort/0': plain((v) => [...list(v, 'sorted')].sort(compare)),
  'sort_by/1': (r, v, a, env) => [sortKeyed(keyed(r, v, a[0]!, env, 'sorted')).map((e) => e.x)],
  'group_by/1': (r, v, a, env) => [groups(keyed(r, v, a[0]!, env, 'grouped'))],
  'unique/0': plain((v) => groups(list(v, 'made unique').map((x) => ({ x, k: [x] }))).map((g) => g[0])),
  'unique_by/1': (r, v, a, env) => [groups(keyed(r, v, a[0]!, env, 'made unique')).map((g) => g[0])],
  'min/0': plain((v) => extreme(list(v, 'searched').map((x) => ({ x, k: [x] })), false)),
  'max/0': plain((v) => extreme(list(v, 'searched').map((x) => ({ x, k: [x] })), true)),
  'min_by/1': (r, v, a, env) => [extreme(keyed(r, v, a[0]!, env, 'searched'), false)],
  'max_by/1': (r, v, a, env) => [extreme(keyed(r, v, a[0]!, env, 'searched'), true)],
  'reverse/0': plain((v) => (v === null || v === undefined ? [] : typeof v === 'string' ? [...v].reverse().join('') : [...list(v, 'reversed')].reverse())),
  'flatten/0': plain((v) => flat(list(v, 'flattened'), 1000)),
  'flatten/1': withArg((v, d) => flat(list(v, 'flattened'), num(d, 'flatten'))),
  'transpose/0': plain((v) => {
    const rows = list(v, 'transposed').map((x) => list(x, 'transposed'));
    const width = rows.reduce((m, x) => Math.max(m, x.length), 0);
    if (width * rows.length > MAX_SIZE) throw new JqLimit('The filter makes a value that is too big');
    return Array.from({ length: width }, (_, i) => rows.map((x) => x[i] ?? null));
  }),
  'first/0': plain((v) => get(v, 0)),
  'last/0': plain((v) => get(v, -1)),
  'first/1': function* (r, v, a, env) {
    for (const x of r.ev(a[0]!, v, env)) return yield x;
  },
  'last/1': (r, v, a, env) => r.all(a[0]!, v, env).slice(-1),
  'nth/1': withArg(get),
  'limit/2': function* (r, v, a, env) {
    let left = num(r.one(a[0]!, v, env), 'limit');
    if (left > 0)
      for (const x of r.ev(a[1]!, v, env)) {
        yield x;
        if (--left <= 0) return;
      }
  },
  'isempty/1': (r, v, a, env) => {
    for (const _ of r.ev(a[0]!, v, env)) return [false];
    return [true];
  },
  'index/1': withArg((v, a) => ((indices(v, a) as unknown[] | null) ?? [])[0] ?? null),
  'rindex/1': withArg((v, a) => ((indices(v, a) as unknown[] | null) ?? []).slice(-1)[0] ?? null),
  'indices/1': withArg(indices),
  'recurse/0': (r, v) => recurse(r, v),
  'recurse/1': (r, v, a, env) => recurse(r, v, (x) => r.ev(a[0]!, x, env)),
  'walk/1': (r, v, a, env) => {
    const go = (x: unknown): unknown => {
      let next = x;
      if (Array.isArray(x)) next = x.flatMap((y) => [go(y)]);
      else if (isObj(x)) {
        const o: Obj = {};
        for (const [k, y] of Object.entries(x)) put(o, k, go(y));
        next = o;
      }
      return r.one(a[0]!, next, env);
    };
    return [go(v)];
  },
  'while/2': (r, v, a, env) => (function* () { for (let x = v; truthy(r.one(a[0]!, x, env)); x = r.one(a[1]!, x, env)) yield x; })(),
  'until/2': (r, v, a, env) => {
    let x = v;
    while (!truthy(r.one(a[0]!, x, env))) x = r.one(a[1]!, x, env);
    return [x];
  },
  'del/1': (r, v, a, env) => [r.without(v, [...r.at(a[0]!, { p: [], v }, env)].map((o) => o.p))],
  'path/1': function* (r, v, a, env) {
    for (const o of r.at(a[0]!, { p: [], v }, env)) yield o.p;
  },
  'paths/0': function* (r, v) {
    for (const o of r.at({ t: 'rec' }, { p: [], v }, undefined)) if (o.p.length) yield o.p;
  },
  'paths/1': function* (r, v, a, env) {
    for (const o of r.at({ t: 'rec' }, { p: [], v }, undefined)) if (o.p.length && truthy(r.one(a[0]!, o.v, env))) yield o.p;
  },
  'getpath/1': withArg((v, p) => list(p, 'used as a path').reduce((x, k) => (x === null ? null : get(x, k)), v)),
  'values/0': (_r, v) => (v === null || v === undefined ? [] : [v]),
  'nulls/0': only('null'),
  'booleans/0': only('boolean'),
  'numbers/0': only('number'),
  'strings/0': only('string'),
  'arrays/0': only('array'),
  'objects/0': only('object'),
  'iterables/0': only('array', 'object'),
  'scalars/0': only('null', 'boolean', 'number', 'string'),
  'now/0': () => [Date.now() / 1000],
  'todate/0': plain(seconds),
  'todateiso8601/0': plain(seconds),
  'fromdate/0': plain(fromDate),
  'fromdateiso8601/0': plain(fromDate),
  'test/1': (r, v, a, env) => [r.matches(v, a, env, 'test').length > 0],
  'test/2': (r, v, a, env) => [r.matches(v, a, env, 'test').length > 0],
  'match/1': (r, v, a, env) => r.matches(v, a, env, 'match').map((m) => matchObject(m, v as string)),
  'match/2': (r, v, a, env) => r.matches(v, a, env, 'match').map((m) => matchObject(m, v as string)),
  'capture/1': (r, v, a, env) => r.matches(v, a, env, 'capture').map(captures),
  'capture/2': (r, v, a, env) => r.matches(v, a, env, 'capture').map(captures),
  'scan/1': (r, v, a, env) => r.matches(v, a, env, 'scan', 'g').map((m) => (m.length > 1 ? m.slice(1).map((x) => x ?? null) : m[0])),
  'sub/2': substitute(false),
  'sub/3': substitute(false),
  'gsub/2': substitute(true),
  'gsub/3': substitute(true),
};

/* ------------------------------------------------------------------ what others call */

function read(filter: string): Node {
  if (filter.length > MAX_TEXT) throw new JqError(`A filter has at most ${MAX_TEXT} characters`);
  try {
    return new Reader(filter.trim() || '.').whole();
  } catch (e) {
    throw e instanceof RangeError ? new JqError('The filter is nested too deeply') : e;
  }
}

/** Why a filter cannot be read, or undefined. */
export function jqProblem(filter: string): string | undefined {
  try {
    read(filter);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

/** Every value a filter gives for `input` (which is not changed). Throws JqError. */
export function jq(filter: string, input: unknown, o: JqOptions = {}): unknown[] {
  const n = read(filter);
  const max = o.maxResults ?? 100_000;
  const out: unknown[] = [];
  try {
    for (const x of new Run(o).ev(n, input ?? null, undefined)) {
      if (out.length >= max) throw new JqLimit(`The filter gives more than ${max} values`);
      out.push(x ?? null);
    }
  } catch (e) {
    throw e instanceof RangeError ? new JqError('The filter goes too deep or makes a value that is too big') : e;
  }
  return out;
}

/**
 * Whether a text typed as a filter is jq rather than JSONPath: it begins with a dot, `[.` or `{`, calls a function, or has a
 * pipe. What only JSONPath has (`$`, `[*]`, `@`, `..name`) says it is not.
 */
export function looksLikeJq(filter: string): boolean {
  const f = filter.trim();
  if (!f || f.startsWith('$') || /\[\s*(\*|\?)|@\.|^\.\.[\w*]/.test(f)) return false;
  return /^(\.|\[\s*\.|\{)/.test(f) || /\|/.test(f) || (/^[a-z_]\w*\(/.test(f) && Object.keys(CALLS).some((k) => k.startsWith(`${/^\w+/.exec(f)![0]}/`)));
}
