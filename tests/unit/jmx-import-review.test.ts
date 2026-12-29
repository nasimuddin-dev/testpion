import { describe, expect, it } from 'vitest';
import { importDocument, runScript, type SavedHttpRequest, type CollectionFolder } from '../../packages/core/src/index.js';

/** Faults found in the review of import/jmx-import.ts on 2026-12-29: what is generated is run, not only read. */
const plan = (inner: string, sampler = '', group = '') => `<?xml version="1.0"?>
<jmeterTestPlan version="1.2"><hashTree><TestPlan testname="P" enabled="true"/><hashTree>
<ThreadGroup testname="G" enabled="true"><stringProp name="ThreadGroup.num_threads">1</stringProp></ThreadGroup><hashTree>${group}
<HTTPSamplerProxy testname="R" enabled="true"><stringProp name="HTTPSampler.domain">api.test</stringProp><stringProp name="HTTPSampler.path">/x</stringProp>${sampler}</HTTPSamplerProxy><hashTree>${inner}</hashTree>
</hashTree></hashTree></hashTree></jmeterTestPlan>`;
const read = (text: string) => {
  const { document: d } = importDocument(text);
  const r = (d.collections[0]!.items[0] as CollectionFolder).items[0] as SavedHttpRequest;
  return { d, r, findings: d.findings.filter((f) => f.severity !== 'info').map((f) => f.message) };
};
const assertion = (field: string, type: number, ...patterns: string[]) =>
  `<ResponseAssertion testname="A" enabled="true"><collectionProp name="Asserion.test_strings">${patterns.map((p, i) => `<stringProp name="${i}">${p}</stringProp>`).join('')}</collectionProp><stringProp name="Assertion.test_field">Assertion.${field}</stringProp><intProp name="Assertion.test_type">${type}</intProp></ResponseAssertion><hashTree/>`;
const regex = (pattern: string, headers = 'false', more = '') =>
  `<RegexExtractor testname="E" enabled="true"><stringProp name="RegexExtractor.useHeaders">${headers}</stringProp><stringProp name="RegexExtractor.refname">got</stringProp><stringProp name="RegexExtractor.regex">${pattern}</stringProp><stringProp name="RegexExtractor.template">$1$</stringProp><stringProp name="RegexExtractor.default">none</stringProp>${more}</RegexExtractor><hashTree/>`;
const run = async (script: string | undefined, body: string, variables: Record<string, string> = {}) => {
  const out = await runScript(script!, { variables, response: { status: 200, statusText: 'OK', headers: [['Location', 'https://api.test/orders/42'], ['X-Kind', 'pets']], body } } as never);
  expect(out.error).toBeUndefined();
  return { passed: out.tests.map((t) => t.passed), vars: out.vars as Record<string, string> };
};

describe('assertions', () => {
  it('reads the headers', async () => {
    const { r } = read(plan(assertion('response_headers', 2, 'X-Kind: pets') + assertion('response_headers', 2, 'X-Kind: cats')));
    expect((await run(r.testScript, '')).passed).toEqual([true, false]);
  });

  it.each([
    // not + substring: none of the texts may be there
    [20, 'one', false],
    [20, 'none', true],
    [20, 'one two', false],
    // not + or: one of them must be missing
    [52, 'one', true],
    [52, 'one two', false],
    // together, and one of several
    [16, 'one', false],
    [48, 'one', true],
    [12, 'one', false],
  ])('type %i with the texts "one" and "two" on "%s" → %s', async (type, body, passed) => {
    const { r } = read(plan(assertion('response_data', type, type === 20 && body === 'none' ? 'x1' : 'one', type === 20 && body === 'none' ? 'x2' : 'two')));
    expect((await run(r.testScript, body)).passed).toEqual([passed]);
  });

  it('fills in variables, and takes the flags at the start of a pattern', async () => {
    const { r } = read(plan(assertion('response_data', 16, 'Hello ${who}') + assertion('response_data', 2, '(?i)hello ${who}') + assertion('response_data', 1, '(?i)hello.*')));
    expect((await run(r.testScript, 'Hello Ada', { who: 'Ada' })).passed).toEqual([true, true, true]);
    expect((await run(r.testScript, 'Hello Bob', { who: 'Ada' })).passed).toEqual([false, false, true]);
  });

  it('names a pattern JavaScript cannot read instead of writing a script that fails', () => {
    const { r, findings } = read(plan(assertion('response_data', 2, 'a++b') + regex('(?&gt;x)y')));
    expect(r.testScript).toBeUndefined();
    expect(findings).toHaveLength(2);
  });

  it('expects null, and keeps a text of digits a text', () => {
    const json = (value: string, isNull = 'false') => `<JSONPathAssertion testname="J" enabled="true"><stringProp name="JSON_PATH">$.a</stringProp><stringProp name="EXPECTED_VALUE">${value}</stringProp><boolProp name="JSONVALIDATION">true</boolProp><boolProp name="EXPECT_NULL">${isNull}</boolProp></JSONPathAssertion><hashTree/>`;
    const { r } = read(plan(json('', 'true') + json('007') + json('7')));
    expect(r.assertions!.map((c) => (c as { expected?: unknown }).expected)).toEqual([null, '007', 7]);
  });
});

describe('extractors', () => {
  it('reads a header, the status, and every nth match', async () => {
    expect((await run(read(plan(regex('Location: .*/(\\d+)', 'true'))).r.testScript, '')).vars.got).toBe('42');
    expect((await run(read(plan(regex('(\\d)00', 'code'))).r.testScript, '')).vars.got).toBe('2');
    expect((await run(read(plan(regex('(?i)ID=(\\d)', 'false', '<stringProp name="RegexExtractor.match_number">2</stringProp>'))).r.testScript, 'id=1 id=2')).vars.got).toBe('2');
  });
  it('names one that reads what was sent', () => expect(read(plan(regex('(.*)', 'URL'))).findings).toHaveLength(1));
  it('takes names written with blanks between them', async () => {
    const x = '<JSONPostProcessor testname="J" enabled="true"><stringProp name="JSONPostProcessor.referenceNames">a; b</stringProp><stringProp name="JSONPostProcessor.jsonPathExprs">$.a; $.b</stringProp></JSONPostProcessor><hashTree/>';
    expect((await run(read(plan(x)).r.testScript, '{"a":1,"b":2}')).vars).toMatchObject({ a: '1', b: '2' });
  });
});

describe('requests and rates', () => {
  it('keeps the case of a variable that is the protocol', () => expect(read(plan('', '<stringProp name="HTTPSampler.protocol">${PROTO}</stringProp>')).r.request.url).toBe('{{PROTO}}://api.test/x'));

  it('does not encode twice what the plan holds encoded', () => {
    const arg = (name: string, value: string, encode: string) => `<elementProp name="${name}" elementType="HTTPArgument"><boolProp name="HTTPArgument.always_encode">${encode}</boolProp><stringProp name="Argument.name">${name}</stringProp><stringProp name="Argument.value">${value}</stringProp></elementProp>`;
    const { r } = read(plan('', `<elementProp name="HTTPsampler.Arguments" elementType="Arguments"><collectionProp name="Arguments.arguments">${arg('a', 'x%20y%2Fz', 'false')}${arg('b', 'x%20y', 'true')}${arg('c', '100%', 'false')}</collectionProp></elementProp>`));
    expect(r.request.params!.map((p) => p.value)).toEqual(['x y/z', 'x%20y', '100%']);
    const form = read(plan('', `<stringProp name="HTTPSampler.method">POST</stringProp><boolProp name="HTTPSampler.DO_MULTIPART_POST">true</boolProp><elementProp name="HTTPsampler.Arguments" elementType="Arguments"><collectionProp name="Arguments.arguments">${arg('a', '1+1%20', 'false')}</collectionProp></elementProp>`)).r;
    expect((form.request.body as { fields: Array<{ value: string }> }).fields[0]!.value).toBe('1+1%20');
  });

  it('reports no missing rate for a timer whose rate was taken', () => {
    const timer = (rate: string) => `<ConstantThroughputTimer testname="T" enabled="true"><intProp name="calcMode">1</intProp><stringProp name="throughput">${rate}</stringProp></ConstantThroughputTimer><hashTree/>`;
    const some = read(plan('', '', timer('120')));
    expect(some.d.loadTests![0]!.data.rps).toBe(2);
    expect(some.findings).toEqual([]);
    expect(read(plan('', '', timer('0'))).findings.join()).toContain('it names no rate');
  });
});
