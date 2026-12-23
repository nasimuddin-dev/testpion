/** A document against a compiled XML Schema (eval/xsd.ts compiles it; the overview of what is read is there). */
import { ApsError } from '../errors.js';
import { builtinType, checkSimple, typeLabel, type SimpleEnv } from './xsd-types.js';
import { XS, XSI, MAX_XML_BYTES, MAX_XML_DEPTH, MAX_MATCH_STEPS, type XNode, parseXml, elementsOf, textOf, attrsOf, attrNS, lookupNs, keyOf, NOT_SPACE, type Wildcard, type Group, type Particle, type Path, type ElementDecl, type AttrDecl, type AttrUse, type ComplexType, type Type, type Model, type CompiledXsd, type XsdError, type XsdResult, typeName, derivationProblem } from './xsd-model.js';

/* ------------------------------------------------------------------ validating a document */

/** Thrown inside a validation when the list of errors is full. */
const FULL = Symbol('enough errors');

class Validator {
  readonly errors: XsdError[] = [];
  private readonly ids = new Set<string>();
  private readonly idrefs: Array<{ value: string; node: XNode; attr?: string }> = [];
  /** The value of each simple element and attribute, as its type reads it (identity constraints compare these). */
  private readonly keys = new Map<XNode, string>();

  constructor(
    private readonly m: Model,
    private readonly maxErrors: number,
  ) {}

  private pathOf(el: XNode): string {
    const parts: string[] = [];
    for (let n: XNode | null | undefined = el; n && n.nodeType === 1; n = n.parentNode) {
      let label = n.nodeName;
      const parent: XNode | null | undefined = n.parentNode;
      if (parent && parent.nodeType === 1) {
        let count = 0;
        let index = 0;
        for (let c: XNode | null | undefined = parent.firstChild; c; c = c.nextSibling) {
          if (c.nodeType !== 1 || c.nodeName !== n.nodeName) continue;
          count++;
          if (c === n) index = count;
        }
        if (count > 1) label += `[${index}]`;
      }
      parts.unshift(label);
    }
    return `/${parts.join('/')}`;
  }

  private err(el: XNode, message: string, attr?: string): void {
    this.errors.push({ path: `${this.pathOf(el)}${attr ? `/@${attr}` : ''}`, message, ...(el.lineNumber ? { line: el.lineNumber } : {}) });
    if (this.errors.length >= this.maxErrors) throw FULL;
  }

  private env(el: XNode, attr?: string): SimpleEnv {
    return {
      ns: (p) => lookupNs(el, p),
      id: (v) => {
        if (this.ids.has(v)) return `the ID '${v}' is used more than once in the document`;
        this.ids.add(v);
        return undefined;
      },
      idref: (v) => void this.idrefs.push({ value: v, node: el, ...(attr ? { attr } : {}) }),
    };
  }

  run(root: XNode): void {
    const decl = this.m.elements.get(keyOf(root));
    if (!decl) {
      const same = [...this.m.elements.values()].filter((d) => d.name === root.localName);
      const declared = [...this.m.elements.values()].slice(0, 8).map((d) => `<${d.name}>`);
      this.err(
        root,
        same.length
          ? `the root element <${root.nodeName}> is in ${root.namespaceURI ? `the namespace ${root.namespaceURI}` : 'no namespace'}, but the schema declares it in ${same[0]!.ns ? `the namespace ${same[0]!.ns}` : 'no namespace'}`
          : `the root element <${root.nodeName}> is not declared in the schema (declared: ${declared.join(', ') || 'no elements'})`,
      );
      return;
    }
    this.element(root, decl, 1);
    for (const r of this.idrefs) if (!this.ids.has(r.value)) this.err(r.node, `the IDREF '${r.value}' has no ID in the document`, r.attr);
  }

  /** The type an xsi:type names, as the document writes it. */
  private namedType(el: XNode, value: string): Type | undefined {
    const v = value.trim();
    const at = v.indexOf(':');
    const ns = lookupNs(el, at < 0 ? '' : v.slice(0, at));
    if (ns === undefined && at >= 0) return undefined;
    const local = at < 0 ? v : v.slice(at + 1);
    if (ns === XS) return local === 'anyType' ? this.m.anyType : builtinType(local);
    return this.m.types.get(`{${ns ?? ''}}${local}`);
  }

  private element(el: XNode, decl: ElementDecl, depth: number): void {
    if (decl.abstract) this.err(el, `the element <${el.nodeName}> is abstract: one of the elements of its substitution group goes here`);
    let type = decl.type!;
    const xsiType = attrNS(el, XSI, 'type');
    if (xsiType !== undefined) {
      const t = this.namedType(el, xsiType);
      if (!t) return this.err(el, `xsi:type="${xsiType}" does not name a type of the schema`);
      const blocked = new Set([...decl.block, ...(type.kind === 'complex' ? type.block : [])]);
      const problem = derivationProblem(t, type, blocked, this.m.anyType);
      if (problem) return this.err(el, `xsi:type="${xsiType}" cannot be used here: the type ${problem}`);
      type = t;
    }
    this.withType(el, type, decl, depth);
    if (decl.constraints.length) this.identity(el, decl);
  }

  private withType(el: XNode, type: Type, decl: ElementDecl | undefined, depth: number): void {
    if (depth > MAX_XML_DEPTH) return this.err(el, `the document is nested deeper than ${MAX_XML_DEPTH} elements: the rest of this branch is not checked`);
    if (type.kind === 'complex' && type.abstract) return this.err(el, `the type ${typeName(type)} of <${el.nodeName}> is abstract: say which type it is with xsi:type`);
    const nilText = attrNS(el, XSI, 'nil')?.trim();
    let nil = false;
    if (nilText !== undefined) {
      if (!['true', 'false', '1', '0'].includes(nilText)) this.err(el, `xsi:nil is true or false, not "${nilText}"`);
      else if (!decl?.nillable) this.err(el, `xsi:nil is not allowed on <${el.nodeName}>: the schema does not say nillable="true"`);
      else nil = nilText === 'true' || nilText === '1';
    }
    const kids = elementsOf(el);
    const text = textOf(el);
    if (type.kind === 'complex') this.attributes(el, type);
    else for (const a of attrsOf(el)) if (a.namespaceURI !== XSI) this.err(el, `the attribute '${a.nodeName}' is not allowed: <${el.nodeName}> has a simple type`, a.nodeName);
    if (nil) {
      if (kids.length || text) this.err(el, `<${el.nodeName}> says xsi:nil="true", so it must be empty`);
      if (decl?.fixed !== undefined) this.err(el, `<${el.nodeName}> has a fixed value and cannot be nil`);
      return;
    }
    const st = type.kind === 'simple' ? type : type.simpleType;
    if (st) {
      if (kids.length) return this.err(kids[0]!, `<${el.nodeName}> holds a value (${typeLabel(st)}), not elements: <${kids[0]!.nodeName}> is not allowed`);
      const value = text === '' ? (decl?.fixed ?? decl?.default ?? '') : text;
      const r = checkSimple(st, value, this.env(el));
      if (r.error) return this.err(el, r.error);
      if (decl?.fixedKey !== undefined && r.key !== decl.fixedKey) this.err(el, `the value of <${el.nodeName}> is fixed: '${decl.fixed}', not '${text.trim()}'`);
      if (this.m.hasIdentity) this.keys.set(el, r.key);
      return;
    }
    const ct = type as ComplexType;
    if (!ct.mixed && NOT_SPACE.test(text)) this.err(el, `text is not allowed in <${el.nodeName}>: it holds ${ct.particle ? 'elements only' : 'nothing'}`);
    if (ct.mixed && decl?.fixed !== undefined && (kids.length || (text === '' ? decl.fixed : text) !== decl.fixed)) this.err(el, `the value of <${el.nodeName}> is fixed: '${decl.fixed}'`);
    this.children(el, ct, kids, depth);
  }

  private attributes(el: XNode, ct: ComplexType): void {
    const seen = new Set<string>();
    for (const a of attrsOf(el)) {
      const ns = a.namespaceURI ?? '';
      if (ns === XSI && ['type', 'nil', 'schemaLocation', 'noNamespaceSchemaLocation'].includes(a.localName)) continue;
      const key = `{${ns}}${a.localName}`;
      const use = ct.attrs.get(key);
      if (use) {
        seen.add(key);
        this.attribute(el, a, use.decl, use);
      } else if (ct.anyAttr?.allow(ns)) {
        const g = ct.anyAttr.skip ? undefined : this.m.attributes.get(key);
        if (g) this.attribute(el, a, g);
      } else this.err(el, `the attribute '${a.nodeName}' is not allowed on <${el.nodeName}>`, a.nodeName);
    }
    for (const [key, use] of ct.attrs) if (use.required && !seen.has(key)) this.err(el, `the attribute '${use.decl.name}' is required on <${el.nodeName}>`);
  }

  private attribute(el: XNode, a: XNode, decl: AttrDecl, use?: AttrUse): void {
    const r = checkSimple(decl.type, a.value ?? '', this.env(el, a.nodeName));
    if (r.error) return this.err(el, r.error, a.nodeName);
    if (use?.fixedKey !== undefined && r.key !== use.fixedKey) this.err(el, `the attribute '${a.nodeName}' is fixed: '${use.fixed}', not '${a.value}'`, a.nodeName);
    if (this.m.hasIdentity) this.keys.set(a, r.key);
  }

  /** An element the schema lets through without saying what it is (xs:any): checked when the schema happens to declare it. */
  private lax(el: XNode, depth: number): void {
    if (depth > MAX_XML_DEPTH) return;
    const g = this.m.elements.get(keyOf(el));
    if (g) return this.element(el, g, depth);
    const xsiType = attrNS(el, XSI, 'type');
    const t = xsiType === undefined ? undefined : this.namedType(el, xsiType);
    if (t) return this.withType(el, t, undefined, depth);
    for (const a of attrsOf(el)) {
      const d = this.m.attributes.get(keyOf(a));
      if (d) this.attribute(el, a, d);
    }
    for (const k of elementsOf(el)) this.lax(k, depth + 1);
  }

  /** The child elements against the content model, then each child against what it matched. */
  private children(el: XNode, ct: ComplexType, kids: XNode[], depth: number): void {
    const n = kids.length;
    const root = ct.particle;
    const picks = new Array<ElementDecl | Wildcard | undefined>(n);
    if (!root) {
      if (n) this.err(kids[0]!, `<${kids[0]!.nodeName}> is not expected: <${el.nodeName}> holds no elements`);
      return;
    }
    const keys = kids.map(keyOf);
    const memo = new Map<number, number[]>();
    let steps = 0;
    const cap = MAX_MATCH_STEPS + 50 * n;
    const tick = (k = 1): void => {
      if ((steps += k) > cap)
        throw new ApsError('ValidationError', `XML Schema: the content model of <${el.nodeName}> is too ambiguous to check (${n} child elements took more than ${cap} steps)`, {
          suggestions: ['Write the content model so that each child can match one particle only.'],
        });
    };
    // the furthest child no particle took, and what was looked for there
    let far = -1;
    let expected: ElementDecl[] = [];
    let anyExpected = false;
    const miss = (j: number, term: ElementDecl | Wildcard): void => {
      if (j > far) {
        far = j;
        expected = [];
        anyExpected = false;
      }
      if (j !== far) return;
      if (term.kind === 'any') anyExpected = true;
      else if (!expected.includes(term) && expected.length < 8) expected.push(term);
    };
    /** What a child is when a particle of this term takes it. */
    const hitOf = (term: ElementDecl | Wildcard, j: number): ElementDecl | Wildcard | undefined => {
      if (j >= n) return undefined;
      if (term.kind === 'element') return term.key === keys[j] ? term : term.subs?.get(keys[j]!);
      return term.allow(kids[j]!.namespaceURI ?? '') ? term : undefined;
    };
    const leaf = (term: ElementDecl | Wildcard, j: number): boolean => {
      const hit = hitOf(term, j);
      if (!hit) {
        miss(j, term);
        return false;
      }
      // (kept for a document that does not match: its children are still checked against what took them on the way)
      const had = picks[j];
      if (!had || (had.kind === 'any' && hit.kind === 'element')) picks[j] = hit;
      return true;
    };
    /** The positions a particle can end at when it starts at child `i`. */
    const ends = (p: Particle, i: number): number[] => {
      const k = p.id * (n + 1) + i;
      const known = memo.get(k);
      if (known) return known;
      tick();
      let out: number[];
      const t = p.term;
      if (t.kind === 'element' || t.kind === 'any') {
        let c = 0;
        while (c < p.max && leaf(t, i + c)) c++;
        tick(c);
        out = [];
        for (let m = p.min; m <= c; m++) out.push(i + m);
      } else out = [...rounds(p, t, i).out];
      memo.set(k, out);
      return out;
    };
    /**
     * In a choice (or a sequence of one part) that repeats without limit, an element that may itself repeat without limit
     * need not: its further occurrences are further rounds of the group (`(item+)+` is `(item)+`; with minOccurs 2, rounds of
     * two or three make every number from two on). Such a round is `short`: a long list then takes a step for each child,
     * not one for each pair of them. The same holds for a part of a longer sequence when every other part may be left out
     * (`(a?, b*)+`: each b is a round of its own), which `sequence` looks at part by part.
     */
    const isShort = (p: Particle, g: Group): boolean => p.max === Infinity && (g.kind === 'choice' || g.kind === 'sequence');
    /** Whether the parts of a sequence other than `q` may all be left out. */
    const alone = (g: Group, q: Particle): boolean => g.parts.every((x) => x === q || x.min === 0);
    const endsIn = (q: Particle, i: number, short: boolean): number[] => {
      const t = q.term;
      if (!short || q.max !== Infinity || (t.kind !== 'element' && t.kind !== 'any')) return ends(q, i);
      const k = -(q.id * (n + 1) + i) - 1;
      const known = memo.get(k);
      if (known) return known;
      tick();
      const most = Math.max(1, 2 * q.min - 1);
      let c = 0;
      while (c < most && leaf(t, i + c)) c++;
      tick(c);
      const out: number[] = [];
      for (let m = q.min; m <= c; m++) out.push(i + m);
      memo.set(k, out);
      return out;
    };
    /** A sequence from child `j`: after each part, the positions reached, each with the position its part started at. */
    const sequence = (g: Group, j: number, short: boolean): Array<Map<number, number>> | undefined => {
      const stages: Array<Map<number, number>> = [];
      let cur: number[] = [j];
      for (const q of g.parts) {
        const next = new Map<number, number>();
        for (const x of cur) for (const e of endsIn(q, x, short && alone(g, q))) if (!next.has(e)) next.set(e, x);
        tick(cur.length);
        if (!next.size) return undefined;
        stages.push(next);
        cur = [...next.keys()];
      }
      return stages;
    };
    /** The elements of an xs:all from child `j` (each once at most, in any order): which part takes each child, and where the group may end. */
    const allOf = (g: Group, j: number, note: boolean): { ends: number[]; took: ElementDecl[] } => {
      const used = new Set<Particle>();
      const out: number[] = [];
      const took: ElementDecl[] = [];
      for (let at = j; ; at++) {
        if (g.parts.every((q) => q.min === 0 || used.has(q))) out.push(at);
        const q = g.parts.find((x) => !used.has(x) && x.max > 0 && (note ? leaf(x.term as ElementDecl, at) : hitOf(x.term as ElementDecl, at)));
        if (!q) break;
        used.add(q);
        took.push(hitOf(q.term as ElementDecl, at) as ElementDecl);
        tick();
      }
      return { ends: out, took };
    };
    /** One round of a group from child `j`: where it can end. */
    const once = (g: Group, j: number, short: boolean): Iterable<number> => {
      if (g.kind === 'choice') {
        const out = new Set<number>();
        for (const q of g.parts) for (const e of endsIn(q, j, short)) out.add(e);
        return out;
      }
      if (g.kind === 'all') return allOf(g, j, true).ends;
      const stages = sequence(g, j, short);
      return !stages ? [] : stages.length ? stages[stages.length - 1]!.keys() : [j];
    };
    /**
     * A group repeated from child `i`: `out` is where it can end; `layers[k - 1]` is where k rounds that each take a child can
     * end, each position with where its last round started. A group that can match nothing owes no rounds (empty rounds make
     * up the number), so only rounds that take a child are counted.
     */
    const rounds = (p: Particle, g: Group, i: number): { out: Set<number>; layers: Array<Map<number, number>>; min: number } => {
      const short = isShort(p, g);
      const first = [...once(g, i, short)];
      const min = first.includes(i) ? 0 : p.min;
      const out = new Set<number>();
      if (min === 0) out.add(i);
      const layers: Array<Map<number, number>> = [];
      let layer = [i];
      for (let k = 1; k <= p.max && layer.length; k++) {
        const next = new Map<number, number>();
        for (const j of layer) for (const e of k === 1 ? first : once(g, j, short)) if (e !== j && !next.has(e)) next.set(e, j);
        tick(layer.length);
        if (k >= min) {
          // (without a limit on the rounds, a position reached before leads nowhere new)
          if (p.max === Infinity) for (const e of [...next.keys()]) if (out.has(e)) next.delete(e);
          for (const e of next.keys()) out.add(e);
        }
        layers.push(next);
        layer = [...next.keys()];
      }
      return { out, layers, min };
    };
    /** Children `i` to `e` are what the particle takes (`e` is one of its ends): says which declaration each child is. */
    const assign = (p: Particle, i: number, e: number): void => {
      tick();
      const t = p.term;
      if (t.kind === 'element' || t.kind === 'any') {
        for (let j = i; j < e; j++) picks[j] = hitOf(t, j);
        return;
      }
      if (e === i) return;
      const { layers, min } = rounds(p, t, i);
      const short = isShort(p, t);
      const last = layers.findIndex((m, k) => k + 1 >= min && m.has(e));
      const chain = [e];
      for (let k = last; k >= 0; k--) chain.push(layers[k]!.get(chain[chain.length - 1]!)!);
      for (let r = chain.length - 1; r > 0; r--) {
        const a = chain[r]!;
        const b = chain[r - 1]!;
        if (t.kind === 'choice')
          assign(
            t.parts.find((q) => endsIn(q, a, short).includes(b))!,
            a,
            b,
          );
        else if (t.kind === 'all')
          allOf(t, a, false)
            .took.slice(0, b - a)
            .forEach((d, k) => (picks[a + k] = d));
        else {
          const stages = sequence(t, a, short)!;
          const cuts = [b];
          for (let s = stages.length - 1; s >= 0; s--) cuts.unshift(stages[s]!.get(cuts[0]!)!);
          t.parts.forEach((q, s) => assign(q, cuts[s]!, cuts[s + 1]!));
        }
      }
    };
    const fin = ends(root, 0);
    if (fin.includes(n)) assign(root, 0, n);
    else {
      let at = Math.max(far, 0);
      for (const e of fin) if (e > at) at = e;
      const names = at === far ? [...new Set(expected.map((d) => `<${d.name}>`)), ...(anyExpected ? ['another element'] : [])] : [];
      if (at < n) {
        const kid = kids[at]!;
        const sameName = at === far ? expected.find((d) => d.name === kid.localName && d.key !== keys[at]) : undefined;
        const hint = sameName
          ? ` (<${kid.localName}> is expected in ${sameName.ns ? `the namespace ${sameName.ns}` : 'no namespace'}, this one is in ${kid.namespaceURI ? `the namespace ${kid.namespaceURI}` : 'no namespace'})`
          : '';
        this.err(kid, `<${kid.nodeName}> is not expected here: ${names.length ? `expected ${names.join(' or ')}` : `no more elements are allowed in <${el.nodeName}>`}${hint}`);
      } else this.err(el, `the content of <${el.nodeName}> is incomplete: expected ${names.join(' or ') || 'more elements'}`);
    }
    for (let j = 0; j < n; j++) {
      const pick = picks[j];
      if (!pick) continue;
      if (pick.kind === 'element') this.element(kids[j]!, pick, depth + 1);
      else if (!pick.skip) this.lax(kids[j]!, depth + 1);
    }
  }

  /* ---------------------------------------------------------------- unique, key, keyref */

  private select(el: XNode, paths: Path[]): XNode[] {
    const out = new Set<XNode>();
    for (const p of paths) {
      let cur: XNode[] = [el];
      // (one by one: a list of a hundred thousand children is too long to spread into a call)
      if (p.deep) for (let k = 0; k < cur.length; k++) for (const c of elementsOf(cur[k]!)) cur.push(c);
      for (const s of p.steps) {
        const next: XNode[] = [];
        for (const n of cur) for (const c of s.attr ? attrsOf(n) : elementsOf(n)) if ((s.local === '*' || c.localName === s.local) && (s.ns === null || (c.namespaceURI ?? '') === s.ns)) next.push(c);
        cur = next;
      }
      for (const n of cur) out.add(n);
    }
    return [...out];
  }

  private identity(el: XNode, decl: ElementDecl): void {
    const tables = new Map<string, Set<string>>();
    for (const c of decl.constraints) {
      const table = new Set<string>();
      if (c.kind !== 'keyref') tables.set(c.key, table);
      for (const target of this.select(el, c.selector)) {
        const values: string[] = [];
        const shown: string[] = [];
        let missing = -1;
        let many = false;
        c.fields.forEach((f, k) => {
          const found = this.select(target, f);
          if (found.length > 1) many = true;
          else if (!found.length) missing = missing < 0 ? k : missing;
          else {
            const node = found[0]!;
            const text = node.nodeType === 2 ? (node.value ?? '') : textOf(node);
            values.push(this.keys.get(node) ?? `string:${text}`);
            shown.push(text.trim());
          }
        });
        if (many) this.err(target, `a field of the ${c.kind} '${c.name}' selects more than one node here`);
        else if (missing >= 0) {
          if (c.kind === 'key') this.err(target, `the key '${c.name}' needs a value here: ${c.fieldTexts[missing]} is missing`);
        } else {
          const tuple = JSON.stringify(values);
          if (c.kind === 'keyref') {
            if (!tables.get(c.refer!)?.has(tuple)) this.err(target, `the keyref '${c.name}' has the value '${shown.join(', ')}', which no ${c.refer!.slice(c.refer!.indexOf('}') + 1)} has`);
          } else if (table.has(tuple)) this.err(target, `the value '${shown.join(', ')}' is used more than once (${c.kind} '${c.name}')`);
          else table.add(tuple);
        }
      }
    }
  }
}

/**
 * A document against a compiled schema. `valid` is true when nothing differs; `errors` says where and what (the first
 * `maxErrors`, 20 unless said). Throws a ValidationError only when a content model is too ambiguous to check in bounded time.
 */
export function validateXml(xmlText: string, compiled: CompiledXsd, opts: { maxErrors?: number } = {}): XsdResult {
  const only = (message: string): XsdResult => {
    const at = /\(line (\d+)\)/.exec(message);
    return { valid: false, errors: [{ path: '/', message, ...(at ? { line: Number(at[1]) } : {}) }] };
  };
  if (Buffer.byteLength(xmlText, 'utf8') > MAX_XML_BYTES) return only('the document is larger than 8 MiB: it is not checked against the schema');
  const parsed = parseXml(xmlText);
  if (!parsed.root) return only(parsed.problem!);
  const v = new Validator(compiled.model as Model, Math.max(1, Math.floor(opts.maxErrors ?? 20)));
  try {
    v.run(parsed.root);
  } catch (e) {
    if (e !== FULL) throw e;
  }
  return { valid: v.errors.length === 0, errors: v.errors };
}
