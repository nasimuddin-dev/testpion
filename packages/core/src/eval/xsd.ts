/**
 * XML Schema 1.0 validation in plain TypeScript (no native library, no WebAssembly): `compileXsd` reads a schema, `validateXml`
 * checks a document against it and says where it differs.
 *
 *   const schema = compileXsd(xsdText, { resolve: (schemaLocation) => readTheFile(schemaLocation) });
 *   const r = validateXml(xmlText, schema);   // { valid, errors: [{ path: '/order/items/item[2]/qty', message, line }] }
 *
 * What is read: global and local elements, references, named and anonymous complex types, sequence / choice / all with
 * minOccurs and maxOccurs, groups and attribute groups, attributes (use, default, fixed), simpleContent and complexContent
 * (extension and restriction), mixed content, xs:any and xs:anyAttribute, nillable and xsi:nil, xsi:type, abstract types and
 * elements, substitution groups, block, the form defaults and target namespaces, xs:include and xs:import (through `resolve`),
 * unique / key / keyref with simple selectors, and the simple types of xsd-types.ts.
 *
 * Anything else is refused when the schema is compiled, with the construct and its line: a validator that says "valid"
 * wrongly is worse than none. Known limits, by design: processContents="strict" is treated as lax (an element the schema
 * does not know is accepted there); a restriction of a complex type is checked as its own content model, not against its
 * base; `final` is not checked (it limits schemas, not documents); the rule that a content model is not ambiguous is not
 * checked, the matcher tries every way instead.
 *
 * The content model matcher keeps, for every particle and position, the set of positions the particle can end at (memoized),
 * so `(a, b?), b` and other models where a greedy matcher fails are matched properly, in a number of steps that is bounded.
 * Once the children match, one way through the model is walked back to say which declaration each child is (when a model
 * is ambiguous there may be several ways: the first found is taken).
 */
import { ANY_SIMPLE, builtinType, checkSimple, isNCName, listType, restrictType, schemaError, unionType, type RawFacet, type SimpleEnv, type SimpleType } from './xsd-types.js';
import { XS, XML_NS, MAX_SCHEMA_BYTES, MAX_SCHEMA_DEPTH, MAX_SCHEMA_DOCUMENTS, type XNode, parseXml, elementsOf, attrsOf, lookupNs, type Wildcard, type Group, type Particle, type Step, type Path, type Identity, type ElementDecl, type AttrDecl, type AttrUse, type AttrSet, type ComplexType, type Type, type Model, type CompiledXsd, type XsdCompileOptions, derivationProblem } from './xsd-model.js';

export { validateXml } from './xsd-validate.js';
export type { CompiledXsd, XsdCompileOptions, XsdError, XsdResult } from './xsd-model.js';

/* ------------------------------------------------------------------ reading a schema */

interface Doc {
  tns: string;
  qualifiedElements: boolean;
  qualifiedAttrs: boolean;
  block: Set<string>;
  /** Included without a namespace into a schema that has one: its names are in that namespace. */
  chameleon: boolean;
}
interface Raw {
  node: XNode;
  doc: Doc;
}
type Attrs = Record<string, string | undefined>;

const FACETS = 'enumeration pattern whiteSpace length minLength maxLength minInclusive maxInclusive minExclusive maxExclusive totalDigits fractionDigits';
const MODEL = 'group all choice sequence';
const ATTRS = 'attribute attributeGroup anyAttribute';
const line = (n: XNode): number | undefined => n.lineNumber;
const bool = (v: string | undefined): boolean => v !== undefined && (v.trim() === 'true' || v.trim() === '1');

class Compiler {
  private nextId = 1;
  private readonly raw = { element: new Map<string, Raw>(), type: new Map<string, Raw>(), attribute: new Map<string, Raw>(), group: new Map<string, Raw>(), attributeGroup: new Map<string, Raw>() };
  private readonly elements = new Map<string, ElementDecl>();
  private readonly types = new Map<string, Type>();
  private readonly attributes = new Map<string, AttrDecl>();
  private readonly groups = new Map<string, Group>();
  /** The groups being read whose own model the reader is in: a reference to one of them is a group that contains itself. An element's type starts anew (a group may hold an element whose type holds the group). */
  private openGroups = new Set<string>();
  private readonly attrGroups = new Map<string, AttrSet | null>();
  private readonly building = new Set<string>();
  private readonly complexTypes: ComplexType[] = [];
  private readonly allElements: ElementDecl[] = [];
  private readonly loaded = new Set<string>();
  private readonly withoutLocation = new Set<string>();
  private documents = 0;
  private hasIdentity = false;
  private readonly anyType: ComplexType;

  constructor(private readonly opts: XsdCompileOptions) {
    const anything: Wildcard = { kind: 'any', allow: () => true, skip: false };
    this.anyType = {
      kind: 'complex',
      name: 'anyType',
      abstract: false,
      mixed: true,
      block: new Set(),
      base: undefined as unknown as Type,
      method: 'restriction',
      own: { uses: [] },
      state: 2,
      attrs: new Map(),
      anyAttr: anything,
      particle: { id: this.nextId++, min: 0, max: Infinity, term: anything },
    };
    this.anyType.base = this.anyType;
    // the attributes of the xml: namespace, which schemas use by reference
    const lang = unionType([builtinType('language')!, restrictType(builtinType('string')!, [{ name: 'enumeration', value: '' }])], 'xml:lang');
    const space = restrictType(builtinType('NCName')!, [
      { name: 'enumeration', value: 'default' },
      { name: 'enumeration', value: 'preserve' },
    ]);
    for (const [name, type] of [
      ['lang', lang],
      ['space', space],
      ['base', builtinType('anyURI')!],
      ['id', builtinType('ID')!],
    ] as Array<[string, SimpleType]>)
      this.attributes.set(`{${XML_NS}}${name}`, { name: `xml:${name}`, key: `{${XML_NS}}${name}`, type });
  }

  /** The attributes and child elements of a schema element, when all of them are ones this validator reads. */
  private read(el: XNode, attrs: string, kids = ''): { a: Attrs; kids: XNode[] } {
    const allowed = attrs.split(' ');
    const a: Attrs = {};
    for (const at of attrsOf(el)) {
      // (attributes of another namespace are notes for other tools)
      if (at.namespaceURI) continue;
      if (at.nodeName !== 'id' && !allowed.includes(at.nodeName)) throw schemaError(`the attribute ${at.nodeName} of xs:${el.localName} is not supported`, line(el));
      a[at.nodeName] = at.value ?? '';
    }
    const allowedKids = kids.split(' ');
    const out: XNode[] = [];
    for (const k of elementsOf(el)) {
      if (k.namespaceURI !== XS) throw schemaError(`<${k.nodeName}> inside xs:${el.localName} is not an element of XML Schema`, line(k));
      if (k.localName === 'annotation') continue;
      if (!allowedKids.includes(k.localName)) throw schemaError(`xs:${k.localName} inside xs:${el.localName} is not supported`, line(k));
      out.push(k);
    }
    return { a, kids: out };
  }

  private qname(el: XNode, value: string, doc: Doc): { ns: string; local: string; key: string } {
    const v = value.trim();
    const at = v.indexOf(':');
    const prefix = at < 0 ? '' : v.slice(0, at);
    const local = at < 0 ? v : v.slice(at + 1);
    if (!isNCName(local) || (prefix && !isNCName(prefix))) throw schemaError(`"${value}" is not a name`, line(el));
    let ns = lookupNs(el, prefix);
    if (ns === undefined) {
      if (prefix) throw schemaError(`the prefix ${prefix} of "${v}" is not declared`, line(el));
      ns = doc.chameleon ? doc.tns : '';
    }
    return { ns, local, key: `{${ns}}${local}` };
  }

  private nameOf(a: Attrs, el: XNode): string {
    const name = a.name?.trim();
    if (!name || !isNCName(name)) throw schemaError(`xs:${el.localName} needs a name${name ? ` ("${name}" is not one)` : ''}`, line(el));
    return name;
  }

  /* ---------------------------------------------------------------- documents */

  /**
   * Where a schemaLocation leads, from the document that names it: a path from the folder of the first schema document
   * (`common/types.xsd` naming `base.xsd` means `common/base.xsd`). A URL and a path from a root stay as they are written.
   */
  private locate(loc: string, from: string | undefined): string {
    if (/^[a-z][a-z0-9+.-]*:/i.test(loc) || /^[\\/]/.test(loc)) return loc;
    const parts = (from ?? '').split(/[\\/]/).slice(0, -1);
    for (const p of loc.split(/[\\/]/)) {
      if (!p || p === '.') continue;
      if (p === '..' && parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else parts.push(p);
    }
    return parts.join('/');
  }

  /**
   * Reads one schema document: its top-level definitions are kept by name, its includes and imports are read too.
   * `location` is where the document is (see `locate`); `expect.named` is its schemaLocation as it was written, for messages.
   */
  load(text: string, location?: string, expect: { ns?: string; includer?: Doc; named?: string } = {}): Doc {
    const where = expect.named ? ` "${expect.named}"` : '';
    if (++this.documents > MAX_SCHEMA_DOCUMENTS) throw schemaError(`more than ${MAX_SCHEMA_DOCUMENTS} schema documents are included or imported`);
    if (Buffer.byteLength(text, 'utf8') > MAX_SCHEMA_BYTES) throw schemaError(`the schema${where} is larger than 1 MiB`);
    if (!text.trim()) throw schemaError(`the schema${where} is empty`);
    if (/<!DOCTYPE/i.test(text)) throw schemaError(`the schema${where} has a DOCTYPE, which is not read`);
    const parsed = parseXml(text);
    if (!parsed.root) throw schemaError(`the schema${where} is ${parsed.problem}`);
    const root = parsed.root;
    if (root.namespaceURI !== XS || root.localName !== 'schema') throw schemaError(`the root of the schema${where} is <${root.nodeName}>, not xs:schema (namespace ${XS})`, line(root));
    // nesting: counted without recursion
    const stack: Array<[XNode, number]> = [[root, 1]];
    while (stack.length) {
      const [n, depth] = stack.pop()!;
      if (depth > MAX_SCHEMA_DEPTH) throw schemaError(`the schema${where} is nested deeper than ${MAX_SCHEMA_DEPTH} elements`, line(n));
      for (const k of elementsOf(n)) stack.push([k, depth + 1]);
    }
    const { a, kids } = this.read(
      root,
      'targetNamespace elementFormDefault attributeFormDefault blockDefault finalDefault version',
      'include import element complexType simpleType attribute group attributeGroup',
    );
    const own = a.targetNamespace ?? '';
    if (a.targetNamespace !== undefined && !own) throw schemaError('targetNamespace is empty: leave it out for a schema without a namespace', line(root));
    const inc = expect.includer;
    if (inc && own && own !== inc.tns) throw schemaError(`the included schema${where} has the target namespace ${own}, not ${inc.tns || 'none'} (use xs:import for another namespace)`, line(root));
    if (expect.ns !== undefined && own !== expect.ns) throw schemaError(`the imported schema${where} has the target namespace ${own || 'none'}, not ${expect.ns || 'none'}`, line(root));
    for (const f of ['elementFormDefault', 'attributeFormDefault'] as const)
      if (a[f] !== undefined && a[f] !== 'qualified' && a[f] !== 'unqualified') throw schemaError(`${f} is qualified or unqualified, not "${a[f]}"`, line(root));
    const doc: Doc = {
      tns: inc ? inc.tns : own,
      qualifiedElements: a.elementFormDefault === 'qualified',
      qualifiedAttrs: a.attributeFormDefault === 'qualified',
      block: new Set(),
      chameleon: !!inc && !own && !!inc.tns,
    };
    doc.block = this.blockOf(a.blockDefault, doc, root);
    // (known from here on: a document that names this one again, directly or in a circle, has it already)
    if (location !== undefined) this.loaded.add(`${doc.tns} ${location}`);
    for (const k of kids) {
      if (k.localName === 'include' || k.localName === 'import') {
        const r = this.read(k, k.localName === 'include' ? 'schemaLocation' : 'namespace schemaLocation').a;
        const loc = r.schemaLocation?.trim();
        if (k.localName === 'include') {
          if (!loc) throw schemaError('xs:include needs a schemaLocation', line(k));
          const path = this.locate(loc, location);
          const mark = `${doc.tns} ${path}`;
          if (this.loaded.has(mark)) continue;
          this.loaded.add(mark);
          this.load(this.readOther(path, loc, k), path, { includer: doc, named: loc });
        } else {
          const ns = r.namespace ?? '';
          if (ns === doc.tns) throw schemaError(`xs:import names the schema's own namespace (${ns || 'none'}): use xs:include`, line(k));
          // (the xml: attributes are built in)
          if (ns === XML_NS) continue;
          if (!loc) {
            this.withoutLocation.add(ns);
            continue;
          }
          const path = this.locate(loc, location);
          const mark = `${ns} ${path}`;
          if (this.loaded.has(mark)) continue;
          this.loaded.add(mark);
          this.load(this.readOther(path, loc, k), path, { ns, named: loc });
        }
        continue;
      }
      const name = (attrsOf(k).find((x) => x.nodeName === 'name')?.value ?? '').trim();
      if (!name || !isNCName(name)) throw schemaError(`a top-level xs:${k.localName} needs a name`, line(k));
      const table = k.localName === 'complexType' || k.localName === 'simpleType' ? this.raw.type : this.raw[k.localName as 'element' | 'attribute' | 'group' | 'attributeGroup'];
      const key = `{${doc.tns}}${name}`;
      if (table.has(key)) throw schemaError(`${k.localName === 'complexType' || k.localName === 'simpleType' ? 'the type' : `the ${k.localName}`} ${name} is defined twice`, line(k));
      table.set(key, { node: k, doc });
    }
    return doc;
  }

  private readOther(path: string, loc: string, at: XNode): string {
    if (!this.opts.resolve)
      throw schemaError(
        `xs:${at.localName} of schemaLocation "${loc}" cannot be read here: give the schema as a file of the workspace (schemaFile), or put the definitions of "${loc}" into the schema`,
        line(at),
      );
    const text = this.opts.resolve(path);
    if (text === undefined) throw schemaError(`the schema "${loc}" (schemaLocation of xs:${at.localName}) was not found`, line(at));
    return text;
  }

  private blockOf(v: string | undefined, doc: Doc, at: XNode): Set<string> {
    if (v === undefined) return doc.block;
    const out = new Set<string>();
    for (const t of v.split(/\s+/).filter(Boolean)) {
      if (t === '#all') for (const m of ['extension', 'restriction', 'substitution']) out.add(m);
      else if (t === 'extension' || t === 'restriction' || t === 'substitution') out.add(t);
      else throw schemaError(`block="${v}": ${t} is not extension, restriction, substitution or #all`, line(at));
    }
    return out;
  }

  /* ---------------------------------------------------------------- types */

  private typeNamed(q: { ns: string; local: string; key: string }, at: XNode): Type {
    if (q.ns === XS) {
      if (q.local === 'anyType') return this.anyType;
      const b = builtinType(q.local);
      if (!b) throw schemaError(`the type xs:${q.local} is not supported`, line(at));
      return b;
    }
    const t = this.typeByKey(q.key);
    if (!t) throw schemaError(`the type ${q.local} (namespace ${q.ns || 'none'}) is not defined${this.withoutLocation.has(q.ns) ? ': its xs:import has no schemaLocation' : ''}`, line(at));
    return t;
  }

  private simpleNamed(q: { ns: string; local: string; key: string }, at: XNode): SimpleType {
    const t = this.typeNamed(q, at);
    if (t.kind !== 'simple') throw schemaError(`the type ${q.local} is a complex type; a simple type is needed here`, line(at));
    return t;
  }

  private typeByKey(key: string): Type | undefined {
    const done = this.types.get(key);
    if (done) return done;
    const r = this.raw.type.get(key);
    if (!r) return undefined;
    const name = key.slice(key.indexOf('}') + 1);
    if (r.node.localName === 'complexType') return this.complexType(r.node, r.doc, key, name);
    if (this.building.has(key)) throw schemaError(`the simple type ${name} is defined in terms of itself`, line(r.node));
    this.building.add(key);
    const t = this.simpleType(r.node, r.doc, name);
    this.building.delete(key);
    this.types.set(key, t);
    return t;
  }

  private facets(nodes: XNode[], doc: Doc): RawFacet[] {
    return nodes.map((f) => {
      const { a } = this.read(f, 'value fixed');
      if (a.value === undefined) throw schemaError(`xs:${f.localName} needs a value`, line(f));
      return { name: f.localName, value: a.value, ...(line(f) ? { line: line(f) } : {}), ns: (p: string) => lookupNs(f, p) ?? (!p && doc.chameleon ? doc.tns : undefined) };
    });
  }

  private simpleType(node: XNode, doc: Doc, name?: string): SimpleType {
    const { kids } = this.read(node, name !== undefined ? 'name final' : '', 'restriction list union');
    if (kids.length !== 1) throw schemaError('xs:simpleType has one of xs:restriction, xs:list or xs:union', line(node));
    const k = kids[0]!;
    /** The type an attribute names, or the one written inside. */
    const fromAttrOrChild = (attr: string | undefined, inner: XNode[]): SimpleType => {
      if (attr !== undefined ? inner.length > 0 : inner.length !== 1) throw schemaError(`xs:${k.localName} names its type or holds one xs:simpleType, not both and not neither`, line(k));
      return attr !== undefined ? this.simpleNamed(this.qname(k, attr, doc), k) : this.simpleType(inner[0]!, doc);
    };
    if (k.localName === 'restriction') {
      const r = this.read(k, 'base', `simpleType ${FACETS}`);
      const base = fromAttrOrChild(
        r.a.base,
        r.kids.filter((x) => x.localName === 'simpleType'),
      );
      if (base === ANY_SIMPLE) throw schemaError('a restriction of xs:anySimpleType is not supported: restrict a type like xs:string', line(k));
      return restrictType(
        base,
        this.facets(
          r.kids.filter((x) => x.localName !== 'simpleType'),
          doc,
        ),
        name,
      );
    }
    if (k.localName === 'list') {
      const r = this.read(k, 'itemType', 'simpleType');
      const item = fromAttrOrChild(r.a.itemType, r.kids);
      if (item.variety === 'list') throw schemaError('the items of a list cannot be lists', line(k));
      return listType(item, name);
    }
    const r = this.read(k, 'memberTypes', 'simpleType');
    const members = [
      ...(r.a.memberTypes ?? '')
        .split(/\s+/)
        .filter(Boolean)
        .map((m) => this.simpleNamed(this.qname(k, m, doc), k)),
      ...r.kids.map((x) => this.simpleType(x, doc)),
    ];
    if (!members.length) throw schemaError('xs:union needs member types', line(k));
    return unionType(members, name);
  }

  private complexType(node: XNode, doc: Doc, key?: string, name?: string): ComplexType {
    const { a, kids } = this.read(node, name !== undefined ? 'name abstract mixed block final' : 'mixed', `simpleContent complexContent ${MODEL} ${ATTRS}`);
    const ct: ComplexType = {
      kind: 'complex',
      ...(name ? { name } : {}),
      abstract: bool(a.abstract),
      mixed: bool(a.mixed),
      block: this.blockOf(a.block, doc, node),
      base: this.anyType,
      method: 'restriction',
      own: { uses: [] },
      state: 0,
      attrs: new Map(),
      ...(line(node) ? { line: line(node) } : {}),
    };
    // (kept before its content is read: the content may use the type itself)
    if (key) this.types.set(key, ct);
    this.complexTypes.push(ct);
    let body = kids;
    const first = kids[0];
    if (first && (first.localName === 'simpleContent' || first.localName === 'complexContent')) {
      if (kids.length > 1) throw schemaError(`xs:${first.localName} is the only content of its xs:complexType`, line(node));
      const simple = first.localName === 'simpleContent';
      const c = this.read(first, simple ? '' : 'mixed', 'restriction extension');
      if (c.kids.length !== 1) throw schemaError(`xs:${first.localName} has one xs:restriction or xs:extension`, line(first));
      if (c.a.mixed !== undefined) ct.mixed = bool(c.a.mixed);
      const d = c.kids[0]!;
      ct.method = d.localName as ComplexType['method'];
      const r = this.read(d, 'base', simple ? (ct.method === 'restriction' ? `simpleType ${FACETS} ${ATTRS}` : ATTRS) : `${MODEL} ${ATTRS}`);
      if (r.a.base === undefined) throw schemaError(`xs:${d.localName} needs a base`, line(d));
      ct.base = this.typeNamed(this.qname(d, r.a.base, doc), d);
      if (simple) {
        const facetNames = FACETS.split(' ');
        const inner = r.kids.filter((x) => x.localName === 'simpleType');
        if (inner.length > 1) throw schemaError('one xs:simpleType at most inside xs:restriction', line(d));
        if (ct.method === 'restriction' && ct.base.kind === 'simple') throw schemaError('a simpleContent restriction has a complex type as its base (extend the simple type instead)', line(d));
        ct.simple = {
          ...(inner[0] ? { inner: this.simpleType(inner[0], doc) } : {}),
          facets: this.facets(
            r.kids.filter((x) => facetNames.includes(x.localName)),
            doc,
          ),
        };
        body = r.kids.filter((x) => ATTRS.split(' ').includes(x.localName));
      } else {
        if (ct.base.kind !== 'complex') throw schemaError('the base of xs:complexContent is a complex type (use xs:simpleContent to extend a simple type)', line(d));
        body = r.kids;
      }
    }
    const model = body.filter((x) => MODEL.split(' ').includes(x.localName));
    if (model.length > 1) throw schemaError('a complex type has one model group (wrap them in an xs:sequence)', line(node));
    if (model[0]) ct.ownParticle = this.particle(model[0], doc);
    ct.own = this.attrSet(
      body.filter((x) => !MODEL.split(' ').includes(x.localName)),
      doc,
    );
    return ct;
  }

  /* ---------------------------------------------------------------- particles */

  private occurs(a: Attrs, at: XNode, term: Particle['term']): Particle {
    const num = (v: string | undefined, what: string): number => {
      if (v === undefined) return 1;
      if (!/^\d+$/.test(v.trim())) throw schemaError(`${what}="${v}" is not a whole number`, line(at));
      return Number(v);
    };
    const min = num(a.minOccurs, 'minOccurs');
    const max = a.maxOccurs?.trim() === 'unbounded' ? Infinity : num(a.maxOccurs, 'maxOccurs');
    if (min > max) throw schemaError(`minOccurs (${min}) is more than maxOccurs (${max})`, line(at));
    return { id: this.nextId++, min, max, term };
  }

  private particle(node: XNode, doc: Doc): Particle {
    const local = node.localName;
    if (local === 'element') {
      if (attrsOf(node).some((x) => x.nodeName === 'ref')) {
        const { a } = this.read(node, 'ref minOccurs maxOccurs');
        const q = this.qname(node, a.ref!, doc);
        const d = this.globalElement(q.key);
        if (!d) throw schemaError(`the element ${q.local} (namespace ${q.ns || 'none'}) is not declared${this.withoutLocation.has(q.ns) ? ': its xs:import has no schemaLocation' : ''}`, line(node));
        return this.occurs(a, node, d);
      }
      const { decl, a } = this.elementDecl(node, doc, false);
      return this.occurs(a, node, decl);
    }
    if (local === 'any') {
      const { a } = this.read(node, 'namespace processContents minOccurs maxOccurs');
      return this.occurs(a, node, this.wildcard(a, doc, node));
    }
    if (local === 'group') {
      const { a } = this.read(node, 'ref minOccurs maxOccurs');
      if (a.ref === undefined) throw schemaError('xs:group here needs a ref', line(node));
      return this.occurs(a, node, this.group(this.qname(node, a.ref, doc), node));
    }
    return this.modelGroup(node, doc, { kind: local as Group['kind'], parts: [] });
  }

  /** An xs:sequence, xs:choice or xs:all: its parts are read into `term`. */
  private modelGroup(node: XNode, doc: Doc, term: Group): Particle {
    const local = node.localName;
    const { a, kids } = this.read(node, 'minOccurs maxOccurs', local === 'all' ? 'element' : 'element group choice sequence any');
    term.parts = kids.map((k) => this.particle(k, doc));
    const p = this.occurs(a, node, term);
    if (local === 'all') {
      if (p.max !== 1) throw schemaError('xs:all occurs once at most', line(node));
      if (term.parts.some((x) => x.max > 1)) throw schemaError('an element of xs:all occurs once at most', line(node));
    }
    return p;
  }

  private group(q: { local: string; key: string }, at: XNode): Group {
    if (this.openGroups.has(q.key)) throw schemaError(`the group ${q.local} contains itself`, line(at));
    const done = this.groups.get(q.key);
    if (done) return done;
    const r = this.raw.group.get(q.key);
    if (!r) throw schemaError(`the group ${q.local} is not defined`, line(at));
    const { kids } = this.read(r.node, 'name', 'all choice sequence');
    if (kids.length !== 1) throw schemaError(`the group ${q.local} has one xs:sequence, xs:choice or xs:all`, line(r.node));
    const model = kids[0]!;
    // (kept before its parts are read: an element inside may have a type that holds the group)
    const g: Group = { kind: model.localName as Group['kind'], parts: [] };
    this.groups.set(q.key, g);
    this.openGroups.add(q.key);
    try {
      const inner = this.modelGroup(model, r.doc, g);
      if (inner.min !== 1 || inner.max !== 1) throw schemaError(`minOccurs and maxOccurs go on the reference to the group ${q.local}, not inside its definition`, line(model));
    } finally {
      this.openGroups.delete(q.key);
    }
    return g;
  }

  private wildcard(a: Attrs, doc: Doc, at: XNode): Wildcard {
    const spec = (a.namespace ?? '##any').trim();
    const pc = a.processContents ?? 'strict';
    if (pc !== 'strict' && pc !== 'lax' && pc !== 'skip') throw schemaError(`processContents is strict, lax or skip, not "${pc}"`, line(at));
    let allow: Wildcard['allow'];
    if (spec === '##any') allow = () => true;
    else if (spec === '##other') allow = (ns) => ns !== '' && ns !== doc.tns;
    else {
      const set = new Set<string>();
      for (const t of spec.split(/\s+/).filter(Boolean)) {
        if (t === '##any' || t === '##other') throw schemaError(`namespace="${spec}": ${t} stands alone, not in a list`, line(at));
        set.add(t === '##targetNamespace' ? doc.tns : t === '##local' ? '' : t);
      }
      allow = (ns) => set.has(ns);
    }
    return { kind: 'any', allow, skip: pc === 'skip' };
  }

  /* ---------------------------------------------------------------- elements */

  private globalElement(key: string): ElementDecl | undefined {
    const done = this.elements.get(key);
    if (done) return done;
    const r = this.raw.element.get(key);
    return r ? this.elementDecl(r.node, r.doc, true).decl : undefined;
  }

  private elementDecl(node: XNode, doc: Doc, global: boolean): { decl: ElementDecl; a: Attrs } {
    const { a, kids } = this.read(
      node,
      global ? 'name type default fixed nillable abstract substitutionGroup block final' : 'name type default fixed nillable form block minOccurs maxOccurs',
      'complexType simpleType unique key keyref',
    );
    const name = this.nameOf(a, node);
    if (a.form !== undefined && a.form !== 'qualified' && a.form !== 'unqualified') throw schemaError(`form is qualified or unqualified, not "${a.form}"`, line(node));
    const ns = global || (a.form ? a.form === 'qualified' : doc.qualifiedElements) ? doc.tns : '';
    if (a.default !== undefined && a.fixed !== undefined) throw schemaError(`the element ${name} has both default and fixed`, line(node));
    const decl: ElementDecl = {
      kind: 'element',
      name,
      ns,
      key: `{${ns}}${name}`,
      nillable: bool(a.nillable),
      abstract: bool(a.abstract),
      block: this.blockOf(a.block, doc, node),
      ...(a.default !== undefined ? { default: a.default } : {}),
      ...(a.fixed !== undefined ? { fixed: a.fixed } : {}),
      valueNs: (p) => lookupNs(node, p),
      constraints: [],
      ...(line(node) ? { line: line(node) } : {}),
    };
    // (kept before its type is read: the type may hold a reference to the element)
    if (global) this.elements.set(decl.key, decl);
    this.allElements.push(decl);
    const inline = kids.filter((k) => k.localName === 'complexType' || k.localName === 'simpleType');
    if (inline.length > 1 || (inline.length && a.type !== undefined)) throw schemaError(`the element ${name} names its type or holds one, not both`, line(node));
    // (the type of an element is not the model of the group the element is in: a group it refers to may be that group)
    const open = this.openGroups;
    this.openGroups = new Set();
    try {
      if (a.type !== undefined) decl.type = this.typeNamed(this.qname(node, a.type, doc), node);
      else if (inline[0]) decl.type = inline[0].localName === 'complexType' ? this.complexType(inline[0], doc) : this.simpleType(inline[0], doc);
    } finally {
      this.openGroups = open;
    }
    if (a.substitutionGroup !== undefined) decl.headKey = this.qname(node, a.substitutionGroup, doc).key;
    else decl.type ??= this.anyType;
    const constraints = kids.filter((k) => k.localName !== 'complexType' && k.localName !== 'simpleType').map((k) => this.identity(k, doc));
    // (keys before the keyrefs that look into them)
    decl.constraints = [...constraints.filter((c) => c.kind !== 'keyref'), ...constraints.filter((c) => c.kind === 'keyref')];
    for (const c of decl.constraints)
      if (c.kind === 'keyref' && !decl.constraints.some((k) => k.kind !== 'keyref' && k.key === c.refer))
        throw schemaError(`the keyref ${c.name} refers to a key that is not declared on the same element (${name}): that is not supported`, c.line);
    return { decl, a };
  }

  private identity(node: XNode, doc: Doc): Identity {
    this.hasIdentity = true;
    const kind = node.localName as Identity['kind'];
    const { a, kids } = this.read(node, kind === 'keyref' ? 'name refer' : 'name', 'selector field');
    const name = this.nameOf(a, node);
    const selectors = kids.filter((k) => k.localName === 'selector');
    const fields = kids.filter((k) => k.localName === 'field');
    if (selectors.length !== 1 || !fields.length) throw schemaError(`xs:${kind} ${name} needs one xs:selector and at least one xs:field`, line(node));
    if (kind === 'keyref' && a.refer === undefined) throw schemaError(`xs:keyref ${name} needs refer`, line(node));
    const paths = (n: XNode, field: boolean): { paths: Path[]; text: string } => {
      const xpath = this.read(n, 'xpath').a.xpath;
      if (xpath === undefined) throw schemaError(`xs:${n.localName} needs an xpath`, line(n));
      const refuse = (): never => {
        throw schemaError(`the XPath "${xpath}" of xs:${n.localName} is not supported (child steps, .//, ${field ? '@attribute, ' : ''}* and | are)`, line(n));
      };
      return {
        text: xpath.trim(),
        paths: xpath.split('|').map((alt) => {
          let p = alt.trim();
          const deep = p.startsWith('.//');
          if (deep) p = p.slice(3);
          const steps: Step[] = [];
          for (const rawStep of p.split('/')) {
            let s = rawStep.trim();
            if (s === '.') continue;
            let attr = false;
            if (s.startsWith('child::')) s = s.slice(7);
            else if (s.startsWith('attribute::') || s.startsWith('@')) {
              attr = true;
              s = s.slice(s.startsWith('@') ? 1 : 11).trim();
            }
            const m = /^(?:([^:*@\s]+):)?([^:@\s]+)$/.exec(s);
            if (!m || (m[2] !== '*' && !isNCName(m[2]!)) || (m[1] && !isNCName(m[1])) || (attr && !field) || steps.some((x) => x.attr)) return refuse();
            let ns: string | null = m[2] === '*' ? null : '';
            if (m[1]) {
              const uri = lookupNs(n, m[1]);
              if (uri === undefined) throw schemaError(`the prefix ${m[1]} in the XPath "${xpath}" is not declared`, line(n));
              ns = uri;
            }
            steps.push({ attr, ns, local: m[2]! });
          }
          return { deep, steps };
        }),
      };
    };
    const fieldPaths = fields.map((f) => paths(f, true));
    return {
      kind,
      name,
      key: `{${doc.tns}}${name}`,
      selector: paths(selectors[0]!, false).paths,
      fields: fieldPaths.map((f) => f.paths),
      fieldTexts: fieldPaths.map((f) => f.text),
      ...(a.refer !== undefined ? { refer: this.qname(node, a.refer, doc).key } : {}),
      ...(line(node) ? { line: line(node) } : {}),
    };
  }

  /* ---------------------------------------------------------------- attributes */

  private attrSet(nodes: XNode[], doc: Doc): AttrSet {
    const set: AttrSet = { uses: [] };
    const wild = (w: Wildcard | undefined, at: XNode): void => {
      if (!w) return;
      if (set.any) throw schemaError('more than one xs:anyAttribute applies here (through attribute groups): that is not supported', line(at));
      set.any = w;
    };
    for (const n of nodes) {
      if (n.localName === 'attribute') set.uses.push(this.attrUse(n, doc));
      else if (n.localName === 'anyAttribute') wild(this.wildcard(this.read(n, 'namespace processContents').a, doc, n), n);
      else {
        const { a } = this.read(n, 'ref');
        if (a.ref === undefined) throw schemaError('xs:attributeGroup here needs a ref', line(n));
        const g = this.attrGroup(this.qname(n, a.ref, doc), n);
        set.uses.push(...g.uses);
        wild(g.any, n);
      }
    }
    const seen = new Set<string>();
    for (const u of set.uses) {
      if (seen.has(u.decl.key)) throw schemaError(`the attribute ${u.decl.name} is declared twice`, nodes[0] ? line(nodes[0]) : undefined);
      seen.add(u.decl.key);
    }
    return set;
  }

  private attrGroup(q: { local: string; key: string }, at: XNode): AttrSet {
    const done = this.attrGroups.get(q.key);
    if (done) return done;
    if (done === null) throw schemaError(`the attribute group ${q.local} contains itself`, line(at));
    const r = this.raw.attributeGroup.get(q.key);
    if (!r) throw schemaError(`the attribute group ${q.local} is not defined`, line(at));
    this.attrGroups.set(q.key, null);
    const set = this.attrSet(this.read(r.node, 'name', ATTRS).kids, r.doc);
    this.attrGroups.set(q.key, set);
    return set;
  }

  private globalAttr(key: string): AttrDecl | undefined {
    const done = this.attributes.get(key);
    if (done) return done;
    const r = this.raw.attribute.get(key);
    return r ? this.attrDecl(r.node, r.doc, true).decl : undefined;
  }

  private attrDecl(node: XNode, doc: Doc, global: boolean): { decl: AttrDecl; a: Attrs } {
    const { a, kids } = this.read(node, global ? 'name type default fixed' : 'name type use default fixed form', 'simpleType');
    const name = this.nameOf(a, node);
    if (name === 'xmlns') throw schemaError('an attribute cannot be named xmlns', line(node));
    if (a.form !== undefined && a.form !== 'qualified' && a.form !== 'unqualified') throw schemaError(`form is qualified or unqualified, not "${a.form}"`, line(node));
    if (kids.length > 1 || (kids.length && a.type !== undefined)) throw schemaError(`the attribute ${name} names its type or holds one, not both`, line(node));
    const ns = global || (a.form ? a.form === 'qualified' : doc.qualifiedAttrs) ? doc.tns : '';
    const type = a.type !== undefined ? this.simpleNamed(this.qname(node, a.type, doc), node) : kids[0] ? this.simpleType(kids[0], doc) : ANY_SIMPLE;
    const decl: AttrDecl = { name, key: `{${ns}}${name}`, type, ...(a.default !== undefined ? { default: a.default } : {}), ...(a.fixed !== undefined ? { fixed: a.fixed } : {}) };
    if (global) this.attributes.set(decl.key, decl);
    return { decl, a };
  }

  private attrUse(node: XNode, doc: Doc): AttrUse {
    let decl: AttrDecl;
    let a: Attrs;
    if (attrsOf(node).some((x) => x.nodeName === 'ref')) {
      a = this.read(node, 'ref use default fixed').a;
      const q = this.qname(node, a.ref!, doc);
      const d = this.globalAttr(q.key);
      if (!d) throw schemaError(`the attribute ${q.local} (namespace ${q.ns || 'none'}) is not declared`, line(node));
      decl = d;
    } else ({ decl, a } = this.attrDecl(node, doc, false));
    const use = a.use ?? 'optional';
    if (use !== 'optional' && use !== 'required' && use !== 'prohibited') throw schemaError(`use is optional, required or prohibited, not "${use}"`, line(node));
    if (a.default !== undefined && a.fixed !== undefined) throw schemaError(`the attribute ${decl.name} has both default and fixed`, line(node));
    const out: AttrUse = { decl, required: use === 'required', prohibited: use === 'prohibited' };
    const fixed = a.fixed ?? decl.fixed;
    const env: SimpleEnv = { ns: (p) => lookupNs(node, p) };
    for (const [what, v] of [
      ['fixed', fixed],
      ['default', a.default ?? decl.default],
    ] as const) {
      if (v === undefined) continue;
      const r = checkSimple(decl.type, v, env);
      if (r.error) throw schemaError(`the ${what} value of the attribute ${decl.name} is not valid: ${r.error}`, line(node));
      if (what === 'fixed') {
        out.fixed = v;
        out.fixedKey = r.key;
      }
    }
    return out;
  }

  /* ---------------------------------------------------------------- finishing */

  /** What a complex type has with what its base gives: attributes, content model, simple content. */
  private finishType(ct: ComplexType): void {
    if (ct.state === 2) return;
    if (ct.state === 1) throw schemaError(`the type ${ct.name ?? '(anonymous)'} is derived from itself`, ct.line);
    ct.state = 1;
    const base = ct.base;
    if (base.kind === 'complex') this.finishType(base);
    const extension = ct.method === 'extension';
    // attributes: the base's, then the type's own (a restriction may change or prohibit one)
    if (base.kind === 'complex' && base !== this.anyType) for (const [k, u] of base.attrs) ct.attrs.set(k, u);
    for (const u of ct.own.uses) {
      if (u.prohibited) ct.attrs.delete(u.decl.key);
      else if (extension && ct.attrs.has(u.decl.key)) throw schemaError(`the attribute ${u.decl.name} is already declared by the base of ${ct.name ?? 'the type'}`, ct.line);
      else ct.attrs.set(u.decl.key, u);
    }
    const inherited = base.kind === 'complex' && extension ? base.anyAttr : undefined;
    const own = ct.own.any;
    if (own && inherited) ct.anyAttr = { kind: 'any', allow: (ns) => own.allow(ns) || inherited.allow(ns), skip: own.skip };
    else if (own ?? inherited) ct.anyAttr = (own ?? inherited)!;
    if (ct.simple) {
      const baseSimple = base.kind === 'simple' ? base : base.simpleType;
      if (!baseSimple) throw schemaError(`the base of the simple content of ${ct.name ?? 'the type'} has no simple content`, ct.line);
      ct.simpleType = extension ? baseSimple : ct.simple.inner || ct.simple.facets.length ? restrictType(ct.simple.inner ?? baseSimple, ct.simple.facets) : baseSimple;
      ct.mixed = false;
    } else if (extension) {
      const b = base as ComplexType;
      if (b.simpleType) {
        // (an extension that adds only attributes to a type with simple content)
        if (ct.ownParticle) throw schemaError(`${ct.name ?? 'the type'} adds elements to a base with simple content`, ct.line);
        ct.simpleType = b.simpleType;
      } else {
        ct.particle = b.particle && ct.ownParticle ? { id: this.nextId++, min: 1, max: 1, term: { kind: 'sequence', parts: [b.particle, ct.ownParticle] } } : (ct.ownParticle ?? b.particle);
        ct.mixed = ct.mixed || b.mixed;
      }
    } else if (ct.ownParticle) ct.particle = ct.ownParticle;
    ct.state = 2;
  }

  /** Every definition is read (so everything unsupported is refused now, not when a document happens to reach it) and tied together. */
  finish(doc: Doc): CompiledXsd {
    for (const key of this.raw.type.keys()) this.typeByKey(key);
    for (const key of this.raw.element.keys()) this.globalElement(key);
    for (const key of this.raw.attribute.keys()) this.globalAttr(key);
    for (const [key, r] of this.raw.group) this.group({ local: key.slice(key.indexOf('}') + 1), key }, r.node);
    for (const [key, r] of this.raw.attributeGroup) this.attrGroup({ local: key.slice(key.indexOf('}') + 1), key }, r.node);
    for (const ct of this.complexTypes) this.finishType(ct);
    // substitution groups: the type of a member without one is its head's
    const globals = [...this.elements.values()];
    for (const d of globals) {
      if (!d.headKey) continue;
      d.head = this.globalElement(d.headKey);
      if (!d.head) throw schemaError(`the element ${d.name} is in the substitution group of an element that is not declared (${d.headKey})`, d.line);
    }
    const typeOf = (d: ElementDecl, seen: Set<ElementDecl>): Type => {
      if (d.type) return d.type;
      if (seen.has(d) || !d.head) throw schemaError(`the substitution group of ${d.name} leads back to itself`, d.line);
      seen.add(d);
      return (d.type = typeOf(d.head, seen));
    };
    for (const d of globals) typeOf(d, new Set());
    for (const m of globals) {
      const seen = new Set<ElementDecl>([m]);
      for (let h = m.head; h; h = h.head) {
        if (seen.has(h)) throw schemaError(`the substitution group of ${m.name} leads back to itself`, m.line);
        seen.add(h);
        const blocked = new Set([...h.block, ...(h.type!.kind === 'complex' ? h.type!.block : [])]);
        const problem = derivationProblem(m.type!, h.type!, blocked, this.anyType);
        if (problem?.startsWith('is not derived') && h === m.head) throw schemaError(`the element ${m.name} is in the substitution group of ${h.name}, but its type ${problem}`, m.line);
        if (problem || h.block.has('substitution')) continue;
        (h.subs ??= new Map()).set(m.key, m);
      }
    }
    // default and fixed values of elements are values of their types
    for (const d of this.allElements) {
      const v = d.fixed ?? d.default;
      if (v === undefined) continue;
      const what = d.fixed !== undefined ? 'fixed' : 'default';
      const t = d.type!;
      const st = t.kind === 'simple' ? t : t.simpleType;
      if (st) {
        const r = checkSimple(st, v, { ns: d.valueNs });
        if (r.error) throw schemaError(`the ${what} value of the element ${d.name} is not valid: ${r.error}`, d.line);
        if (d.fixed !== undefined) d.fixedKey = r.key;
      } else if (!(t as ComplexType).mixed) throw schemaError(`the element ${d.name} has a ${what} value, but its type holds elements, not text`, d.line);
    }
    // two elements of one name in one content model have one type (else which one a child is could not be told)
    for (const ct of this.complexTypes) {
      const byName = new Map<string, ElementDecl>();
      const walk = (p: Particle | undefined): void => {
        if (!p || p.term.kind === 'any') return;
        if (p.term.kind !== 'element') return p.term.parts.forEach(walk);
        const other = byName.get(p.term.key);
        if (other && other.type !== p.term.type)
          throw schemaError(`two elements named ${p.term.name} with different types in one content model${ct.name ? ` (${ct.name})` : ''}: that is not allowed`, p.term.line ?? ct.line);
        byName.set(p.term.key, p.term);
      };
      walk(ct.particle);
    }
    const model: Model = { elements: this.elements, types: this.types, attributes: this.attributes, anyType: this.anyType, hasIdentity: this.hasIdentity };
    return { targetNamespace: doc.tns, rootElements: [...this.elements.keys()], model };
  }
}

/**
 * A schema, read and checked. Throws a ValidationError (with the line) when the schema is not well-formed, is wrong, or uses
 * something this validator does not read; nothing is skipped silently.
 */
export function compileXsd(schemaText: string, opts: XsdCompileOptions = {}): CompiledXsd {
  const c = new Compiler(opts);
  return c.finish(c.load(schemaText, opts.location?.trim() ? opts.location.trim().replace(/\\/g, '/') : undefined));
}
