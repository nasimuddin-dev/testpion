import { addQuestion, askKey, parseAsk, templateRegex, typedVariableValue, type AskQuestion, type VariableType } from '@testpion/shared';
import type { Redactor } from '../util/redact.js';
import { dynamicValue } from './dynamic.js';

/**
 * Variable scopes in increasing precedence (later scopes override earlier ones):
 * Global → Workspace → Environment → Collection → Request → Runtime.
 */
export const SCOPE_ORDER = ['global', 'workspace', 'environment', 'collection', 'request', 'runtime'] as const;
export type ScopeName = (typeof SCOPE_ORDER)[number];

export interface SecretReader {
  /** Synchronous read so template resolution stays synchronous. */
  get(name: string): string | undefined;
}

export interface ResolveOptions {
  /** Allow `{{$env.NAME}}` lookups: every variable (the CLI, CI), or only the named ones (the app; see envAccess). */
  allowEnv?: boolean;
  /**
   * With allowEnv, which OS environment variables `{{$env.NAME}}` may read: 'all', or a list of names. A collection
   * shared with you could otherwise send `{{$env.AWS_SECRET_ACCESS_KEY}}` anywhere the moment you run it.
   */
  envAccess?: 'all' | string[];
}

const TEMPLATE = templateRegex();
/** Most variable lookups while one string is resolved (a request URL or body); generous for any real template. */
const MAX_EXPANSIONS = 100_000;
/** Deepest chain of variables naming variables. */
const MAX_NESTING = 32;

export class VariableScope {
  private scopes = new Map<ScopeName, Map<string, unknown>>();
  private secretKeys = new Set<string>();
  /**
   * Values that are data, not definitions: what a run wrote (an extract, a script, a webhook's or a flow's inputs) and the
   * fields of a data row. `{{placeholders}}` inside them are text: only a variable defined in a file or an environment
   * may name other variables, so a response or a caller cannot make the run read a secret by returning "{{apiKey}}".
   */
  private literalKeys = new Map<ScopeName, Set<string>>();
  readonly unresolved = new Set<string>();
  /**
   * Variables whose values refer back to themselves ({{a}} = "{{b}}", {{b}} = "{{a}}"), as "a → b → a". Their names
   * are in `unresolved` too: the placeholder is left as it is rather than sent half-resolved.
   */
  readonly cycles = new Set<string>();
  private cycleHits = 0;
  /** What the resolved texts asked for (`{{?One-time code}}`), answered or not, by label. */
  readonly questions = new Map<string, AskQuestion>();
  /** `{{$env.NAME}}` references that the env allow-list kept out (the UI says how to allow them). */
  readonly blockedEnv = new Set<string>();

  constructor(
    private secrets?: SecretReader,
    private redactor?: Redactor,
    private opts: ResolveOptions = { allowEnv: true },
  ) {
    for (const s of SCOPE_ORDER) this.scopes.set(s, new Map());
  }

  /** Create a child that shares nothing but a copy of current values (runtime writes stay local). */
  /** Counts every change to a value (a set, an unset, a replaced scope): a reader that kept the last answer knows when it is stale. */
  version = 0;

  clone(): VariableScope {
    const c = new VariableScope(this.secrets, this.redactor, this.opts);
    for (const [name, m] of this.scopes) c.scopes.set(name, new Map(m));
    for (const k of this.secretKeys) c.secretKeys.add(k);
    for (const [name, keys] of this.literalKeys) c.literalKeys.set(name, new Set(keys));
    return c;
  }

  /**
   * A copy that cannot read secrets: the variables flagged secret are gone and `$secret.` / `$env.` answer nothing, so
   * their placeholders stay as written. What a script that may not read secrets is shown of a request.
   */
  cloneWithoutSecrets(): VariableScope {
    const c = this.clone();
    c.secrets = undefined;
    c.opts = { ...c.opts, allowEnv: false };
    for (const m of c.scopes.values()) for (const k of c.secretKeys) m.delete(k);
    return c;
  }

  /** `literal`: the names among `values` that are data (a data row's fields), see `literalKeys`. */
  setScope(scope: ScopeName, values: Record<string, unknown> | Array<{ key: string; value: unknown; enabled?: boolean; secret?: boolean; valueType?: VariableType }>, literal?: Iterable<string>): void {
    const m = new Map<string, unknown>();
    if (Array.isArray(values)) {
      for (const v of values) {
        if (v.enabled === false || !v.key) continue;
        // a typed variable is its real value here (a number, a boolean, parsed JSON): scripts get that, {{name}} writes it as JSON does
        m.set(v.key, typedVariableValue(v.valueType, v.value));
        if (v.secret) this.markSecret(v.key, v.value);
      }
    } else {
      for (const [k, v] of Object.entries(values)) m.set(k, v);
    }
    this.scopes.set(scope, m);
    const lit = literal ? new Set(literal) : undefined;
    if (lit?.size) this.literalKeys.set(scope, lit);
    else this.literalKeys.delete(scope);
    this.version++;
  }

  /** Every variable name defined in any scope (for "did you mean" when a reference has no value). */
  names(): string[] {
    const out = new Set<string>();
    for (const m of this.scopes.values()) for (const k of m.keys()) out.add(k);
    return [...out];
  }

  markSecret(key: string, value: unknown): void {
    this.secretKeys.add(key);
    if (typeof value === 'string') this.redactor?.addSecret(value);
  }

  isSecret(key: string): boolean {
    return this.secretKeys.has(key);
  }

  /**
   * Write one value. A value of the runtime or the request scope is data (`literal`, see `literalKeys`: what a run or a caller
   * gives, already resolved); one written to another scope is a definition unless `literal` says it came from the run (a
   * script's tp.environment.set).
   */
  set(key: string, value: unknown, scope: ScopeName = 'runtime', o: { literal?: boolean } = {}): void {
    this.scopes.get(scope)!.set(key, value);
    const lit = this.literalKeys.get(scope);
    if (o.literal ?? (scope === 'runtime' || scope === 'request')) (lit ?? this.literalKeys.set(scope, new Set()).get(scope)!).add(key);
    else lit?.delete(key);
    this.version++;
  }

  /** The answer to a question (`{{?label}}`): text as it is typed, never a template; hidden everywhere when the label names a secret. */
  answer(label: string, value: string): void {
    this.set(askKey(label), value);
    if (parseAsk(askKey(label))?.secret) this.markSecret(askKey(label), value);
  }

  unset(key: string, scope: ScopeName = 'runtime'): void {
    this.scopes.get(scope)!.delete(key);
    this.literalKeys.get(scope)?.delete(key);
    this.version++;
  }

  /** Whether the value a name resolves to is data (its placeholders are not resolved again). */
  private isLiteral(expr: string): boolean {
    let name = expr.trim();
    if (name.startsWith('?')) return true; // an answer, or the default written in the question
    if (name.startsWith('vault:')) name = name.slice(6);
    for (;;) {
      for (let i = SCOPE_ORDER.length - 1; i >= 0; i--) {
        const s = SCOPE_ORDER[i]!;
        if (this.scopes.get(s)!.has(name)) return !!this.literalKeys.get(s)?.has(name);
      }
      // {{user.name}}: the value comes from `user`
      const dot = name.indexOf('.');
      if (dot <= 0) return false;
      name = name.slice(0, dot);
    }
  }

  has(key: string): boolean {
    return this.lookup(key) !== undefined;
  }

  get(key: string): unknown {
    return this.lookup(key);
  }

  /** Merged view of all scopes (for display / scripts). Secret values are included — callers must redact. */
  /** Values defined in one scope only (e.g. the environment), for Postman-style tp.environment access. */
  scopeValues(scope: ScopeName): Record<string, unknown> {
    return Object.fromEntries(this.scopes.get(scope)!);
  }

  toObject(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const s of SCOPE_ORDER) for (const [k, v] of this.scopes.get(s)!) out[k] = v;
    return out;
  }

  /** Where does a key resolve from? Useful for the UI "variable inspector". */
  describe(key: string): { scope: ScopeName; value: unknown; secret: boolean } | undefined {
    for (let i = SCOPE_ORDER.length - 1; i >= 0; i--) {
      const s = SCOPE_ORDER[i]!;
      const m = this.scopes.get(s)!;
      if (m.has(key)) return { scope: s, value: m.get(key), secret: this.secretKeys.has(key) };
    }
    return undefined;
  }

  private lookup(expr: string): unknown {
    const name = expr.trim();
    if (name.startsWith('?')) return this.asked(name);
    if (name.startsWith('$')) {
      // a loop's own $index / $item (set on the step) come before the dynamic variables
      for (let i = SCOPE_ORDER.length - 1; i >= 0; i--) {
        const m = this.scopes.get(SCOPE_ORDER[i]!)!;
        if (m.has(name)) return m.get(name);
      }
      const dot = name.indexOf('.');
      if (dot > 0 && (name.startsWith('$item.') || name.startsWith('$row.'))) {
        let cur = this.lookup(name.slice(0, dot));
        for (const part of name.slice(dot + 1).split('.')) {
          if (cur == null || typeof cur !== 'object') return undefined;
          cur = (cur as Record<string, unknown>)[part];
        }
        return cur;
      }
      return this.dynamic(name);
    }
    // Postman Vault references ({{vault:apiKey}}) read the variable of the same name (keep it secret)
    if (name.startsWith('vault:')) return this.lookup(name.slice(6));
    for (let i = SCOPE_ORDER.length - 1; i >= 0; i--) {
      const m = this.scopes.get(SCOPE_ORDER[i]!)!;
      if (m.has(name)) return m.get(name);
    }
    // dotted access into object values: {{user.name}}, {{args.customer_id}}
    const dot = name.indexOf('.');
    if (dot > 0) {
      let cur = this.lookup(name.slice(0, dot));
      for (const part of name.slice(dot + 1).split('.')) {
        if (cur == null || typeof cur !== 'object') return undefined;
        cur = (cur as Record<string, unknown>)[part];
      }
      return cur;
    }
    return undefined;
  }

  /** `?label|default|…`: the answer (a variable named `?label` in any scope), else the default; undefined when it has neither. */
  private asked(name: string): unknown {
    const q = parseAsk(name);
    if (!q) return undefined;
    addQuestion(this.questions, q);
    const given = this.describe(askKey(q.label))?.value;
    if (q.secret && typeof given === 'string') this.redactor?.addSecret(given);
    return given ?? this.questions.get(q.label)!.defaultValue;
  }

  private dynamic(name: string): unknown {
    // Postman-compatible dynamic variables ($guid, $timestamp, $randomFirstName …), see dynamic.ts
    const d = dynamicValue(name);
    if (d !== undefined) return d;
    if (name.startsWith('$env.')) {
      if (!this.opts.allowEnv) return undefined;
      const key = name.slice(5);
      const access = this.opts.envAccess ?? 'all';
      if (access !== 'all' && !access.some((a) => a.toLowerCase() === key.toLowerCase())) {
        this.blockedEnv.add(key);
        return undefined;
      }
      const v = process.env[key];
      if (v && /key|token|secret|password/i.test(name)) this.redactor?.addSecret(v);
      return v;
    }
    if (name.startsWith('$secret.')) {
      const v = this.secrets?.get(name.slice(8));
      if (v) this.redactor?.addSecret(v);
      return v;
    }
    return undefined;
  }

  /**
   * A variable's value with the placeholders in it resolved too ({{baseUrl}} = "{{host}}/api"), as Postman does.
   * `stack` holds the names being resolved: meeting one again is a cycle, reported instead of looping.
   */
  private lookupNested(expr: string, stack: string[]): unknown {
    const name = expr.trim();
    // a value that names itself twice at every level (v1 = {{v0}}{{v0}}, v2 = {{v1}}{{v1}} …) is no cycle, but expands to 2^n lookups
    // and text: the work of one string is bounded, and what goes past stays as the placeholder
    if (++this.work > MAX_EXPANSIONS || stack.length >= MAX_NESTING) {
      this.unresolved.add(name);
      this.cycleHits++;
      this.cycles.add(`${[...stack.slice(-3), name].join(' → ')} (expansion limit)`);
      return undefined;
    }
    if (stack.includes(name)) {
      const from = stack.indexOf(name);
      this.cycleHits++;
      this.cycles.add([...stack.slice(from), name].join(' → '));
      for (const n of stack.slice(from)) this.unresolved.add(n);
      return undefined;
    }
    const v = this.lookup(expr);
    if (typeof v !== 'string' || v.indexOf('{{') < 0 || name.startsWith('$') || this.isLiteral(name)) return v;
    const before = this.cycleHits;
    const out = this.resolveIn(v, [...stack, name]);
    // part of a cycle: the placeholder stays as it is
    return this.cycleHits > before ? undefined : out;
  }

  private resolveIn(input: string, stack: string[]): string {
    if (!input || input.indexOf('{{') < 0) return input;
    return input.replace(TEMPLATE, (whole, expr: string) => {
      const v = this.lookupNested(expr, stack);
      if (v === undefined) {
        this.unresolved.add(expr.trim());
        return whole;
      }
      if (this.secretKeys.has(expr.trim()) && typeof v === 'string') this.redactor?.addSecret(v);
      return typeof v === 'object' ? JSON.stringify(v) : String(v);
    });
  }

  /** Replace `{{var}}` placeholders in a string. Unknown placeholders (and cycles) are left intact and recorded. */
  resolve(input: string): string {
    this.work = 0;
    return this.resolveIn(input, []);
  }

  /** Lookups made resolving the current string (see lookupNested). */
  private work = 0;

  /**
   * Deeply resolve templates in any JSON-like value. A string that is exactly one placeholder
   * (e.g. `"{{count}}"`) resolves to the raw typed value, so numbers/objects survive.
   */
  resolveDeep<T>(value: T): T {
    if (typeof value === 'string') {
      const m = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(value);
      if (m) {
        this.work = 0;
        const v = this.lookupNested(m[1]!, []);
        if (v !== undefined) {
          if (this.secretKeys.has(m[1]!.trim()) && typeof v === 'string') this.redactor?.addSecret(v);
          return v as T;
        }
      }
      return this.resolve(value) as T;
    }
    if (Array.isArray(value)) return value.map((v) => this.resolveDeep(v)) as T;
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.resolveDeep(v);
      return out as T;
    }
    return value;
  }
}

/** Extract `{{name}}` references from a template (for "missing variable" warnings and prompt variable forms). */
export { templateVariables } from '@testpion/shared';
