// The `xml-schema` check: an XML body against an XML Schema, inline or from a file of the workspace.
import { describe, expect, it } from 'vitest';
import { runChecks, type CheckContext } from '../../packages/core/src/index.js';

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

  it('fails with a reason, not an exception, for a missing or broken schema and a cut body', async () => {
    expect((await one({ type: 'xml-schema' }, ctx(GOOD))).message).toMatch(/needs schema: the XSD text, or schemaFile/);
    const broken = await one({ type: 'xml-schema', schema: '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="a" type="Nope"/></xs:schema>' }, ctx('<a/>'));
    expect(broken.passed).toBe(false);
    expect(broken.message).toMatch(/Nope/);
    const cut = await one({ type: 'xml-schema', schema: ORDER }, ctx(GOOD, { bodyTruncated: true, bodyBytes: 9000000 }));
    expect(cut.message).toMatch(/9000000 bytes\) is larger than the kept preview/);
  });
});
