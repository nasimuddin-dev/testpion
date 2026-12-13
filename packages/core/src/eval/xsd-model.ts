/** The parsed XML and the compiled schema that eval/xsd.ts (reading a schema) and eval/xsd-validate.ts (checking a document) share. */
import { nodeRequire } from '../util/lazy-require.js';
import { xmlProblem } from '../util/extractors.js';
import { ANY_SIMPLE, typeLabel, type RawFacet, type SimpleType } from './xsd-types.js';

export const XS = 'http://www.w3.org/2001/XMLSchema';
export const XSI = 'http://www.w3.org/2001/XMLSchema-instance';
export const XML_NS = 'http://www.w3.org/XML/1998/namespace';
/** Largest schema document read. */
export const MAX_SCHEMA_BYTES = 1024 * 1024;
/** Largest document validated. */
export const MAX_XML_BYTES = 8 * 1024 * 1024;
export const MAX_SCHEMA_DEPTH = 200;
export const MAX_SCHEMA_DOCUMENTS = 64;
export const MAX_XML_DEPTH = 500;
/** Steps the matcher may take for the children of one element, plus a few for each child. */
export const MAX_MATCH_STEPS = 2_000_000;

/* ------------------------------------------------------------------ the parsed XML */

// (the parser's own types pull in the browser's DOM library, which changes what fetch's types are everywhere: the parts used are named here)
export interface XNode {
  nodeType: number;
  nodeName: string;
  localName: string;
  namespaceURI?: string | null;
  data?: string;
  value?: string;
  firstChild?: XNode | null;
  nextSibling?: XNode | null;
  parentNode?: XNode | null;
  attributes?: { length: number; item(i: number): XNode | null };
  lineNumber?: number;
}
export interface XmlDomLib {
  DOMParser: new (o?: { locator?: object; errorHandler?: unknown }) => { parseFromString(text: string, type: string): { documentElement?: XNode | null } | undefined };
}
export let domMod: XmlDomLib | undefined;
export const xmldom = (): XmlDomLib => (domMod ??= (typeof require === 'function' ? require('@xmldom/xmldom') : nodeRequire('@xmldom/xmldom')) as XmlDomLib);

/** The root element of a text, or what the parser said against it. */
export function parseXml(text: string): { root?: XNode; problem?: string } {
  const problem = xmlProblem(text);
  if (problem) return { problem };
  if (/<!ENTITY/i.test(text)) return { problem: 'the document declares entities (<!ENTITY …>), which are not read' };
  const said: string[] = [];
  const note = (m: unknown): void => void said.push(String(m).replace(/^\[xmldom \w+\]\s*/, ''));
  let root: XNode | null | undefined;
  try {
    root = new (xmldom().DOMParser)({ locator: {}, errorHandler: { warning: () => undefined, error: note, fatalError: note } }).parseFromString(text, 'text/xml')?.documentElement;
  } catch (e) {
    said.push((e as Error).message);
  }
  if (said.length || !root) return { problem: `not well-formed XML: ${(said[0] ?? 'no root element').split('\n')[0]}` };
  // a prefix nobody declared: the parser keeps the name without a namespace, which would then match a name in no namespace
  for (let n: XNode | null | undefined = root; n;) {
    for (const x of [n, ...attrsOf(n)])
      if (x.nodeName.includes(':') && !x.namespaceURI)
        return { problem: `not well-formed XML: the prefix of ${x === n ? `<${x.nodeName}>` : `the attribute ${x.nodeName}`} is not declared (line ${n.lineNumber ?? '?'})` };
    let next: XNode | null | undefined = elementsOf(n)[0];
    for (let up: XNode | null | undefined = n; !next && up && up !== root; up = up.parentNode) {
      next = up.nextSibling;
      while (next && next.nodeType !== 1) next = next.nextSibling;
    }
    n = next;
  }
  return { root };
}

export const elementsOf = (el: XNode): XNode[] => {
  const out: XNode[] = [];
  for (let c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) out.push(c);
  return out;
};
export const textOf = (el: XNode): string => {
  let s = '';
  for (let c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 3 || c.nodeType === 4) s += c.data ?? '';
  return s;
};
export const isXmlns = (a: XNode): boolean => a.nodeName === 'xmlns' || a.nodeName.startsWith('xmlns:');
/** The attributes of an element, without its namespace declarations. */
export const attrsOf = (el: XNode): XNode[] => {
  const out: XNode[] = [];
  const list = el.attributes;
  for (let i = 0; list && i < list.length; i++) {
    const a = list.item(i);
    if (a && !isXmlns(a)) out.push(a);
  }
  return out;
};
export const attrNS = (el: XNode, ns: string, local: string): string | undefined => attrsOf(el).find((a) => (a.namespaceURI ?? '') === ns && a.localName === local)?.value;
/** The namespace a prefix stands for at an element ('' is the default namespace); undefined when there is none. */
export function lookupNs(el: XNode, prefix: string): string | undefined {
  if (prefix === 'xml') return XML_NS;
  const name = prefix ? `xmlns:${prefix}` : 'xmlns';
  for (let n: XNode | null | undefined = el; n && n.nodeType === 1; n = n.parentNode) {
    const list = n.attributes;
    for (let i = 0; list && i < list.length; i++) {
      const a = list.item(i);
      if (a && a.nodeName === name) return a.value || undefined;
    }
  }
  return undefined;
}
export const keyOf = (n: XNode): string => `{${n.namespaceURI ?? ''}}${n.localName}`;
export const NOT_SPACE = /[^ \t\n\r]/;

/* ------------------------------------------------------------------ the compiled schema */

export interface Wildcard {
  kind: 'any';
  allow(ns: string): boolean;
  /** processContents="skip": what matches is not looked at. */
  skip: boolean;
}
export interface Group {
  kind: 'sequence' | 'choice' | 'all';
  parts: Particle[];
}
export interface Particle {
  id: number;
  min: number;
  max: number;
  term: ElementDecl | Wildcard | Group;
}
export interface Step {
  attr: boolean;
  /** null: any namespace. */
  ns: string | null;
  local: string;
}
export interface Path {
  deep: boolean;
  steps: Step[];
}
export interface Identity {
  kind: 'unique' | 'key' | 'keyref';
  name: string;
  key: string;
  selector: Path[];
  fields: Path[][];
  fieldTexts: string[];
  refer?: string;
  line?: number;
}
export interface ElementDecl {
  kind: 'element';
  name: string;
  ns: string;
  key: string;
  /** Set when the element is read, or from the head of its substitution group when the schema is finished. */
  type?: Type;
  nillable: boolean;
  abstract: boolean;
  block: Set<string>;
  default?: string;
  fixed?: string;
  fixedKey?: string;
  /** The namespaces in scope where the default or fixed value is written. */
  valueNs: (prefix: string) => string | undefined;
  headKey?: string;
  head?: ElementDecl;
  /** The elements that may stand in for this one, by name. */
  subs?: Map<string, ElementDecl>;
  constraints: Identity[];
  line?: number;
}
export interface AttrDecl {
  name: string;
  key: string;
  type: SimpleType;
  default?: string;
  fixed?: string;
}
export interface AttrUse {
  decl: AttrDecl;
  required: boolean;
  prohibited: boolean;
  fixed?: string;
  fixedKey?: string;
}
export interface AttrSet {
  uses: AttrUse[];
  any?: Wildcard;
}
export interface ComplexType {
  kind: 'complex';
  name?: string;
  abstract: boolean;
  mixed: boolean;
  block: Set<string>;
  base: Type;
  method: 'extension' | 'restriction';
  // as written
  ownParticle?: Particle;
  own: AttrSet;
  simple?: { inner?: SimpleType; facets: RawFacet[] };
  // with what the base gives (made when the schema is finished)
  state: 0 | 1 | 2;
  attrs: Map<string, AttrUse>;
  anyAttr?: Wildcard;
  particle?: Particle;
  simpleType?: SimpleType;
  line?: number;
}
export type Type = ComplexType | SimpleType;

export interface Model {
  elements: Map<string, ElementDecl>;
  types: Map<string, Type>;
  attributes: Map<string, AttrDecl>;
  anyType: ComplexType;
  hasIdentity: boolean;
}

/** A schema ready to validate documents with. */
export interface CompiledXsd {
  /** The target namespace of the schema document given ('' for none). */
  targetNamespace: string;
  /** The elements a document may have as its root, as `{namespace}name`. */
  rootElements: string[];
  /** @internal */
  model: unknown;
}

export interface XsdCompileOptions {
  /**
   * Gives the text of a schema named by xs:include or xs:import; undefined when there is none. It gets the schemaLocation as
   * a path from the folder of the schema given (a document in `common/` that names `base.xsd` asks for `common/base.xsd`);
   * a URL comes as it is written.
   */
  resolve?: (schemaLocation: string) => string | undefined;
  /** The name of the schema given, in its folder (`order.xsd`): a document that includes or imports it back then finds it read. */
  location?: string;
}

export interface XsdError {
  /** Where: `/order/items/item[2]/qty`, `/order/@id` for an attribute. */
  path: string;
  message: string;
  line?: number;
}
export interface XsdResult {
  valid: boolean;
  errors: XsdError[];
}

export const typeName = (t: Type): string => (t.kind === 'simple' ? typeLabel(t) : (t.name ?? 'an anonymous type'));

/** Why `t` may not be used where `base` is declared (undefined when it may): it is not derived from it, or by a way that is blocked. */
export function derivationProblem(t: Type, base: Type, blocked: Set<string>, anyType: ComplexType): string | undefined {
  const used = new Set<string>();
  let cur: Type = t;
  while (cur !== base) {
    if (cur.kind === 'simple') {
      if (base.kind === 'simple' && base.variety === 'union' && base.members!.includes(cur)) break;
      used.add('restriction');
      if (!cur.base) {
        if (base === ANY_SIMPLE || base === anyType) break;
        return `is not derived from ${typeName(base)}`;
      }
      cur = cur.base;
    } else {
      if (cur === anyType) return `is not derived from ${typeName(base)}`;
      used.add(cur.method);
      cur = cur.base;
    }
  }
  for (const m of used) if (blocked.has(m)) return `is derived by ${m}, which the schema blocks here`;
  return undefined;
}
