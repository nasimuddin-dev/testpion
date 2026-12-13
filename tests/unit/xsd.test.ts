import { describe, expect, it } from 'vitest';
import { compileXsd, validateXml, type XsdResult } from '../../packages/core/src/eval/xsd.js';
import { builtinType, checkSimple, patternSource } from '../../packages/core/src/eval/xsd-types.js';
import { ApsError } from '../../packages/core/src/errors.js';

const XS = 'http://www.w3.org/2001/XMLSchema';
const XSI = 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
/** A schema document around some definitions. */
const xsd = (body: string, attrs = ''): string => `<xs:schema xmlns:xs="${XS}" ${attrs}>\n${body}\n</xs:schema>`;
const check = (schema: string, xml: string, opts?: { maxErrors?: number }): XsdResult => validateXml(xml, compileXsd(schema), opts);
const messages = (r: XsdResult): string => r.errors.map((e) => `${e.path}: ${e.message}`).join('\n');
const ok = (schema: string, xml: string): void => expect(messages(check(schema, xml))).toBe('');
/** The schema is refused, with a message that matches. */
const refused = (schema: string, pattern: RegExp, opts?: Parameters<typeof compileXsd>[1]): ApsError => {
  let thrown: unknown;
  try {
    compileXsd(schema, opts);
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeInstanceOf(ApsError);
  expect((thrown as ApsError).kind).toBe('ValidationError');
  expect((thrown as ApsError).message).toMatch(pattern);
  return thrown as ApsError;
};
/** An element `v` of a simple type written inline. */
const valueSchema = (type: string): string => xsd(`<xs:element name="v">${type}</xs:element>`);
const typed = (type: string): string => xsd(`<xs:element name="v" type="${type}"/>`);

describe('elements and content models', () => {
  const order = xsd(`
    <xs:element name="order">
      <xs:complexType>
        <xs:sequence>
          <xs:element name="id" type="xs:int"/>
          <xs:element name="note" type="xs:string" minOccurs="0"/>
          <xs:element name="item" type="xs:string" maxOccurs="3"/>
        </xs:sequence>
      </xs:complexType>
    </xs:element>`);

  it('accepts a document that follows a sequence', () => {
    ok(order, '<order><id>7</id><note>n</note><item>a</item><item>b</item></order>');
    ok(order, '<order><id>7</id><item>a</item></order>');
  });

  it('says which element is missing, with what was expected', () => {
    const r = check(order, '<order><id>7</id></order>');
    expect(r.valid).toBe(false);
    expect(r.errors[0]).toMatchObject({ path: '/order', message: 'the content of <order> is incomplete: expected <note> or <item>' });
  });

  it('says which element is out of place, with its path and line', () => {
    const r = check(order, '<order>\n<item>a</item>\n<id>7</id>\n</order>');
    expect(r.errors[0]).toMatchObject({ path: '/order/item', message: '<item> is not expected here: expected <id>', line: 2 });
  });

  it('counts occurrences and numbers the path of a repeated element', () => {
    const r = check(order, '<order><id>7</id><item>a</item><item>b</item><item>c</item><item>d</item></order>');
    expect(messages(r)).toBe('/order/item[4]: <item> is not expected here: no more elements are allowed in <order>');
  });

  it('checks the value of a child and names it', () => {
    expect(messages(check(order, '<order><id>seven</id><item>a</item></order>'))).toBe("/order/id: 'seven' is not a valid int");
  });

  it('refuses a root element the schema does not declare', () => {
    expect(messages(check(order, '<invoice/>'))).toBe('/invoice: the root element <invoice> is not declared in the schema (declared: <order>)');
  });

  it('follows element references and named types', () => {
    const s = xsd(`
      <xs:element name="list" type="List"/>
      <xs:element name="entry" type="xs:token"/>
      <xs:complexType name="List"><xs:sequence><xs:element ref="entry" maxOccurs="unbounded"/></xs:sequence></xs:complexType>`);
    ok(s, '<list><entry>a</entry><entry>b</entry></list>');
    expect(messages(check(s, '<list><other/></list>'))).toBe('/list/other: <other> is not expected here: expected <entry>');
  });

  it('matches a choice', () => {
    const s = xsd(`<xs:element name="pay"><xs:complexType><xs:choice><xs:element name="card" type="xs:string"/><xs:element name="cash" type="xs:decimal"/></xs:choice></xs:complexType></xs:element>`);
    ok(s, '<pay><cash>12.50</cash></pay>');
    expect(messages(check(s, '<pay><card>x</card><cash>1</cash></pay>'))).toBe('/pay/cash: <cash> is not expected here: no more elements are allowed in <pay>');
    expect(messages(check(s, '<pay/>'))).toBe('/pay: the content of <pay> is incomplete: expected <card> or <cash>');
  });

  it('matches (a, b?), b where a greedy matcher fails', () => {
    const s = xsd(`<xs:element name="r"><xs:complexType><xs:sequence>
        <xs:sequence><xs:element name="a" type="xs:string"/><xs:element name="b" type="xs:string" minOccurs="0"/></xs:sequence>
        <xs:element name="b" type="xs:string"/>
      </xs:sequence></xs:complexType></xs:element>`);
    ok(s, '<r><a/><b/></r>');
    ok(s, '<r><a/><b/><b/></r>');
    expect(check(s, '<r><a/></r>').errors[0]!.message).toBe('the content of <r> is incomplete: expected <b>');
    expect(check(s, '<r><a/><b/><b/><b/></r>').errors[0]!.path).toBe('/r/b[3]');
  });

  it('matches a repeated choice of sequences', () => {
    const s = xsd(`<xs:element name="r"><xs:complexType><xs:choice minOccurs="2" maxOccurs="unbounded">
        <xs:sequence><xs:element name="k" type="xs:string"/><xs:element name="v" type="xs:string"/></xs:sequence>
        <xs:element name="sep"><xs:complexType/></xs:element>
      </xs:choice></xs:complexType></xs:element>`);
    ok(s, '<r><k/><v/><sep/><k/><v/></r>');
    expect(check(s, '<r><k/><v/></r>').valid).toBe(false);
    expect(messages(check(s, '<r><sep/><k/><sep/></r>'))).toBe('/r/sep[2]: <sep> is not expected here: expected <v>');
  });

  it('counts the rounds of a group with minOccurs and maxOccurs', () => {
    const s = xsd(
      `<xs:element name="r"><xs:complexType><xs:sequence minOccurs="2" maxOccurs="3"><xs:element name="a" type="xs:string"/><xs:element name="b" type="xs:string" minOccurs="0"/></xs:sequence></xs:complexType></xs:element>`,
    );
    ok(s, '<r><a/><a/></r>');
    ok(s, '<r><a/><b/><a/><b/><a/></r>');
    expect(check(s, '<r><a/><b/></r>').valid).toBe(false);
    expect(check(s, '<r><a/><a/><a/><a/></r>').valid).toBe(false);
  });

  it('matches xs:all in any order, each element once', () => {
    const s = xsd(
      `<xs:element name="p"><xs:complexType><xs:all><xs:element name="x" type="xs:int"/><xs:element name="y" type="xs:int"/><xs:element name="label" type="xs:string" minOccurs="0"/></xs:all></xs:complexType></xs:element>`,
    );
    ok(s, '<p><y>2</y><x>1</x></p>');
    ok(s, '<p><label>l</label><x>1</x><y>2</y></p>');
    expect(messages(check(s, '<p><x>1</x></p>'))).toBe('/p: the content of <p> is incomplete: expected <y> or <label>');
    expect(check(s, '<p><x>1</x><y>2</y><x>3</x></p>').errors[0]!.path).toBe('/p/x[2]');
  });

  it('expands a named group, with the occurrences of the reference', () => {
    const s = xsd(`
      <xs:group name="pair"><xs:sequence><xs:element name="k" type="xs:string"/><xs:element name="v" type="xs:string"/></xs:sequence></xs:group>
      <xs:element name="map"><xs:complexType><xs:group ref="pair" minOccurs="0" maxOccurs="2"/></xs:complexType></xs:element>`);
    ok(s, '<map/>');
    ok(s, '<map><k/><v/><k/><v/></map>');
    expect(check(s, '<map><k/><v/><k/><v/><k/><v/></map>').valid).toBe(false);
    expect(check(s, '<map><k/></map>').errors[0]!.message).toBe('the content of <map> is incomplete: expected <v>');
  });

  it('allows text between elements only in mixed content', () => {
    const mixed = xsd(
      `<xs:element name="p"><xs:complexType mixed="true"><xs:sequence><xs:element name="b" type="xs:string" minOccurs="0" maxOccurs="unbounded"/></xs:sequence></xs:complexType></xs:element>`,
    );
    ok(mixed, '<p>some <b>bold</b> text</p>');
    const plain = mixed.replace(' mixed="true"', '');
    ok(plain, '<p>\n  <b>bold</b>\n</p>');
    expect(messages(check(plain, '<p>some <b>bold</b></p>'))).toBe('/p: text is not allowed in <p>: it holds elements only');
  });

  it('allows nothing inside an element of an empty type', () => {
    const s = xsd(`<xs:element name="br"><xs:complexType><xs:attribute name="n" type="xs:int"/></xs:complexType></xs:element>`);
    ok(s, '<br n="1"/>');
    expect(messages(check(s, '<br><x/></br>'))).toBe('/br/x: <x> is not expected: <br> holds no elements');
    expect(messages(check(s, '<br>text</br>'))).toBe('/br: text is not allowed in <br>: it holds nothing');
  });

  it('reads an element without a type as anything', () => {
    const s = xsd(`<xs:element name="blob"/>`);
    ok(s, '<blob a="1">text<x><y/></x></blob>');
  });

  it('validates a recursive type', () => {
    const s = xsd(
      `<xs:element name="node" type="Node"/><xs:complexType name="Node"><xs:sequence><xs:element name="node" type="Node" minOccurs="0" maxOccurs="unbounded"/></xs:sequence><xs:attribute name="n" type="xs:int" use="required"/></xs:complexType>`,
    );
    ok(s, '<node n="1"><node n="2"><node n="3"/></node><node n="4"/></node>');
    expect(messages(check(s, '<node n="1"><node n="2"><node n="x"/></node></node>'))).toBe("/node/node/node/@n: 'x' is not a valid int");
  });
});

describe('attributes', () => {
  const s = xsd(`
    <xs:attributeGroup name="audit"><xs:attribute name="by" type="xs:NCName"/><xs:attribute name="at" type="xs:dateTime"/></xs:attributeGroup>
    <xs:element name="e"><xs:complexType>
      <xs:attribute name="id" type="xs:positiveInteger" use="required"/>
      <xs:attribute name="unit" type="xs:string" fixed="kg"/>
      <xs:attribute name="scale" type="xs:decimal" fixed="1.0"/>
      <xs:attribute name="lang" type="xs:language" default="en"/>
      <xs:attributeGroup ref="audit"/>
    </xs:complexType></xs:element>`);

  it('accepts declared attributes, also from an attribute group', () => {
    ok(s, '<e id="3" unit="kg" lang="en-GB" by="ann" at="2026-01-02T03:04:05Z"/>');
  });

  it('wants a required attribute', () => {
    expect(messages(check(s, '<e/>'))).toBe("/e: the attribute 'id' is required on <e>");
  });

  it('refuses an attribute that is not declared', () => {
    expect(messages(check(s, '<e id="1" colour="red"/>'))).toBe("/e/@colour: the attribute 'colour' is not allowed on <e>");
  });

  it('checks the type of an attribute, also one of a group', () => {
    expect(messages(check(s, '<e id="0" by="a b"/>'))).toBe("/e/@id: '0' is out of range for positiveInteger (1 or more)\n/e/@by: 'a b' is not a valid NCName");
  });

  it('compares a fixed value as a value of its type', () => {
    ok(s, '<e id="1" scale="1.00"/>');
    expect(messages(check(s, '<e id="1" unit="lb" scale="2"/>'))).toBe("/e/@unit: the attribute 'unit' is fixed: 'kg', not 'lb'\n/e/@scale: the attribute 'scale' is fixed: '1.0', not '2'");
  });

  it('drops an attribute a restriction prohibits', () => {
    const r = xsd(`
      <xs:complexType name="Base"><xs:attribute name="a" type="xs:string"/><xs:attribute name="b" type="xs:string"/></xs:complexType>
      <xs:complexType name="Less"><xs:complexContent><xs:restriction base="Base"><xs:attribute name="b" use="prohibited"/></xs:restriction></xs:complexContent></xs:complexType>
      <xs:element name="e" type="Less"/>`);
    ok(r, '<e a="1"/>');
    expect(messages(check(r, '<e b="1"/>'))).toBe("/e/@b: the attribute 'b' is not allowed on <e>");
  });

  it('lets xs:anyAttribute through by namespace', () => {
    const w = xsd(
      `<xs:attribute name="rank" type="xs:int"/>
       <xs:element name="e"><xs:complexType><xs:anyAttribute namespace="##other" processContents="lax"/></xs:complexType></xs:element>
       <xs:element name="f"><xs:complexType><xs:anyAttribute namespace="##targetNamespace" processContents="lax"/></xs:complexType></xs:element>
       <xs:element name="g"><xs:complexType><xs:anyAttribute namespace="##targetNamespace" processContents="skip"/></xs:complexType></xs:element>`,
      'targetNamespace="urn:t" xmlns:t="urn:t"',
    );
    ok(w, '<e xmlns="urn:t" xmlns:o="urn:other" o:x="1"/>');
    expect(messages(check(w, '<e xmlns="urn:t" plain="1"/>'))).toBe("/e/@plain: the attribute 'plain' is not allowed on <e>");
    // lax: a global attribute the schema knows is checked; skip: it is not
    expect(messages(check(w, '<t:f xmlns:t="urn:t" t:rank="high"/>'))).toBe("/t:f/@t:rank: 'high' is not a valid int");
    ok(w, '<t:g xmlns:t="urn:t" t:rank="high"/>');
  });

  it('refuses attributes on an element of a simple type', () => {
    expect(messages(check(typed('xs:int'), '<v unit="m">3</v>'))).toBe("/v/@unit: the attribute 'unit' is not allowed: <v> has a simple type");
  });
});

describe('derived complex types', () => {
  it('extends a simple type with attributes (simpleContent)', () => {
    const s = xsd(
      `<xs:element name="price"><xs:complexType><xs:simpleContent><xs:extension base="xs:decimal"><xs:attribute name="currency" type="xs:string" use="required"/></xs:extension></xs:simpleContent></xs:complexType></xs:element>`,
    );
    ok(s, '<price currency="EUR">9.99</price>');
    expect(messages(check(s, '<price currency="EUR">cheap</price>'))).toBe("/price: 'cheap' is not a valid decimal");
    expect(messages(check(s, '<price currency="EUR"><x/></price>'))).toBe('/price/x: <price> holds a value (decimal), not elements: <x> is not allowed');
  });

  it('restricts simple content with facets', () => {
    const s = xsd(`
      <xs:complexType name="Price"><xs:simpleContent><xs:extension base="xs:decimal"><xs:attribute name="currency" type="xs:string"/></xs:extension></xs:simpleContent></xs:complexType>
      <xs:complexType name="Small"><xs:simpleContent><xs:restriction base="Price"><xs:maxInclusive value="10"/></xs:restriction></xs:simpleContent></xs:complexType>
      <xs:element name="p" type="Small"/>`);
    ok(s, '<p currency="EUR">10.0</p>');
    expect(messages(check(s, '<p>10.01</p>'))).toBe("/p: '10.01' is more than 10");
  });

  it('extends a content model: the base first, then the addition', () => {
    const s = xsd(`
      <xs:complexType name="Person"><xs:sequence><xs:element name="name" type="xs:string"/></xs:sequence><xs:attribute name="id" type="xs:int"/></xs:complexType>
      <xs:complexType name="Employee"><xs:complexContent><xs:extension base="Person"><xs:sequence><xs:element name="role" type="xs:string"/></xs:sequence><xs:attribute name="dept" type="xs:string"/></xs:extension></xs:complexContent></xs:complexType>
      <xs:element name="employee" type="Employee"/>`);
    ok(s, '<employee id="1" dept="x"><name>n</name><role>r</role></employee>');
    expect(messages(check(s, '<employee><name>n</name></employee>'))).toBe('/employee: the content of <employee> is incomplete: expected <role>');
    expect(messages(check(s, '<employee><role>r</role><name>n</name></employee>'))).toBe('/employee/role: <role> is not expected here: expected <name>');
  });

  it('checks a restriction as its own content model', () => {
    const s = xsd(`
      <xs:complexType name="Base"><xs:sequence><xs:element name="a" type="xs:string"/><xs:element name="b" type="xs:string" minOccurs="0"/></xs:sequence></xs:complexType>
      <xs:complexType name="OnlyA"><xs:complexContent><xs:restriction base="Base"><xs:sequence><xs:element name="a" type="xs:string"/></xs:sequence></xs:restriction></xs:complexContent></xs:complexType>
      <xs:element name="e" type="OnlyA"/>`);
    ok(s, '<e><a/></e>');
    expect(check(s, '<e><a/><b/></e>').errors[0]!.path).toBe('/e/b');
  });

  it('accepts xsi:type that names a derived type, and refuses another', () => {
    const s = xsd(`
      <xs:complexType name="Shape"><xs:sequence><xs:element name="name" type="xs:string"/></xs:sequence></xs:complexType>
      <xs:complexType name="Circle"><xs:complexContent><xs:extension base="Shape"><xs:sequence><xs:element name="r" type="xs:double"/></xs:sequence></xs:extension></xs:complexContent></xs:complexType>
      <xs:complexType name="Other"><xs:sequence><xs:element name="name" type="xs:string"/></xs:sequence></xs:complexType>
      <xs:element name="shape" type="Shape"/>
      <xs:element name="n" type="xs:decimal"/>`);
    ok(s, `<shape ${XSI} xsi:type="Circle"><name>c</name><r>1.5</r></shape>`);
    expect(messages(check(s, `<shape ${XSI} xsi:type="Circle"><name>c</name></shape>`))).toBe('/shape: the content of <shape> is incomplete: expected <r>');
    expect(messages(check(s, `<shape ${XSI} xsi:type="Other"><name>c</name></shape>`))).toBe('/shape: xsi:type="Other" cannot be used here: the type is not derived from Shape');
    expect(messages(check(s, `<shape ${XSI} xsi:type="Nope"><name>c</name></shape>`))).toBe('/shape: xsi:type="Nope" does not name a type of the schema');
    // a built-in type derived from the declared one
    ok(s, `<n ${XSI} xmlns:xs="${XS}" xsi:type="xs:int">4</n>`);
    expect(messages(check(s, `<n ${XSI} xmlns:xs="${XS}" xsi:type="xs:int">4.5</n>`))).toBe("/n: '4.5' is not a valid integer");
    expect(check(s, `<n ${XSI} xmlns:xs="${XS}" xsi:type="xs:string">4</n>`).valid).toBe(false);
  });

  it('honours block on a type', () => {
    const s = xsd(`
      <xs:complexType name="Shape" block="extension"><xs:sequence><xs:element name="name" type="xs:string"/></xs:sequence></xs:complexType>
      <xs:complexType name="Circle"><xs:complexContent><xs:extension base="Shape"><xs:sequence><xs:element name="r" type="xs:double"/></xs:sequence></xs:extension></xs:complexContent></xs:complexType>
      <xs:element name="shape" type="Shape"/>`);
    expect(messages(check(s, `<shape ${XSI} xsi:type="Circle"><name>c</name><r>1</r></shape>`))).toBe(
      '/shape: xsi:type="Circle" cannot be used here: the type is derived by extension, which the schema blocks here',
    );
  });

  it('reads a type whose content uses a type derived from it', () => {
    const s = xsd(`
      <xs:element name="b" type="B"/>
      <xs:complexType name="B"><xs:sequence><xs:element name="kid" type="D" minOccurs="0"/></xs:sequence></xs:complexType>
      <xs:complexType name="D"><xs:complexContent><xs:extension base="B"><xs:attribute name="x" use="required"/></xs:extension></xs:complexContent></xs:complexType>`);
    ok(s, '<b><kid x="1"><kid x="2"/></kid></b>');
    expect(messages(check(s, '<b><kid x="1"><kid/></kid></b>'))).toBe("/b/kid/kid: the attribute 'x' is required on <kid>");
  });

  it('extends a type with xs:all, a mixed type, and a type with simple content', () => {
    const s = xsd(`
      <xs:complexType name="Point"><xs:all><xs:element name="x" type="xs:int"/><xs:element name="y" type="xs:int"/></xs:all></xs:complexType>
      <xs:complexType name="Point3"><xs:complexContent><xs:extension base="Point"><xs:sequence><xs:element name="z" type="xs:int"/></xs:sequence></xs:extension></xs:complexContent></xs:complexType>
      <xs:complexType name="Text" mixed="true"><xs:sequence><xs:element name="b" type="xs:string" minOccurs="0" maxOccurs="unbounded"/></xs:sequence></xs:complexType>
      <xs:complexType name="Para"><xs:complexContent mixed="true"><xs:extension base="Text"><xs:attribute name="n" type="xs:int"/></xs:extension></xs:complexContent></xs:complexType>
      <xs:complexType name="Money"><xs:simpleContent><xs:extension base="xs:decimal"><xs:attribute name="cur" type="xs:string" use="required"/></xs:extension></xs:simpleContent></xs:complexType>
      <xs:complexType name="Dated"><xs:simpleContent><xs:extension base="Money"><xs:attribute name="on" type="xs:date"/></xs:extension></xs:simpleContent></xs:complexType>
      <xs:element name="r"><xs:complexType><xs:sequence><xs:element name="p" type="Point3"/><xs:element name="t" type="Para"/><xs:element name="m" type="Dated"/></xs:sequence></xs:complexType></xs:element>`);
    ok(s, '<r><p><y>2</y><x>1</x><z>3</z></p><t n="1">some <b>bold</b> text</t><m cur="EUR" on="2026-01-01">1.5</m></r>');
    expect(messages(check(s, '<r><p><y>2</y><z>3</z><x>1</x></p><t>x</t><m on="soon">one</m></r>'))).toBe(
      ['/r/p/z: <z> is not expected here: expected <x>', "/r/m/@on: 'soon' is not a valid date", "/r/m: the attribute 'cur' is required on <m>", "/r/m: 'one' is not a valid decimal"].join('\n'),
    );
  });

  it('wants xsi:type for an abstract type', () => {
    const s = xsd(`
      <xs:complexType name="Animal" abstract="true"><xs:sequence><xs:element name="name" type="xs:string"/></xs:sequence></xs:complexType>
      <xs:complexType name="Dog"><xs:complexContent><xs:extension base="Animal"/></xs:complexContent></xs:complexType>
      <xs:element name="pet" type="Animal"/>`);
    ok(s, `<pet ${XSI} xsi:type="Dog"><name>Rex</name></pet>`);
    expect(messages(check(s, '<pet><name>Rex</name></pet>'))).toBe('/pet: the type Animal of <pet> is abstract: say which type it is with xsi:type');
  });
});

describe('nil, substitution, wildcards', () => {
  it('accepts xsi:nil on a nillable element only, and only when it is empty', () => {
    const s = xsd(
      `<xs:element name="r"><xs:complexType><xs:sequence><xs:element name="when" type="xs:date" nillable="true"/><xs:element name="who" type="xs:string"/></xs:sequence></xs:complexType></xs:element>`,
    );
    ok(s, `<r ${XSI}><when xsi:nil="true"/><who>me</who></r>`);
    ok(s, `<r ${XSI}><when xsi:nil="false">2026-01-01</when><who>me</who></r>`);
    expect(messages(check(s, `<r ${XSI}><when xsi:nil="true">2026-01-01</when><who>me</who></r>`))).toBe('/r/when: <when> says xsi:nil="true", so it must be empty');
    expect(messages(check(s, `<r ${XSI}><when>2026-01-01</when><who xsi:nil="true"/></r>`))).toBe('/r/who: xsi:nil is not allowed on <who>: the schema does not say nillable="true"');
    expect(messages(check(s, `<r ${XSI}><when/><who>me</who></r>`))).toBe("/r/when: '' is not a valid date");
  });

  const subst = xsd(`
    <xs:element name="shape" type="Shape" abstract="true"/>
    <xs:element name="circle" type="Circle" substitutionGroup="shape"/>
    <xs:element name="dot" substitutionGroup="circle"/>
    <xs:element name="stranger" type="Shape"/>
    <xs:complexType name="Shape"><xs:attribute name="id" type="xs:int"/></xs:complexType>
    <xs:complexType name="Circle"><xs:complexContent><xs:extension base="Shape"><xs:attribute name="r" type="xs:double" use="required"/></xs:extension></xs:complexContent></xs:complexType>
    <xs:element name="drawing"><xs:complexType><xs:sequence><xs:element ref="shape" maxOccurs="unbounded"/></xs:sequence></xs:complexType></xs:element>`);

  it('lets a member of a substitution group stand in for its head', () => {
    ok(subst, '<drawing><circle r="1"/><dot r="2"/></drawing>');
    expect(messages(check(subst, '<drawing><circle/></drawing>'))).toBe("/drawing/circle: the attribute 'r' is required on <circle>");
  });

  it('refuses an element that is not in the substitution group, and an abstract head', () => {
    expect(messages(check(subst, '<drawing><stranger/></drawing>'))).toBe('/drawing/stranger: <stranger> is not expected here: expected <shape>');
    expect(messages(check(subst, '<drawing><shape/></drawing>'))).toBe('/drawing/shape: the element <shape> is abstract: one of the elements of its substitution group goes here');
  });

  it('honours block="substitution" on the head', () => {
    const s = subst.replace('type="Shape" abstract="true"', 'type="Shape" block="substitution"');
    ok(s, '<drawing><shape/></drawing>');
    expect(check(s, '<drawing><circle r="1"/></drawing>').errors[0]!.message).toBe('<circle> is not expected here: expected <shape>');
  });

  const any = xsd(
    `<xs:element name="known" type="xs:int"/>
     <xs:element name="lax"><xs:complexType><xs:sequence><xs:element name="head" type="xs:string" form="qualified"/><xs:any processContents="lax" minOccurs="0" maxOccurs="unbounded"/></xs:sequence></xs:complexType></xs:element>
     <xs:element name="skip"><xs:complexType><xs:sequence><xs:any processContents="skip" maxOccurs="unbounded"/></xs:sequence></xs:complexType></xs:element>
     <xs:element name="other"><xs:complexType><xs:sequence><xs:any namespace="##other" processContents="strict"/></xs:sequence></xs:complexType></xs:element>
     <xs:element name="listed"><xs:complexType><xs:sequence><xs:any namespace="urn:a ##local" processContents="skip"/></xs:sequence></xs:complexType></xs:element>`,
    'targetNamespace="urn:t"',
  );

  it('lets xs:any through, and checks what the schema knows when it is lax', () => {
    ok(any, '<lax xmlns="urn:t"><head>h</head><x xmlns="urn:x"><y/></x><known>3</known></lax>');
    expect(messages(check(any, '<lax xmlns="urn:t"><head>h</head><known>three</known></lax>'))).toBe("/lax/known: 'three' is not a valid int");
    // inside an element the schema does not know, known elements are still checked
    expect(messages(check(any, '<lax xmlns="urn:t"><head>h</head><x xmlns="urn:x"><known xmlns="urn:t">no</known></x></lax>'))).toBe("/lax/x/known: 'no' is not a valid int");
  });

  it('backs out of a wildcard when a declared element has to follow', () => {
    const s = xsd(
      `<xs:element name="r"><xs:complexType><xs:sequence><xs:any processContents="lax" minOccurs="0" maxOccurs="unbounded"/><xs:element name="end" type="xs:int"/></xs:sequence></xs:complexType></xs:element>`,
    );
    ok(s, '<r><x/><end>x</end><end>1</end></r>');
    // the last <end> is the declared one: its value is checked; the one before it is whatever the wildcard lets through
    expect(messages(check(s, '<r><x/><end>1</end><end>x</end></r>'))).toBe("/r/end[2]: 'x' is not a valid int");
    expect(messages(check(s, '<r><x/></r>'))).toBe('/r: the content of <r> is incomplete: expected <end> or another element');
  });

  it('does not look into what processContents="skip" lets through', () => {
    ok(any, '<skip xmlns="urn:t"><known>three</known></skip>');
    expect(check(any, '<skip xmlns="urn:t"/>').valid).toBe(false);
  });

  it('limits xs:any by namespace', () => {
    ok(any, '<other xmlns="urn:t"><x xmlns="urn:x"/></other>');
    expect(messages(check(any, '<other xmlns="urn:t"><known>1</known></other>'))).toBe('/other/known: <known> is not expected here: expected another element');
    expect(check(any, '<t:other xmlns:t="urn:t"><plain/></t:other>').valid).toBe(false);
    ok(any, '<t:listed xmlns:t="urn:t"><plain/></t:listed>');
    ok(any, '<t:listed xmlns:t="urn:t"><a xmlns="urn:a"/></t:listed>');
    expect(check(any, '<t:listed xmlns:t="urn:t"><b xmlns="urn:b"/></t:listed>').valid).toBe(false);
  });
});

describe('namespaces', () => {
  const qualified = xsd(
    `<xs:element name="order"><xs:complexType><xs:sequence><xs:element name="id" type="xs:int"/></xs:sequence><xs:attribute name="ref" type="xs:string"/></xs:complexType></xs:element>`,
    'targetNamespace="urn:orders" elementFormDefault="qualified"',
  );
  const unqualified = qualified.replace(' elementFormDefault="qualified"', '');

  it('matches elements by namespace, whatever the prefix', () => {
    ok(qualified, '<order xmlns="urn:orders" ref="r"><id>1</id></order>');
    ok(qualified, '<o:order xmlns:o="urn:orders"><o:id>1</o:id></o:order>');
  });

  it('says so when the root is in another namespace', () => {
    expect(messages(check(qualified, '<order><id>1</id></order>'))).toBe('/order: the root element <order> is in no namespace, but the schema declares it in the namespace urn:orders');
  });

  it('says so when a child is in the wrong namespace', () => {
    expect(messages(check(qualified, '<o:order xmlns:o="urn:orders"><id>1</id></o:order>'))).toBe(
      '/o:order/id: <id> is not expected here: expected <id> (<id> is expected in the namespace urn:orders, this one is in no namespace)',
    );
  });

  it('keeps local elements out of the namespace when the form is unqualified', () => {
    ok(unqualified, '<o:order xmlns:o="urn:orders"><id>1</id></o:order>');
    expect(check(unqualified, '<order xmlns="urn:orders"><id>1</id></order>').errors[0]!.message).toMatch(/expected in no namespace, this one is in the namespace urn:orders/);
  });

  it('honours form on one element and attributeFormDefault', () => {
    const s = xsd(
      `<xs:element name="e"><xs:complexType><xs:sequence><xs:element name="in" type="xs:string" form="qualified"/><xs:element name="out" type="xs:string"/></xs:sequence>
         <xs:attribute name="a" type="xs:string"/><xs:attribute name="b" type="xs:string" form="unqualified"/></xs:complexType></xs:element>`,
      'targetNamespace="urn:t" attributeFormDefault="qualified"',
    );
    ok(s, '<t:e xmlns:t="urn:t" t:a="1" b="2"><t:in/><out/></t:e>');
    expect(messages(check(s, '<t:e xmlns:t="urn:t" a="1"><t:in/><out/></t:e>'))).toBe("/t:e/@a: the attribute 'a' is not allowed on <t:e>");
  });

  it('resolves type names through the prefixes of the schema', () => {
    const s = `<schema xmlns="${XS}" xmlns:o="urn:o" targetNamespace="urn:o"><element name="n" type="o:Small"/><simpleType name="Small"><restriction base="int"><maxInclusive value="9"/></restriction></simpleType></schema>`;
    ok(s, '<n xmlns="urn:o">9</n>');
    expect(messages(check(s, '<n xmlns="urn:o">10</n>'))).toBe("/n: '10' is more than 9");
  });

  it('checks the xml: attributes a schema refers to', () => {
    const s = `<xs:schema xmlns:xs="${XS}"><xs:import namespace="http://www.w3.org/XML/1998/namespace"/><xs:element name="p"><xs:complexType mixed="true"><xs:attribute ref="xml:lang"/></xs:complexType></xs:element></xs:schema>`;
    ok(s, '<p xml:lang="en-US">hi</p>');
    expect(check(s, '<p xml:lang="not a language">hi</p>').valid).toBe(false);
  });
});

describe('include and import', () => {
  const common = xsd(`<xs:simpleType name="Code"><xs:restriction base="xs:string"><xs:length value="3"/></xs:restriction></xs:simpleType>`, 'targetNamespace="urn:m"');
  const main = xsd(`<xs:include schemaLocation="common.xsd"/><xs:element name="code" type="m:Code"/>`, 'targetNamespace="urn:m" xmlns:m="urn:m"');
  const files: Record<string, string> = { 'common.xsd': common };
  const resolve = (loc: string): string | undefined => files[loc];

  it('reads an included schema through resolve', () => {
    const c = compileXsd(main, { resolve });
    expect(validateXml('<code xmlns="urn:m">abc</code>', c).valid).toBe(true);
    expect(messages(validateXml('<code xmlns="urn:m">abcd</code>', c))).toBe("/code: 'abcd' has 4 characters, not 3");
  });

  it('names the schemaLocation when there is no way to read it', () => {
    const e = refused(main, /xs:include of schemaLocation "common\.xsd" cannot be read here/);
    expect(e.message).toMatch(/line 2/);
    refused(main, /the schema "common\.xsd" \(schemaLocation of xs:include\) was not found/, { resolve: () => undefined });
  });

  it('gives an included schema without a namespace the namespace of the includer', () => {
    const chameleon = xsd(
      `<xs:simpleType name="Code"><xs:restriction base="xs:string"><xs:length value="3"/></xs:restriction></xs:simpleType><xs:element name="pair"><xs:complexType><xs:sequence><xs:element name="c" type="Code" maxOccurs="2"/></xs:sequence></xs:complexType></xs:element>`,
    );
    const c = compileXsd(main, { resolve: () => chameleon });
    expect(validateXml('<m:pair xmlns:m="urn:m"><c>abc</c></m:pair>', c).valid).toBe(true);
    expect(validateXml('<m:pair xmlns:m="urn:m"><c>ab</c></m:pair>', c).valid).toBe(false);
  });

  it('refuses an include of another namespace', () => {
    refused(main, /the included schema "common\.xsd" has the target namespace urn:other, not urn:m/, { resolve: () => common.replace('urn:m', 'urn:other') });
  });

  it('reads an imported schema of another namespace', () => {
    const address = xsd(
      `<xs:element name="city" type="xs:token"/><xs:complexType name="Geo"><xs:attribute name="lat" type="xs:decimal" use="required"/></xs:complexType>`,
      'targetNamespace="urn:addr"',
    );
    const s = xsd(
      `<xs:import namespace="urn:addr" schemaLocation="addr.xsd"/><xs:element name="place"><xs:complexType><xs:sequence><xs:element ref="a:city"/><xs:element name="geo" type="a:Geo"/></xs:sequence></xs:complexType></xs:element>`,
      'xmlns:a="urn:addr"',
    );
    const c = compileXsd(s, { resolve: (loc) => (loc === 'addr.xsd' ? address : undefined) });
    expect(messages(validateXml('<place><a:city xmlns:a="urn:addr">Oslo</a:city><geo lat="59.9"/></place>', c))).toBe('');
    expect(messages(validateXml('<place><city>Oslo</city><geo lat="59.9"/></place>', c))).toMatch(/<city> is expected in the namespace urn:addr, this one is in no namespace/);
    refused(s, /the imported schema "addr\.xsd" has the target namespace urn:else, not urn:addr/, { resolve: () => address.replace('urn:addr', 'urn:else') });
    refused(s.replace(' schemaLocation="addr.xsd"', ''), /the element city \(namespace urn:addr\) is not declared: its xs:import has no schemaLocation/);
  });

  it('reads a schema once when two documents include each other', () => {
    const a = xsd(`<xs:include schemaLocation="b.xsd"/><xs:element name="a" type="B"/>`);
    const b = xsd(`<xs:include schemaLocation="a.xsd"/><xs:simpleType name="B"><xs:restriction base="xs:int"/></xs:simpleType>`);
    refused(a, /is defined twice/, { resolve: (loc) => (loc === 'b.xsd' ? b : a) });
  });
});

describe('simple types', () => {
  // [type, valid values, invalid values]
  const cases: Array<[string, string[], string[]]> = [
    ['string', ['', ' any  text\n'], []],
    ['boolean', ['true', 'false', '1', '0', ' true '], ['TRUE', 'yes', '']],
    ['decimal', ['1', '-1.5', '+.5', '5.', '000123.4500'], ['1e3', '1,5', '.', 'abc', '']],
    ['integer', ['0', '-12', '+7', '123456789012345678901234567890'], ['1.0', '1e2', '']],
    ['int', ['2147483647', '-2147483648'], ['2147483648', '-2147483649', '1.5']],
    ['long', ['9223372036854775807', '-9223372036854775808'], ['9223372036854775808']],
    ['short', ['32767', '-32768'], ['32768']],
    ['byte', ['127', '-128'], ['128', '-129']],
    ['unsignedLong', ['18446744073709551615', '0'], ['18446744073709551616', '-1']],
    ['unsignedInt', ['4294967295'], ['4294967296', '-1']],
    ['unsignedShort', ['65535'], ['65536']],
    ['unsignedByte', ['255', '0'], ['256', '-1']],
    ['positiveInteger', ['1', '99999999999999999999'], ['0', '-1']],
    ['nonNegativeInteger', ['0', '5', '-0'], ['-1']],
    ['negativeInteger', ['-1'], ['0', '1']],
    ['nonPositiveInteger', ['0', '-5'], ['1']],
    ['float', ['1.5', '-1E4', 'INF', '-INF', 'NaN', '.5e-3'], ['+INF', 'inf', '1.5f', '']],
    ['double', ['1e308', '-0', 'NaN'], ['Infinity', '0x10', '1 2']],
    [
      'date',
      ['2026-02-28', '2024-02-29', '2026-01-01Z', '2026-01-01+05:30', '-0044-03-15'],
      ['2026-02-29', '2026-13-01', '26-01-01', '2026-1-1', '2026-01-01T00:00:00', '0000-01-01', '2026-01-01+15:00'],
    ],
    [
      'dateTime',
      ['2026-01-02T03:04:05', '2026-01-02T03:04:05.123Z', '2026-01-02T24:00:00', '2026-01-02T03:04:05-08:00'],
      ['2026-01-02', '2026-01-02T25:00:00', '2026-01-02T03:04', '2026-01-02 03:04:05', '2026-01-02T24:00:01'],
    ],
    ['time', ['03:04:05', '23:59:59.999Z', '00:00:00+01:00'], ['3:04:05', '24:01:00', '12:60:00', '12:00']],
    ['gYear', ['2026', '-0001', '12026', '2026Z'], ['26', '02026', '2026-01']],
    ['gYearMonth', ['2026-12', '2026-01-05:00'], ['2026-13', '2026', '2026-1']],
    ['gMonthDay', ['--02-29', '--12-31Z'], ['--02-30', '02-29', '--13-01']],
    ['gDay', ['---31'], ['---32', '31']],
    ['gMonth', ['--12'], ['--13', '12']],
    ['duration', ['P1Y2M3DT4H5M6.7S', 'PT0S', '-P30D', 'P1M', 'PT1.5S'], ['P', 'PT', '1Y', 'P1S', 'P1YT', 'P-1Y', 'P1.5Y']],
    ['anyURI', ['http://example.com/a?b=c#d', '../relative path', '', 'urn:x:%41'], ['http://example.com/%zz', '100%']],
    ['base64Binary', ['', 'TWFu', 'TWE=', 'TQ==', 'TW Fu'], ['TWF', 'TQ=', '****', 'TQ==TQ==']],
    ['hexBinary', ['', '0aFF', 'DEADBEEF'], ['0', 'xyz', '0a F']],
    ['QName', ['local', 'xs:int'], ['un:declared', 'a:b:c', '1x', ':x']],
    ['NCName', ['a', '_x-1.y', 'élan'], ['1a', 'a:b', 'a b', '']],
    ['Name', ['a:b', '_x'], ['1a', 'a b']],
    ['NMTOKEN', ['1a', 'a:b', '-.x'], ['a b', '', 'a,b']],
    ['NMTOKENS', ['a b  c', '1'], ['', 'a,b c']],
    ['language', ['en', 'en-GB', 'x-klingon', 'zh-Hant-TW'], ['englishlanguage', 'en_GB', '']],
    ['normalizedString', ['a\tb', ''], []],
    ['token', ['  a   b  '], []],
    ['ID', ['a1'], ['1a', 'a b']],
    ['IDREFS', ['a1', 'a1 a1'], ['']],
    ['anySimpleType', ['', 'anything at all'], []],
  ];
  // the document that gives ID a matching IDREF target is not needed: the values are checked without a document
  it.each(cases)('xs:%s accepts its values and refuses the others', (name, valid, invalid) => {
    const t = builtinType(name)!;
    expect(t, `xs:${name} is known`).toBeDefined();
    const env = { ns: (p: string) => (p === 'xs' ? XS : undefined) };
    for (const v of valid) expect(checkSimple(t, v, env).error, `${name} ${JSON.stringify(v)}`).toBeUndefined();
    for (const v of invalid) expect(checkSimple(t, v, env).error, `${name} ${JSON.stringify(v)}`).toBeTypeOf('string');
  });

  it('compares values, not texts', () => {
    const key = (type: string, v: string): string => checkSimple(builtinType(type)!, v).key;
    expect(key('decimal', '1.0')).toBe(key('decimal', '+01.00'));
    expect(key('decimal', '-0')).toBe(key('decimal', '0.0'));
    expect(key('boolean', '1')).toBe(key('boolean', 'true'));
    expect(key('double', '1e2')).toBe(key('double', '100'));
    expect(key('dateTime', '2026-01-01T12:00:00Z')).toBe(key('dateTime', '2026-01-01T13:00:00+01:00'));
    expect(key('dateTime', '2026-01-01T12:00:00Z')).not.toBe(key('dateTime', '2026-01-01T12:00:00'));
    expect(key('hexBinary', 'ff')).toBe(key('hexBinary', 'FF'));
    expect(key('token', ' a  b ')).toBe(key('token', 'a b'));
    expect(key('string', '1')).not.toBe(key('int', '1'));
    expect(key('duration', 'P1Y')).toBe(key('duration', 'P12M'));
  });

  it('checks a value in a document, with white space collapsed for the types that say so', () => {
    ok(typed('xs:int'), '<v>\n  42\n</v>');
    ok(typed('xs:date'), '<v> 2026-01-01 </v>');
    expect(messages(check(typed('xs:gYear'), '<v>99</v>'))).toBe("/v: '99' is not a valid gYear");
    ok(typed('xs:QName'), '<v xmlns:p="urn:p">p:name</v>');
    expect(messages(check(typed('xs:QName'), '<v>p:name</v>'))).toBe("/v: 'p:name' is not a valid QName");
  });

  it('reads CDATA and character references as text', () => {
    ok(typed('xs:int'), '<v><![CDATA[4]]>&#50;</v>');
    expect(messages(check(typed('xs:int'), '<v><![CDATA[4x]]></v>'))).toBe("/v: '4x' is not a valid int");
  });

  it('uses the default or fixed value for an empty element', () => {
    const s = xsd(
      `<xs:element name="r"><xs:complexType><xs:sequence><xs:element name="n" type="xs:int" default="5"/><xs:element name="unit" type="xs:token" fixed="kg" minOccurs="0"/></xs:sequence></xs:complexType></xs:element>`,
    );
    ok(s, '<r><n/><unit/></r>');
    ok(s, '<r><n>6</n><unit> kg </unit></r>');
    expect(messages(check(s, '<r><n/><unit>lb</unit></r>'))).toBe("/r/unit: the value of <unit> is fixed: 'kg', not 'lb'");
  });
});

describe('facets', () => {
  const restricted = (base: string, facets: string): string => valueSchema(`<xs:simpleType><xs:restriction base="${base}">${facets}</xs:restriction></xs:simpleType>`);
  const cases: Array<[string, string, string, string, string, string]> = [
    // [facet, base, facets, valid, invalid, message]
    ['enumeration', 'xs:string', '<xs:enumeration value="red"/><xs:enumeration value="green"/>', 'green', 'blue', "'blue' is not one of: red, green"],
    ['enumeration by value', 'xs:decimal', '<xs:enumeration value="1.50"/>', '1.5', '1.51', "'1.51' is not one of: 1.50"],
    ['pattern', 'xs:string', String.raw`<xs:pattern value="[A-Z]{2}\d{3}"/>`, 'AB123', 'AB1234', String.raw`'AB1234' does not match the pattern [A-Z]{2}\d{3}`],
    ['two patterns (alternatives)', 'xs:string', '<xs:pattern value="a+"/><xs:pattern value="b+"/>', 'bbb', 'ab', "'ab' does not match the pattern a+ or b+"],
    ['length', 'xs:string', '<xs:length value="3"/>', 'abc', 'ab', "'ab' has 2 characters, not 3"],
    ['minLength', 'xs:string', '<xs:minLength value="2"/>', 'ab', 'a', "'a' has 1 characters, fewer than 2"],
    ['maxLength', 'xs:token', '<xs:maxLength value="3"/>', '  abc  ', 'abcd', "'abcd' has 4 characters, more than 3"],
    ['length of hexBinary in bytes', 'xs:hexBinary', '<xs:length value="2"/>', 'A0FF', 'A0', "'A0' has 1 bytes, not 2"],
    ['length of base64Binary in bytes', 'xs:base64Binary', '<xs:maxLength value="2"/>', 'TWE=', 'TWFu', "'TWFu' has 3 bytes, more than 2"],
    ['minInclusive', 'xs:int', '<xs:minInclusive value="10"/>', '10', '9', "'9' is less than 10"],
    ['maxInclusive', 'xs:decimal', '<xs:maxInclusive value="99.99"/>', '99.990', '99.991', "'99.991' is more than 99.99"],
    ['minExclusive', 'xs:double', '<xs:minExclusive value="0"/>', '1e-9', '0.0', "'0.0' is not more than 0"],
    ['maxExclusive', 'xs:positiveInteger', '<xs:maxExclusive value="100"/>', '99', '100', "'100' is not less than 100"],
    ['a range of dates', 'xs:date', '<xs:minInclusive value="2026-01-01"/><xs:maxExclusive value="2027-01-01"/>', '2026-12-31', '2027-01-01', "'2027-01-01' is not less than 2027-01-01"],
    ['a range of times of day', 'xs:time', '<xs:maxInclusive value="17:00:00Z"/>', '18:00:00+02:00', '17:00:01Z', "'17:00:01Z' is more than 17:00:00Z"],
    ['totalDigits', 'xs:decimal', '<xs:totalDigits value="4"/>', '012.340', '123.45', "'123.45' has 5 digits, more than 4"],
    ['fractionDigits', 'xs:decimal', '<xs:fractionDigits value="2"/>', '1.250', '1.255', "'1.255' has 3 fraction digits, more than 2"],
    ['whiteSpace collapse before the other facets', 'xs:string', '<xs:whiteSpace value="collapse"/><xs:enumeration value="a b"/>', ' a \n b ', 'a  c', "'a c' is not one of: a b"],
  ];
  it.each(cases)('%s', (_name, base, facets, valid, invalid, message) => {
    const s = restricted(base, facets);
    ok(s, `<v>${valid}</v>`);
    expect(messages(check(s, `<v>${invalid}</v>`))).toBe(`/v: ${message}`);
  });

  it('keeps the facets of the base type when a type is restricted again', () => {
    const s = xsd(`
      <xs:simpleType name="Percent"><xs:restriction base="xs:int"><xs:minInclusive value="0"/><xs:maxInclusive value="100"/></xs:restriction></xs:simpleType>
      <xs:simpleType name="Low"><xs:restriction base="Percent"><xs:maxInclusive value="10"/></xs:restriction></xs:simpleType>
      <xs:element name="v" type="Low"/>`);
    ok(s, '<v>10</v>');
    expect(messages(check(s, '<v>-1</v>'))).toBe("/v: '-1' is less than 0");
    expect(messages(check(s, '<v>11</v>'))).toBe("/v: '11' is more than 10");
    expect(messages(check(s, '<v>x</v>'))).toBe("/v: 'x' is not a valid Low");
  });

  it('checks a list: each item, and the number of items', () => {
    const s = valueSchema(
      `<xs:simpleType><xs:restriction><xs:simpleType><xs:list itemType="xs:int"/></xs:simpleType><xs:minLength value="2"/><xs:maxLength value="3"/></xs:restriction></xs:simpleType>`,
    );
    ok(s, '<v>1 2\n 3</v>');
    expect(messages(check(s, '<v>1</v>'))).toBe("/v: '1' has 1 items, fewer than 2");
    expect(messages(check(s, '<v>1 two 3</v>'))).toBe("/v: item 2: 'two' is not a valid int");
    expect(check(s, '<v>1 2 3 4</v>').valid).toBe(false);
  });

  it('checks a union: one of the member types', () => {
    const s = valueSchema(
      `<xs:simpleType><xs:union memberTypes="xs:int xs:date"><xs:simpleType><xs:restriction base="xs:string"><xs:enumeration value="unknown"/></xs:restriction></xs:simpleType></xs:union></xs:simpleType>`,
    );
    ok(s, '<v>12</v>');
    ok(s, '<v>2026-01-01</v>');
    ok(s, '<v>unknown</v>');
    expect(messages(check(s, '<v>soon</v>'))).toBe("/v: 'soon' is not a value of any member type of union");
  });

  it('checks a list of a union, and an enumeration of QNames by namespace', () => {
    const s = xsd(
      `<xs:simpleType name="Size"><xs:union memberTypes="xs:positiveInteger"><xs:simpleType><xs:restriction base="xs:token"><xs:enumeration value="S"/><xs:enumeration value="L"/></xs:restriction></xs:simpleType></xs:union></xs:simpleType>
       <xs:element name="sizes"><xs:simpleType><xs:list itemType="t:Size"/></xs:simpleType></xs:element>
       <xs:element name="kind"><xs:simpleType><xs:restriction base="xs:QName"><xs:enumeration value="t:big"/></xs:restriction></xs:simpleType></xs:element>`,
      'targetNamespace="urn:t" xmlns:t="urn:t"',
    );
    ok(s, '<sizes xmlns="urn:t">S 12 L</sizes>');
    expect(messages(check(s, '<sizes xmlns="urn:t">S 0 L</sizes>'))).toBe("/sizes: item 2: '0' is not a value of any member type of Size");
    ok(s, '<kind xmlns="urn:t" xmlns:other="urn:t">other:big</kind>');
    expect(check(s, '<kind xmlns="urn:t" xmlns:t="urn:else">t:big</kind>').valid).toBe(false);
  });

  it('refuses a facet value that is not a value of the base type, and a facet that does not apply', () => {
    refused(restricted('xs:int', '<xs:maxInclusive value="ten"/>'), /line \d+\): maxInclusive="ten" is not a value of the base type/);
    refused(restricted('xs:int', '<xs:enumeration value="1.5"/>'), /the enumeration value "1\.5" is not a value of the base type/);
    refused(restricted('xs:int', '<xs:length value="2"/>'), /length does not apply to int/);
    refused(restricted('xs:string', '<xs:minInclusive value="a"/>'), /minInclusive does not apply to string/);
    refused(restricted('xs:duration', '<xs:maxInclusive value="P1D"/>'), /maxInclusive does not apply to duration/);
    refused(restricted('xs:string', '<xs:totalDigits value="2"/>'), /totalDigits applies to decimal types/);
    refused(restricted('xs:token', '<xs:whiteSpace value="preserve"/>'), /would loosen the base type/);
    refused(restricted('xs:string', '<xs:assertion test="true()"/>'), /xs:assertion inside xs:restriction is not supported/);
  });
});

describe('patterns', () => {
  const matches = (pattern: string, text: string): boolean => new RegExp(patternSource(pattern), 'v').test(text);

  it('anchors a pattern at both ends', () => {
    expect(matches('ab', 'ab')).toBe(true);
    expect(matches('ab', 'xabx')).toBe(false);
    expect(matches('a|bc', 'bc')).toBe(true);
    expect(matches('a|bc', 'ac')).toBe(false);
  });

  it('reads ^ and $ as plain characters, and . as any character but a line end', () => {
    expect(matches('^a$', '^a$')).toBe(true);
    expect(matches('^a$', 'a')).toBe(false);
    expect(matches('a.c', 'a-c')).toBe(true);
    expect(matches('a.c', 'a\nc')).toBe(false);
  });

  it('gives \\d \\w \\s their XML meaning', () => {
    expect(matches(String.raw`\d+`, '12٣')).toBe(true); // an Arabic-Indic digit is a digit
    expect(matches(String.raw`\D+`, 'ab')).toBe(true);
    expect(matches(String.raw`\w+`, 'héllo_1')).toBe(false); // _ is punctuation in XML Schema
    expect(matches(String.raw`\w+`, 'héllo1')).toBe(true);
    expect(matches(String.raw`\W`, '-')).toBe(true);
    expect(matches(String.raw`a\sb`, 'a\tb')).toBe(true);
    expect(matches(String.raw`a\Sb`, 'a b')).toBe(false);
  });

  it('knows the name classes \\i and \\c', () => {
    expect(matches(String.raw`\i\c*`, 'ns:name-1.x')).toBe(true);
    expect(matches(String.raw`\i\c*`, '1name')).toBe(false);
    expect(matches(String.raw`[\i-[:]][\c-[:]]*`, 'name')).toBe(true);
    expect(matches(String.raw`[\i-[:]][\c-[:]]*`, 'ns:name')).toBe(false);
    expect(matches(String.raw`\I`, '1')).toBe(true);
    expect(matches(String.raw`\C`, ' ')).toBe(true);
  });

  it('reads classes: ranges, negation, escapes, categories, subtraction', () => {
    expect(matches('[a-c]+', 'abc')).toBe(true);
    expect(matches('[^a-c]', 'd')).toBe(true);
    expect(matches('[^a-c]', 'b')).toBe(false);
    expect(matches(String.raw`[\d.\-+]+`, '-1.5+2')).toBe(true);
    expect(matches(String.raw`[a\]]`, ']')).toBe(true);
    expect(matches('[a-z-[aeiou]]+', 'xyz')).toBe(true);
    expect(matches('[a-z-[aeiou]]+', 'xay')).toBe(false);
    expect(matches(String.raw`\p{Lu}\p{Ll}+`, 'Élan')).toBe(true);
    expect(matches(String.raw`\P{L}`, 'a')).toBe(false);
    expect(matches('[-a]', '-')).toBe(true);
    expect(matches('[a-]', '-')).toBe(true);
  });

  it('reads quantifiers and groups, and plain characters JavaScript would read otherwise', () => {
    expect(matches('(ab){2,3}', 'ababab')).toBe(true);
    expect(matches('(ab){2,3}', 'ab')).toBe(false);
    expect(matches('a{2}', 'aa')).toBe(true);
    expect(matches('a/b', 'a/b')).toBe(true);
    expect(matches(String.raw`\(\)\{\}\[\]\|\.\?\*\+\\\^\-`, '(){}[]|.?*+\\^-')).toBe(true);
    expect(matches('a}b]', 'a}b]')).toBe(true);
  });

  it('refuses what is not an XML Schema pattern', () => {
    expect(() => patternSource(String.raw`\b`)).toThrow(/\\b is not an escape of XML Schema/);
    expect(() => patternSource('(?:a)')).toThrow(/\(\? groups/);
    expect(() => patternSource(String.raw`\p{IsBasicLatin}`)).toThrow(/Unicode block/);
    expect(() => patternSource('[abc')).toThrow(/not closed/);
    expect(() => patternSource('a+?')).toThrow(/two quantifiers/);
    expect(() => patternSource('a{x}')).toThrow(/quantifier/);
    expect(() => patternSource('[a-\\d]')).toThrow(/range/);
  });

  it('refuses a pattern that can take minutes, when the schema is compiled', () => {
    const e = refused(
      valueSchema(`<xs:simpleType><xs:restriction base="xs:string"><xs:pattern value="(a+)+b"/></xs:restriction></xs:simpleType>`),
      /the pattern is refused: it repeats a group that ends with a repetition/,
    );
    expect(e.message).toMatch(/line \d+/);
    refused(valueSchema(String.raw`<xs:simpleType><xs:restriction base="xs:string"><xs:pattern value="\q"/></xs:restriction></xs:simpleType>`), /cannot be read: \\q is not an escape/);
  });

  it('runs a slow pattern with a deadline instead of hanging', () => {
    const s = valueSchema(`<xs:simpleType><xs:restriction base="xs:string"><xs:pattern value="(.*a){12}b"/></xs:restriction></xs:simpleType>`);
    const started = Date.now();
    const r = check(s, `<v>${'a'.repeat(400)}</v>`);
    expect(r.valid).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('a repeated group with a repetition inside has the deadline on a short text too', () => {
    // (forty characters once ran without one: minutes)
    const s = valueSchema(`<xs:simpleType><xs:restriction base="xs:string"><xs:pattern value="((a+)b?)+c"/></xs:restriction></xs:simpleType>`);
    const started = Date.now();
    const r = check(s, `<v>${'a'.repeat(40)}</v>`);
    expect(r.valid).toBe(false);
    expect(r.errors[0]!.message).toMatch(/could not be checked against the pattern .* in time/);
    expect(Date.now() - started).toBeLessThan(5000);
    ok(s, '<v>aabac</v>');
    // a pattern too long for the guard to read its shape is watched the same way
    const long = valueSchema(`<xs:simpleType><xs:restriction base="xs:string"><xs:pattern value="${'x?'.repeat(260)}((a+)b?)+c"/></xs:restriction></xs:simpleType>`);
    const t1 = Date.now();
    expect(check(long, `<v>${'a'.repeat(40)}</v>`).valid).toBe(false);
    expect(Date.now() - t1).toBeLessThan(5000);
  });

  it('a few open-ended repetitions in a row have the deadline on a long text', () => {
    const s = valueSchema(String.raw`<xs:simpleType><xs:restriction base="xs:string"><xs:pattern value=".*@.*\..*"/></xs:restriction></xs:simpleType>`);
    ok(s, '<v>someone@example.com</v>');
    const started = Date.now();
    const r = check(s, `<v>${'@'.repeat(60_000)}</v>`);
    expect(r.valid).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
    // the usual counted patterns on short values run as before
    const code = valueSchema(String.raw`<xs:simpleType><xs:restriction base="xs:string"><xs:pattern value="[A-Z]{2}\d{4}"/></xs:restriction></xs:simpleType>`);
    ok(code, '<v>AB1234</v>');
    expect(check(code, '<v>AB12345</v>').errors[0]!.message).toMatch(/does not match the pattern/);
  });
});

describe('ID and IDREF', () => {
  const s = xsd(`<xs:element name="doc"><xs:complexType><xs:sequence>
      <xs:element name="part" maxOccurs="unbounded"><xs:complexType><xs:attribute name="id" type="xs:ID" use="required"/><xs:attribute name="next" type="xs:IDREF"/><xs:attribute name="see" type="xs:IDREFS"/></xs:complexType></xs:element>
    </xs:sequence></xs:complexType></xs:element>`);

  it('accepts unique IDs and references to them, also forward', () => {
    ok(s, '<doc><part id="a" next="b"/><part id="b" see="a b"/></doc>');
  });

  it('refuses an ID used twice', () => {
    expect(messages(check(s, '<doc><part id="a"/><part id="a"/></doc>'))).toBe("/doc/part[2]/@id: the ID 'a' is used more than once in the document");
  });

  it('refuses a reference to an ID that is not there', () => {
    expect(messages(check(s, '<doc><part id="a" next="z"/><part id="b" see="a q"/></doc>'))).toBe(
      "/doc/part[1]/@next: the IDREF 'z' has no ID in the document\n/doc/part[2]/@see: the IDREF 'q' has no ID in the document",
    );
  });
});

describe('unique, key and keyref', () => {
  const s = xsd(`<xs:element name="shop"><xs:complexType><xs:sequence>
      <xs:element name="product" maxOccurs="unbounded"><xs:complexType><xs:sequence><xs:element name="ean" type="xs:string" minOccurs="0"/></xs:sequence><xs:attribute name="sku" type="xs:int"/></xs:complexType></xs:element>
      <xs:element name="line" minOccurs="0" maxOccurs="unbounded"><xs:complexType><xs:attribute name="sku" type="xs:int"/></xs:complexType></xs:element>
    </xs:sequence></xs:complexType>
    <xs:key name="productKey"><xs:selector xpath="product"/><xs:field xpath="@sku"/></xs:key>
    <xs:unique name="eanUnique"><xs:selector xpath="./product"/><xs:field xpath="ean"/></xs:unique>
    <xs:keyref name="lineProduct" refer="productKey"><xs:selector xpath=".//line"/><xs:field xpath="@sku"/></xs:keyref>
  </xs:element>`);

  it('accepts unique keys and references that resolve', () => {
    ok(s, '<shop><product sku="1"><ean>a</ean></product><product sku="2"/><product sku="3"><ean>b</ean></product><line sku="2"/><line sku="02"/></shop>');
  });

  it('refuses a key used twice (compared as values of its type)', () => {
    expect(messages(check(s, '<shop><product sku="1"/><product sku="01"/></shop>'))).toBe("/shop/product[2]: the value '01' is used more than once (key 'productKey')");
  });

  it('refuses an element without its key, but lets a unique field be absent', () => {
    expect(messages(check(s, '<shop><product/><product sku="1"/></shop>'))).toBe("/shop/product[1]: the key 'productKey' needs a value here: @sku is missing");
  });

  it('refuses a duplicate of a unique value', () => {
    expect(messages(check(s, '<shop><product sku="1"><ean>a</ean></product><product sku="2"><ean>a</ean></product></shop>'))).toBe(
      "/shop/product[2]: the value 'a' is used more than once (unique 'eanUnique')",
    );
  });

  it('refuses a keyref without its key', () => {
    expect(messages(check(s, '<shop><product sku="1"/><line sku="9"/></shop>'))).toBe("/shop/line: the keyref 'lineProduct' has the value '9', which no productKey has");
  });

  it('reads keys of several fields, element fields and names in a namespace', () => {
    const k = xsd(
      `<xs:element name="grid"><xs:complexType><xs:sequence><xs:element name="row" maxOccurs="unbounded"><xs:complexType><xs:sequence>
          <xs:element name="cell" maxOccurs="unbounded"><xs:complexType><xs:sequence><xs:element name="x" type="xs:int"/><xs:element name="y" type="xs:int"/></xs:sequence></xs:complexType></xs:element>
        </xs:sequence></xs:complexType></xs:element></xs:sequence></xs:complexType>
        <xs:key name="cellKey"><xs:selector xpath="g:row/g:cell | .//g:extra"/><xs:field xpath="g:x"/><xs:field xpath="g:y"/></xs:key>
      </xs:element>`,
      'targetNamespace="urn:g" xmlns:g="urn:g" elementFormDefault="qualified"',
    );
    ok(k, '<grid xmlns="urn:g"><row><cell><x>1</x><y>1</y></cell><cell><x>1</x><y>2</y></cell></row><row><cell><x>2</x><y>1</y></cell></row></grid>');
    expect(messages(check(k, '<grid xmlns="urn:g"><row><cell><x>1</x><y>2</y></cell></row><row><cell><x>+1</x><y>02</y></cell></row></grid>'))).toBe(
      "/grid/row[2]/cell: the value '+1, 02' is used more than once (key 'cellKey')",
    );
  });

  it('refuses selectors it cannot read, and a keyref to a key of another element', () => {
    refused(s.replace('xpath="product"', 'xpath="product[@sku]"'), /the XPath "product\[@sku\]" of xs:selector is not supported/);
    refused(s.replace('xpath="./product"', 'xpath="//product"'), /the XPath "\/\/product" of xs:selector is not supported/);
    refused(s.replace('<xs:selector xpath=".//line"/>', '<xs:selector xpath="line/@sku"/>'), /is not supported/);
    refused(s.replace('refer="productKey"', 'refer="elsewhere"'), /the keyref lineProduct refers to a key that is not declared on the same element/);
  });
});

describe('what a schema may not hold', () => {
  it('refuses a schema that is not well-formed, with the line', () => {
    const e = refused('<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">\n<xs:element name="a">\n</xs:schema>', /not well-formed XML/);
    expect(e.message).toMatch(/line \d/);
  });

  it('refuses a document that is not a schema', () => {
    refused('<schema><element name="a"/></schema>', /the root of the schema is <schema>, not xs:schema/);
    refused('', /the schema is empty/);
  });

  it.each([
    ['xs:redefine', xsd('<xs:redefine schemaLocation="a.xsd"/>'), /xs:redefine inside xs:schema is not supported/],
    ['xs:notation', xsd('<xs:notation name="gif" public="image/gif"/>'), /xs:notation inside xs:schema is not supported/],
    ['an XSD 1.1 assertion', xsd('<xs:complexType name="T"><xs:sequence/><xs:assert test="true()"/></xs:complexType>'), /xs:assert inside xs:complexType is not supported/],
    ['an XSD 1.1 alternative', xsd('<xs:element name="a"><xs:alternative test="@k" type="xs:int"/></xs:element>'), /xs:alternative inside xs:element is not supported/],
    ['an attribute it does not know', xsd('<xs:element name="a" type="xs:int" targetNamespace="urn:x"/>'), /the attribute targetNamespace of xs:element is not supported/],
    ['an element of another vocabulary', xsd('<xs:element name="a"><rule xmlns="urn:sch"/></xs:element>'), /<rule> inside xs:element is not an element of XML Schema/],
    ['xs:NOTATION', typed('xs:NOTATION'), /the type xs:NOTATION is not supported/],
    ['xs:ENTITY', typed('xs:ENTITY'), /the type xs:ENTITY is not supported/],
    ['a type that is not defined', typed('Missing'), /the type Missing \(namespace none\) is not defined/],
    ['a prefix that is not declared', typed('p:T'), /the prefix p of "p:T" is not declared/],
    [
      'an element reference to nothing',
      xsd('<xs:element name="a"><xs:complexType><xs:sequence><xs:element ref="b"/></xs:sequence></xs:complexType></xs:element>'),
      /the element b \(namespace none\) is not declared/,
    ],
    ['a group that contains itself', xsd('<xs:group name="g"><xs:sequence><xs:group ref="g"/></xs:sequence></xs:group>'), /the group g contains itself/],
    [
      'a type derived from itself',
      xsd(
        '<xs:complexType name="A"><xs:complexContent><xs:extension base="B"/></xs:complexContent></xs:complexType><xs:complexType name="B"><xs:complexContent><xs:extension base="A"/></xs:complexContent></xs:complexType>',
      ),
      /is derived from itself/,
    ],
    ['a simple type defined by itself', xsd('<xs:simpleType name="A"><xs:restriction base="A"/></xs:simpleType>'), /the simple type A is defined in terms of itself/],
    ['a name defined twice', xsd('<xs:element name="a"/><xs:element name="a"/>'), /the element a is defined twice/],
    [
      'minOccurs above maxOccurs',
      xsd('<xs:element name="a"><xs:complexType><xs:sequence><xs:element name="b" minOccurs="2"/></xs:sequence></xs:complexType></xs:element>'),
      /minOccurs \(2\) is more than maxOccurs \(1\)/,
    ],
    [
      'a repeated element in xs:all',
      xsd('<xs:element name="a"><xs:complexType><xs:all><xs:element name="b" maxOccurs="2"/></xs:all></xs:complexType></xs:element>'),
      /an element of xs:all occurs once at most/,
    ],
    ['a default that is not a value of the type', xsd('<xs:element name="a" type="xs:int" default="x"/>'), /the default value of the element a is not valid: 'x' is not a valid int/],
    [
      'a fixed attribute that is not a value of the type',
      xsd('<xs:element name="a"><xs:complexType><xs:attribute name="n" type="xs:int" fixed="x"/></xs:complexType></xs:element>'),
      /the fixed value of the attribute n is not valid/,
    ],
    [
      'two elements of one name with different types in one content model',
      xsd(
        '<xs:element name="a"><xs:complexType><xs:sequence><xs:element name="b" type="xs:int"/><xs:element name="c"/><xs:element name="b" type="xs:string"/></xs:sequence></xs:complexType></xs:element>',
      ),
      /two elements named b with different types in one content model/,
    ],
    [
      'a substitution group of an element with another type',
      xsd('<xs:element name="h" type="xs:int"/><xs:element name="m" type="xs:string" substitutionGroup="h"/>'),
      /the element m is in the substitution group of h, but its type is not derived from int/,
    ],
    [
      'a wrong processContents',
      xsd('<xs:element name="a"><xs:complexType><xs:sequence><xs:any processContents="loose"/></xs:sequence></xs:complexType></xs:element>'),
      /processContents is strict, lax or skip/,
    ],
    ['a DOCTYPE', `<!DOCTYPE xs:schema [<!ENTITY e "x">]>${xsd('<xs:element name="a"/>')}`, /has a DOCTYPE, which is not read/],
  ] as Array<[string, string, RegExp]>)('refuses %s', (_what, schema, message) => {
    refused(schema, message);
  });

  it('gives the line of what it refuses', () => {
    const e = refused(
      xsd('<xs:element name="a"/>\n<xs:element name="b">\n<xs:complexType>\n<xs:openContent/>\n</xs:complexType>\n</xs:element>'),
      /xs:openContent inside xs:complexType is not supported/,
    );
    expect(e.message).toMatch(/\(line 5\)/);
    expect(e.details).toMatchObject({ line: 5 });
  });

  it('refuses a schema larger than 1 MiB, and one nested too deep', () => {
    refused(xsd(`<xs:element name="a"/><!--${'x'.repeat(1024 * 1024)}-->`), /larger than 1 MiB/);
    const deep = `${'<xs:element name="a"><xs:complexType><xs:sequence>'.repeat(70)}${'</xs:sequence></xs:complexType></xs:element>'.repeat(70)}`;
    refused(xsd(deep), /nested deeper than 200 elements/);
  });
});

describe('guards while validating', () => {
  it('gives a document that is not well-formed as one error', () => {
    const r = check(typed('xs:int'), '<v>1</w>');
    expect(r.valid).toBe(false);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]!.path).toBe('/');
    expect(r.errors[0]!.message).toMatch(/not well-formed XML/);
    expect(check(typed('xs:int'), '').errors[0]!.message).toBe('the body is empty');
  });

  it('refuses a prefix that is not declared, on an element or an attribute', () => {
    const s = xsd(`<xs:element name="a"><xs:complexType><xs:sequence><xs:element name="b" minOccurs="0"/></xs:sequence><xs:attribute name="x"/></xs:complexType></xs:element>`);
    ok(s, '<a x="1"><b/></a>');
    expect(check(s, '<p:a x="1"/>').errors[0]!.message).toBe('not well-formed XML: the prefix of <p:a> is not declared (line 1)');
    expect(check(s, '<a>\n<p:b/></a>').errors[0]).toMatchObject({ path: '/', message: 'not well-formed XML: the prefix of <p:b> is not declared (line 2)', line: 2 });
    expect(check(s, '<a p:x="1"/>').errors[0]!.message).toBe('not well-formed XML: the prefix of the attribute p:x is not declared (line 1)');
  });

  it('does not read entity declarations', () => {
    const r = check(typed('xs:string'), '<!DOCTYPE v [<!ENTITY a "aaaa">]><v>&a;</v>');
    expect(r.valid).toBe(false);
    expect(r.errors[0]!.message).toMatch(/entities/);
  });

  const list = xsd(`<xs:element name="l"><xs:complexType><xs:sequence><xs:element name="n" type="xs:int" maxOccurs="unbounded"/></xs:sequence></xs:complexType></xs:element>`);

  it('stops at maxErrors (20 unless said)', () => {
    const xml = `<l>${'<n>x</n>'.repeat(50)}</l>`;
    expect(check(list, xml).errors).toHaveLength(20);
    const three = check(list, xml, { maxErrors: 3 });
    expect(three.errors).toHaveLength(3);
    expect(three.errors[2]!.path).toBe('/l/n[3]');
  });

  it('validates a long list quickly', () => {
    const started = Date.now();
    ok(list, `<l>${'<n>1</n>'.repeat(5000)}</l>`);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('says a content model is too ambiguous instead of hanging', () => {
    const many = '<xs:element name="a" minOccurs="0" maxOccurs="unbounded"><xs:complexType/></xs:element>'.repeat(8);
    const s = xsd(
      `<xs:element name="r"><xs:complexType><xs:sequence>${many.replace(/name="a"/g, 'name="a" type="E"').replace(/<xs:complexType\/>/g, '')}<xs:element name="end" type="E"/></xs:sequence></xs:complexType></xs:element><xs:complexType name="E"/>`,
    );
    ok(s, `<r>${'<a/>'.repeat(50)}<end/></r>`);
    const started = Date.now();
    let thrown: unknown;
    try {
      check(s, `<r>${'<a/>'.repeat(3000)}</r>`);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ApsError);
    expect((thrown as ApsError).kind).toBe('ValidationError');
    expect((thrown as ApsError).message).toMatch(/the content model of <r> is too ambiguous to check/);
    expect(Date.now() - started).toBeLessThan(10000);
  });

  it('stops at a nesting it will not follow, without failing', () => {
    const s = xsd(`<xs:element name="n" type="N"/><xs:complexType name="N"><xs:sequence><xs:element name="n" type="N" minOccurs="0"/></xs:sequence></xs:complexType>`);
    const r = check(s, `${'<n>'.repeat(600)}${'</n>'.repeat(600)}`);
    expect(r.valid).toBe(false);
    expect(r.errors[0]!.message).toMatch(/nested deeper than 500 elements/);
  });

  it('compiles once and validates many documents', () => {
    const c = compileXsd(list);
    expect(c.rootElements).toEqual(['{}l']);
    expect(c.targetNamespace).toBe('');
    expect(validateXml('<l><n>1</n></l>', c).valid).toBe(true);
    expect(validateXml('<l><n>x</n></l>', c).valid).toBe(false);
    expect(validateXml('<l><n>2</n></l>', c).valid).toBe(true);
  });
});

describe('the purchase order of the XML Schema primer', () => {
  const po = String.raw`<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <xsd:annotation>
    <xsd:documentation xml:lang="en">Purchase order schema for Example.com.</xsd:documentation>
  </xsd:annotation>
  <xsd:element name="purchaseOrder" type="PurchaseOrderType"/>
  <xsd:element name="comment" type="xsd:string"/>
  <xsd:complexType name="PurchaseOrderType">
    <xsd:sequence>
      <xsd:element name="shipTo" type="USAddress"/>
      <xsd:element name="billTo" type="USAddress"/>
      <xsd:element ref="comment" minOccurs="0"/>
      <xsd:element name="items" type="Items"/>
    </xsd:sequence>
    <xsd:attribute name="orderDate" type="xsd:date"/>
  </xsd:complexType>
  <xsd:complexType name="USAddress">
    <xsd:sequence>
      <xsd:element name="name" type="xsd:string"/>
      <xsd:element name="street" type="xsd:string"/>
      <xsd:element name="city" type="xsd:string"/>
      <xsd:element name="state" type="xsd:string"/>
      <xsd:element name="zip" type="xsd:decimal"/>
    </xsd:sequence>
    <xsd:attribute name="country" type="xsd:NMTOKEN" fixed="US"/>
  </xsd:complexType>
  <xsd:complexType name="Items">
    <xsd:sequence>
      <xsd:element name="item" minOccurs="0" maxOccurs="unbounded">
        <xsd:complexType>
          <xsd:sequence>
            <xsd:element name="productName" type="xsd:string"/>
            <xsd:element name="quantity">
              <xsd:simpleType>
                <xsd:restriction base="xsd:positiveInteger">
                  <xsd:maxExclusive value="100"/>
                </xsd:restriction>
              </xsd:simpleType>
            </xsd:element>
            <xsd:element name="USPrice" type="xsd:decimal"/>
            <xsd:element ref="comment" minOccurs="0"/>
            <xsd:element name="shipDate" type="xsd:date" minOccurs="0"/>
          </xsd:sequence>
          <xsd:attribute name="partNum" type="SKU" use="required"/>
        </xsd:complexType>
      </xsd:element>
    </xsd:sequence>
  </xsd:complexType>
  <!-- Stock Keeping Unit, a code for identifying products -->
  <xsd:simpleType name="SKU">
    <xsd:restriction base="xsd:string">
      <xsd:pattern value="\d{3}-[A-Z]{2}"/>
    </xsd:restriction>
  </xsd:simpleType>
</xsd:schema>`;
  const order = `<?xml version="1.0"?>
<purchaseOrder orderDate="1999-10-20">
  <shipTo country="US">
    <name>Alice Smith</name>
    <street>123 Maple Street</street>
    <city>Mill Valley</city>
    <state>CA</state>
    <zip>90952</zip>
  </shipTo>
  <billTo country="US">
    <name>Robert Smith</name>
    <street>8 Oak Avenue</street>
    <city>Old Town</city>
    <state>PA</state>
    <zip>95819</zip>
  </billTo>
  <comment>Hurry, my lawn is going wild</comment>
  <items>
    <item partNum="872-AA">
      <productName>Lawnmower</productName>
      <quantity>1</quantity>
      <USPrice>148.95</USPrice>
      <comment>Confirm this is electric</comment>
    </item>
    <item partNum="926-AA">
      <productName>Baby Monitor</productName>
      <quantity>1</quantity>
      <USPrice>39.98</USPrice>
      <shipDate>1999-05-21</shipDate>
    </item>
  </items>
</purchaseOrder>`;
  const compiled = compileXsd(po);
  const run = (xml: string): string => messages(validateXml(xml, compiled));

  it('accepts the order of the primer', () => {
    expect(run(order)).toBe('');
    expect(run(order.replace('<comment>Hurry, my lawn is going wild</comment>', ''))).toBe('');
    expect(run(order.replace(/<item [\s\S]*<\/item>/, ''))).toBe('');
  });

  it('refuses a quantity out of range, with the path of the item', () => {
    expect(run(order.replace('<quantity>1</quantity>\n      <USPrice>39.98', '<quantity>100</quantity>\n      <USPrice>39.98'))).toBe(
      "/purchaseOrder/items/item[2]/quantity: '100' is not less than 100",
    );
    expect(run(order.replace('<quantity>1</quantity>', '<quantity>0</quantity>'))).toBe("/purchaseOrder/items/item[1]/quantity: '0' is out of range for positiveInteger (1 or more)");
  });

  it('refuses a part number that does not match the pattern, and a missing one', () => {
    expect(run(order.replace('872-AA', '872-aa'))).toBe(String.raw`/purchaseOrder/items/item[1]/@partNum: '872-aa' does not match the pattern \d{3}-[A-Z]{2}`);
    expect(run(order.replace(' partNum="926-AA"', ''))).toBe("/purchaseOrder/items/item[2]: the attribute 'partNum' is required on <item>");
  });

  it('refuses a country other than the fixed one, and a date that is not one', () => {
    expect(run(order.replace('<billTo country="US">', '<billTo country="CA">'))).toBe("/purchaseOrder/billTo/@country: the attribute 'country' is fixed: 'US', not 'CA'");
    expect(run(order.replace('1999-10-20', '20 October 1999'))).toBe("/purchaseOrder/@orderDate: '20 October 1999' is not a valid date");
    expect(run(order.replace('1999-05-21', '1999-02-30'))).toBe("/purchaseOrder/items/item[2]/shipDate: '1999-02-30' is not a valid date");
  });

  it('refuses elements that are missing, out of order or unknown, with the line', () => {
    expect(run(order.replace(/<billTo[\s\S]*<\/billTo>/, ''))).toBe('/purchaseOrder/comment: <comment> is not expected here: expected <billTo>');
    const swapped = validateXml(order.replace('<state>CA</state>\n    <zip>90952</zip>', '<zip>90952</zip>\n    <state>CA</state>'), compiled);
    expect(swapped.errors).toEqual([{ path: '/purchaseOrder/shipTo/zip', message: '<zip> is not expected here: expected <state>', line: 7 }]);
    expect(run(order.replace('<items>', '<items><gift/>'))).toBe('/purchaseOrder/items/gift: <gift> is not expected here: expected <item>');
    expect(run(order.replace('<zip>95819</zip>', '<zip>95819</zip><phone>1</phone>'))).toBe('/purchaseOrder/billTo/phone: <phone> is not expected here: no more elements are allowed in <billTo>');
  });

  it('reports every problem of a document', () => {
    const broken = order.replace('<zip>90952</zip>', '<zip>CA 90952</zip>').replace('148.95', '$148.95').replace('<city>Old Town</city>', '');
    expect(run(broken).split('\n')).toEqual([
      "/purchaseOrder/shipTo/zip: 'CA 90952' is not a valid decimal",
      '/purchaseOrder/billTo/state: <state> is not expected here: expected <city>',
      "/purchaseOrder/items/item[1]/USPrice: '$148.95' is not a valid decimal",
    ]);
  });
});
