/**
 * Reads values out of JavaScript source without running it: the configuration a web page passes to a library
 * (`createApiReference('#app', { url: '/openapi.json', onLoad: () => {} })`). Objects, arrays, strings, templates, numbers,
 * variables declared in the same script, `location.origin` and joined strings are understood; anything else (a function, a
 * call, a condition) is `undefined`, and what comes after it is still read.
 */

const IDENT = /[\p{ID_Start}$_][\p{ID_Continue}$]*/uy;
const NUMBER = /-?(?:0x[\da-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/iy;
/** Values inside each other: deeper ones are not read. */
const MAX_DEPTH = 200;
/** Calls (and assignments) of one name that are read: a page has one or two. */
const MAX_PLACES = 20;

export interface JsScript {
  /** The arguments of every call of this function. */
  calls(name: string): unknown[][];
  /** The values assigned to this path (`el.dataset.configuration = …` is `dataset.configuration`). */
  assigned(path: string): unknown[];
  /** The value of a variable declared in the script. */
  variable(name: string): unknown;
  /** The source text an object was read from, when it can be told. */
  textOf(value: unknown): string | undefined;
}

export function readScript(src: string, opts: { origin?: string; href?: string } = {}): JsScript {
  const variables = new Map<string, number>();
  const callsAt = new Map<string, number[]>();
  const assignedAt = new Map<string, number[]>();
  const spans = new WeakMap<object, [number, number]>();
  /** Variables being read: `const a = a` ends. */
  const reading = new Set<string>();
  let pos = 0;
  let depth = 0;
  /** Values that may still be read: lists of lists of one variable double with every line, and a page is not trusted. */
  let left = 1_000_000 + src.length;
  /** The depth where the value being read began: a statement can end there. */
  let base = 0;

  const skipSpace = (): void => {
    for (;;) {
      while (pos < src.length && /\s/.test(src[pos]!)) pos++;
      if (src.startsWith('//', pos)) {
        const end = src.indexOf('\n', pos);
        pos = end < 0 ? src.length : end + 1;
      } else if (src.startsWith('/*', pos)) {
        const end = src.indexOf('*/', pos + 2);
        pos = end < 0 ? src.length : end + 2;
      } else return;
    }
  };
  const match = (re: RegExp): string | undefined => {
    re.lastIndex = pos;
    const m = re.exec(src)?.[0];
    if (m) pos += m.length;
    return m || undefined;
  };

  /** A quoted text or a template; undefined when a template holds something that cannot be read. */
  const readString = (): string | undefined => {
    const quote = src[pos++]!;
    let out = '';
    let known = true;
    while (pos < src.length) {
      const c = src[pos]!;
      if (c === quote) {
        pos++;
        return known ? out : undefined;
      }
      // a line cannot end inside '…': it was no text (a quote in a regular expression)
      if (c === '\n' && quote !== '`') return undefined;
      if (quote === '`' && c === '$' && src[pos + 1] === '{') {
        pos += 2;
        const v = readValue();
        skipSpace();
        if (src[pos] === '}') pos++;
        if (typeof v === 'string' || typeof v === 'number') out += v;
        else known = false;
        continue;
      }
      if (c !== '\\') {
        out += c;
        pos++;
        continue;
      }
      const e = src[pos + 1] ?? '';
      pos += 2;
      const hex = e === 'x' ? /[\da-f]{2}/iy : e === 'u' ? (src[pos] === '{' ? /\{[\da-f]{1,6}\}/iy : /[\da-f]{4}/iy) : undefined;
      if (hex) {
        const code = parseInt((match(hex) ?? '').replace(/[{}]/g, ''), 16);
        if (code <= 0x10ffff) out += e === 'u' ? (code > 0xffff ? String.fromCodePoint(code) : String.fromCharCode(code)) : String.fromCharCode(code);
      } else if (e === '\r' && src[pos] === '\n') pos++;
      else if (e !== '\n' && e !== '\r') out += { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' }[e] ?? e;
    }
    return undefined;
  };

  /** Past an expression that is not understood, to the `,` `;` or closing bracket after it. */
  const skipExpression = (): void => {
    let open = 0;
    while (pos < src.length) {
      skipSpace();
      const c = src[pos];
      if (c === undefined) return;
      if (c === '"' || c === "'" || c === '`') {
        readString();
        continue;
      }
      if (c === '(' || c === '[' || c === '{') open++;
      else if (c === ')' || c === ']' || c === '}') {
        if (!open) return;
        open--;
      } else if ((c === ',' || c === ';') && !open) return;
      pos++;
    }
  };

  const readObject = (): Record<string, unknown> => {
    const start = pos++;
    const out = Object.create(null) as Record<string, unknown>;
    for (;;) {
      skipSpace();
      const c = src[pos];
      if (c === undefined) break;
      if (c === '}') {
        pos++;
        break;
      }
      if (c === ',') {
        pos++;
        continue;
      }
      const before = pos;
      const quoted = c === '"' || c === "'";
      const key = quoted ? readString() : (match(IDENT) ?? match(NUMBER));
      skipSpace();
      if (key !== undefined && src[pos] === ':') {
        pos++;
        const v = readValue();
        if (v !== undefined) out[key] = v;
      } else if (key !== undefined && !quoted && (src[pos] === ',' || src[pos] === '}')) {
        const v = variable(key);
        if (v !== undefined) out[key] = v;
      } else skipExpression(); // a method, `...rest`, a computed key
      // something that is neither (a stray bracket): go on after it, never stay
      if (pos === before) pos++;
    }
    spans.set(out, [start, pos]);
    return out;
  };

  const readArray = (close: ']' | ')'): unknown[] => {
    pos++;
    const out: unknown[] = [];
    for (;;) {
      skipSpace();
      const c = src[pos];
      if (c === undefined) return out;
      if (c === close) {
        pos++;
        return out;
      }
      if (c === ',') {
        pos++;
        continue;
      }
      const before = pos;
      out.push(readValue());
      if (pos === before) pos++;
    }
  };

  const readPrimary = (): unknown => {
    if (--left < 0) return undefined;
    skipSpace();
    const c = src[pos];
    if (c === undefined) return undefined;
    if (c === '"' || c === "'" || c === '`') return readString();
    if (c === '{') return readObject();
    if (c === '[') return readArray(']');
    const n = match(NUMBER);
    if (n) return Number(n);
    let path = match(IDENT);
    if (!path) return undefined;
    while (src[pos] === '.' && /[\p{ID_Start}$_]/u.test(src[pos + 1] ?? '')) {
      pos++;
      path += `.${match(IDENT)}`;
    }
    if (path === 'true') return true;
    if (path === 'false') return false;
    if (path === 'null') return null;
    if (path === 'JSON.stringify' && src[pos] === '(') return readArray(')')[0];
    if (path === 'JSON.parse' && src[pos] === '(') {
      const text = readArray(')')[0];
      try {
        return typeof text === 'string' ? (JSON.parse(text) as unknown) : undefined;
      } catch {
        return undefined;
      }
    }
    if (/^((window|document|self|globalThis)\.)?location\.origin$/.test(path)) return opts.origin;
    if (/^((window|document|self|globalThis)\.)?location\.href$/.test(path)) return opts.href;
    // `options.swaggerDoc`: a member of a variable
    const [root, ...members] = path.split('.');
    let v = variable(root!);
    for (const m of members) v = v && typeof v === 'object' && !Array.isArray(v) && Object.hasOwn(v, m) ? (v as Record<string, unknown>)[m] : undefined;
    return v;
  };

  const readValue = (): unknown => {
    if (depth >= MAX_DEPTH) {
      skipExpression();
      return undefined;
    }
    depth++;
    try {
      let v = readPrimary();
      for (;;) {
        skipSpace();
        const c = src[pos];
        if (c === undefined || c === ',' || c === ';' || c === '}' || c === ']' || c === ')') return v;
        // a statement without a semicolon ends with its line
        if (depth === base + 1 && /\n\s*$/.test(src.slice(Math.max(0, pos - 200), pos)) && c !== '+' && c !== '.' && c !== '?') return v;
        if (c !== '+' || src[pos + 1] === '+') {
          skipExpression();
          return undefined;
        }
        pos++;
        const next = readPrimary();
        v = typeof v === 'string' && (typeof next === 'string' || typeof next === 'number') ? v + next : undefined;
      }
    } finally {
      depth--;
    }
  };

  /** A value somewhere else in the script, without losing the place. */
  const readAt = <T>(at: number, read: () => T): T => {
    const [p, b] = [pos, base];
    pos = at;
    base = depth;
    try {
      return read();
    } finally {
      pos = p;
      base = b;
    }
  };
  const variable = (name: string): unknown => {
    const at = variables.get(name);
    if (at === undefined || reading.has(name)) return undefined;
    reading.add(name);
    try {
      return readAt(at, readValue);
    } finally {
      reading.delete(name);
    }
  };

  // one pass over the script: where things are declared, called and assigned (not inside texts and comments)
  const add = (m: Map<string, number[]>, k: string, at: number): void => void (m.get(k)?.push(at) ?? m.set(k, [at]));
  let declared = false;
  while (pos < src.length) {
    skipSpace();
    const c = src[pos];
    if (c === undefined) break;
    if (c === '"' || c === "'" || c === '`') {
      readString();
      continue;
    }
    const word = match(IDENT);
    if (!word) {
      pos++;
      continue;
    }
    if (word === 'const' || word === 'let' || word === 'var') {
      declared = true;
      continue;
    }
    const member = src[pos - word.length - 1] === '.';
    skipSpace();
    if (src[pos] === '(') add(callsAt, word, pos);
    else if (src[pos] === '=' && src[pos + 1] !== '=' && src[pos + 1] !== '>') {
      if (declared && !variables.has(word)) variables.set(word, pos + 1);
      else if (member) add(assignedAt, `${/([\p{ID_Continue}$]+)\.$/u.exec(src.slice(Math.max(0, pos - word.length - 80), src.lastIndexOf(word, pos)))?.[1] ?? ''}.${word}`, pos + 1);
    }
    declared = false;
  }
  pos = 0;

  return {
    calls: (name) => (callsAt.get(name) ?? []).slice(0, MAX_PLACES).map((at) => readAt(at, () => readArray(')'))),
    assigned: (path) => (assignedAt.get(path) ?? []).slice(0, MAX_PLACES).map((at) => readAt(at, readValue)),
    variable,
    textOf: (v) => {
      const s = v && typeof v === 'object' ? spans.get(v) : undefined;
      return s && src.slice(...s);
    },
  };
}
