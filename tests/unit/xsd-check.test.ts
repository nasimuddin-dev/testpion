// The `xml-schema` check: an XML body against an XML Schema, inline or from a file of the workspace.
import { describe, expect, it } from 'vitest';
import { runChecks, type CheckContext } from '../../packages/core/src/index.js';
import { compileXsd, validateXml } from '../../packages/core/src/eval/xsd.js';

const XSD = (body: string): string => `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">${body}</xs:schema>`;
const ORDER = XSD(
  '<xs:element name="order"><xs:complexType><xs:sequence><xs:element name="id" type="xs:int"/><xs:element name="item" type="xs:string" maxOccurs="3"/></xs:sequence></xs:complexType></xs:element>',
);
const GOOD = '<order><id>7</id><item>bone</item></order>';
const BAD = '<order><id>seven</id><item>bone</item><extra/></order>';

const ctx = (text: string, over: Partial<CheckContext> = {}): CheckContext => ({ testType: 'http', status: 200, headers: [['content-type', 'application/xml']], body: text, text, latencyMs: 5, ...over });
async function one(cfg: Record<string, unknown>, c: CheckContext) {
  const [r] = await runChecks([cfg as never], c);
  return r!;
}

describe('the xml-schema check', () => {
  it('passes a document that matches and names the first problem of one that does not', async () => {
    const good = await one({ type: 'xml-schema', schema: ORDER }, ctx(GOOD));
    expect([good.passed, good.message]).toEqual([true, 'the XML matches the schema']);
    const bad = await one({ type: 'xml-schema', schema: ORDER }, ctx(BAD));
    expect(bad.passed).toBe(false);
    expect(bad.message).toMatch(/^2 problems against the schema: /);
    expect(bad.actual).toBe(2);
    expect((bad.details as { problems: unknown[] }).problems).toHaveLength(2);
  });

  it('stops at maxErrors and says there may be more', async () => {
    const bad = await one({ type: 'xml-schema', schema: ORDER, maxErrors: 1 }, ctx(BAD));
    expect(bad.message).toMatch(/^1 or more problem against the schema: /);
  });

  it('reads schemaFile, and the files it includes, through the workspace only', async () => {
    const files: Record<string, string> = {
      'schemas/order.xsd': XSD('<xs:include schemaLocation="types.xsd"/><xs:element name="order"><xs:complexType><xs:sequence><xs:element name="id" type="Id"/></xs:sequence></xs:complexType></xs:element>'),
      'schemas/types.xsd': XSD('<xs:simpleType name="Id"><xs:restriction base="xs:int"><xs:minInclusive value="1"/></xs:restriction></xs:simpleType>'),
    };
    const asked: string[] = [];
    const readFile = (p: string): string => {
      asked.push(p);
      if (!(p in files)) throw new Error(`no ${p}`);
      return files[p]!;
    };
    expect((await one({ type: 'xml-schema', schemaFile: 'schemas/order.xsd' }, ctx('<order><id>3</id></order>', { readFile }))).passed).toBe(true);
    expect(asked).toEqual(['schemas/order.xsd', 'schemas/types.xsd']);
    expect((await one({ type: 'xml-schema', schemaFile: 'schemas/order.xsd' }, ctx('<order><id>0</id></order>', { readFile }))).passed).toBe(false);

    const outside = await one({ type: 'xml-schema', schemaFile: 'schemas/order.xsd' }, ctx(GOOD));
    expect([outside.passed, outside.message]).toEqual([false, 'schemaFile can only be read inside a workspace; put the schema inline in "schema"']);
  });

  it('a file in another folder names its own includes from that folder', async () => {
    const files: Record<string, string> = {
      'schemas/order.xsd': XSD('<xs:include schemaLocation="common/types.xsd"/><xs:element name="order"><xs:complexType><xs:sequence><xs:element name="id" type="Id"/></xs:sequence></xs:complexType></xs:element>'),
      'schemas/common/types.xsd': XSD('<xs:include schemaLocation="base.xsd"/><xs:include schemaLocation="./base.xsd"/><xs:include schemaLocation="../shared.xsd"/><xs:simpleType name="Id"><xs:restriction base="Base"><xs:minInclusive value="1"/></xs:restriction></xs:simpleType>'),
      'schemas/common/base.xsd': XSD('<xs:simpleType name="Base"><xs:restriction base="xs:int"/></xs:simpleType>'),
      // (a file of the same name beside the first schema is another file: it is not the one meant)
      'schemas/base.xsd': XSD('<xs:simpleType name="Base"><xs:restriction base="xs:string"/></xs:simpleType>'),
      'schemas/shared.xsd': XSD('<xs:simpleType name="Shared"><xs:restriction base="xs:string"/></xs:simpleType>'),
    };
    const asked: string[] = [];
    const readFile = (p: string): string => {
      asked.push(p);
      if (!(p in files)) throw new Error(`no ${p}`);
      return files[p]!;
    };
    const r = await one({ type: 'xml-schema', schemaFile: 'schemas/order.xsd' }, ctx('<order><id>3</id></order>', { readFile }));
    expect([r.passed, r.message]).toEqual([true, 'the XML matches the schema']);
    expect(asked).toEqual(['schemas/order.xsd', 'schemas/common/types.xsd', 'schemas/common/base.xsd', 'schemas/shared.xsd']);
    expect((await one({ type: 'xml-schema', schemaFile: 'schemas/order.xsd' }, ctx('<order><id>x</id></order>', { readFile }))).passed).toBe(false);
  });

  it('schemas that import or include each other in a circle are each read once', async () => {
    const A = (body: string) => `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:a="urn:a" xmlns:b="urn:b" targetNamespace="urn:a" elementFormDefault="qualified">${body}</xs:schema>`;
    const B = (body: string) => `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:a="urn:a" xmlns:b="urn:b" targetNamespace="urn:b" elementFormDefault="qualified">${body}</xs:schema>`;
    const files: Record<string, string> = {
      'a.xsd': A('<xs:import namespace="urn:b" schemaLocation="sub/b.xsd"/><xs:include schemaLocation="a-more.xsd"/><xs:element name="order"><xs:complexType><xs:sequence><xs:element ref="b:line"/></xs:sequence></xs:complexType></xs:element><xs:simpleType name="Id"><xs:restriction base="xs:int"/></xs:simpleType>'),
      'a-more.xsd': A('<xs:include schemaLocation="a.xsd"/><xs:simpleType name="More"><xs:restriction base="xs:string"/></xs:simpleType>'),
      'sub/b.xsd': B('<xs:import namespace="urn:a" schemaLocation="../a.xsd"/><xs:element name="line" type="a:Id"/>'),
    };
    const asked: string[] = [];
    const readFile = (p: string): string => {
      asked.push(p);
      if (!(p in files)) throw new Error(`no ${p}`);
      return files[p]!;
    };
    const r = await one({ type: 'xml-schema', schemaFile: 'a.xsd' }, ctx('<order xmlns="urn:a"><line xmlns="urn:b">4</line></order>', { readFile }));
    expect([r.passed, r.message]).toEqual([true, 'the XML matches the schema']);
    // (once the first schema was read a second time, and its types were "defined twice")
    expect(asked).toEqual(['a.xsd', 'sub/b.xsd', 'a-more.xsd']);
  });

  it('fails with a reason, not an exception, for a missing or broken schema and a cut body', async () => {
    expect((await one({ type: 'xml-schema' }, ctx(GOOD))).message).toMatch(/needs schema: the XSD text, or schemaFile/);
    const broken = await one({ type: 'xml-schema', schema: '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="a" type="Nope"/></xs:schema>' }, ctx('<a/>'));
    expect(broken.passed).toBe(false);
    expect(broken.message).toMatch(/Nope/);
    const cut = await one({ type: 'xml-schema', schema: ORDER }, ctx(GOOD, { bodyTruncated: true, bodyBytes: 9000000 }));
    expect(cut.message).toMatch(/9000000 bytes\) is larger than the kept preview/);
  });
});

describe('content models', () => {
  it('a group may hold an element whose type holds the group; a group inside itself is still refused', () => {
    const tree = compileXsd(
      XSD(
        '<xs:group name="nodes"><xs:sequence><xs:element name="node" minOccurs="0" maxOccurs="unbounded"><xs:complexType><xs:group ref="nodes"/><xs:attribute name="n" type="xs:int"/></xs:complexType></xs:element></xs:sequence></xs:group>' +
          '<xs:element name="tree"><xs:complexType><xs:group ref="nodes"/></xs:complexType></xs:element>',
      ),
    );
    expect(validateXml('<tree><node n="1"><node n="2"><node n="3"/></node><node n="4"/></node></tree>', tree).valid).toBe(true);
    const bad = validateXml('<tree><node n="1"><node n="2"><leaf/></node></node></tree>', tree);
    expect(bad.errors.map((e) => e.path)).toEqual(['/tree/node/node/leaf']);
    // through a named type, reached from the group first
    const named = compileXsd(
      XSD(
        '<xs:element name="root" type="A"/><xs:complexType name="A"><xs:group ref="G"/></xs:complexType>' +
          '<xs:group name="G"><xs:sequence><xs:element name="x" type="B" minOccurs="0"/></xs:sequence></xs:group><xs:complexType name="B"><xs:group ref="G"/></xs:complexType>',
      ),
    );
    expect(validateXml('<root><x><x><x/></x></x></root>', named).valid).toBe(true);
    expect(validateXml('<root><x><y/></x></root>', named).valid).toBe(false);
    expect(() => compileXsd(XSD('<xs:group name="G"><xs:sequence><xs:choice><xs:group ref="G"/></xs:choice></xs:sequence></xs:group>'))).toThrow(/the group G contains itself/);
    expect(() => compileXsd(XSD('<xs:group name="G"><xs:sequence><xs:group ref="H"/></xs:sequence></xs:group><xs:group name="H"><xs:sequence><xs:group ref="G"/></xs:sequence></xs:group>'))).toThrow(/contains itself/);
  });

  it('a long list under a repeated sequence of a repeated element is checked, not given up on', () => {
    const s = compileXsd(XSD('<xs:element name="list"><xs:complexType><xs:sequence maxOccurs="unbounded"><xs:element name="item" type="xs:int" maxOccurs="unbounded"/></xs:sequence></xs:complexType></xs:element>'));
    const items = (n: number, last = '') => `<list>${'<item>1</item>'.repeat(n)}${last}</list>`;
    const started = Date.now();
    expect(validateXml(items(20_000), s)).toEqual({ valid: true, errors: [] });
    const bad = validateXml(items(20_000, '<other/>'), s);
    expect(bad.errors.map((e) => e.message)).toEqual(['<other> is not expected here: expected <item>']);
    expect(validateXml('<list/>', s).valid).toBe(false);
    // the numbers still count: at least two of a kind in a row, however many rounds make them up
    const pairs = compileXsd(XSD('<xs:element name="list"><xs:complexType><xs:choice minOccurs="0" maxOccurs="unbounded"><xs:element name="a" minOccurs="2" maxOccurs="unbounded"/><xs:element name="b"/></xs:choice></xs:complexType></xs:element>'));
    const of = (names: string) => `<list>${[...names].map((c) => `<${c}/>`).join('')}</list>`;
    for (const good of ['', 'aa', 'aaa', 'aaaaa', 'baab', 'aabaaab', 'bb']) expect([good, validateXml(of(good), pairs).valid]).toEqual([good, true]);
    for (const bad of ['a', 'ba', 'aab' + 'a', 'bab']) expect([bad, validateXml(of(bad), pairs).valid]).toEqual([bad, false]);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it('a key over very many children is read', () => {
    const s = compileXsd(
      XSD(
        '<xs:element name="list"><xs:complexType><xs:sequence><xs:element name="item" maxOccurs="unbounded"><xs:complexType><xs:attribute name="id" type="xs:int" use="required"/></xs:complexType></xs:element></xs:sequence></xs:complexType>' +
          '<xs:unique name="ids"><xs:selector xpath=".//item"/><xs:field xpath="@id"/></xs:unique></xs:element>',
      ),
    );
    let xml = '<list>';
    for (let i = 0; i < 150_000; i++) xml += `<item id="${i}"/>`;
    expect(validateXml(`${xml}</list>`, s).valid).toBe(true);
    expect(validateXml(`${xml}<item id="7"/></list>`, s).errors[0]!.message).toMatch(/used more than once \(unique 'ids'\)/);
  });
});
