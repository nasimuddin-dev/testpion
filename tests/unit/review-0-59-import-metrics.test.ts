import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDocument, influxLines, jtlTime, metricsSink, parseMetricsOut, parsePrometheusText, readJtl, redactUrls, runLoadObserved, scrapeServerMetrics, splitUrlCredentials, type CollectionFolder, type LoadPoint, type LoadSnapshot, type SavedHttpRequest } from '../../packages/core/src/index.js';
import { decodeNumericRefs } from '../../packages/core/src/import/jmx-import.js';

/* ------------------------------------------------------------------ a JMeter plan (.jmx) */

const prop = (name: string, value: string) => `<stringProp name="${name}">${value}</stringProp>`;
const group = (name: string, props: string, inner = '', loops = '1') =>
  `<ThreadGroup testclass="ThreadGroup" testname="${name}" enabled="true"><elementProp name="ThreadGroup.main_controller" elementType="LoopController"><stringProp name="LoopController.loops">${loops}</stringProp></elementProp>${props}</ThreadGroup><hashTree>${inner}</hashTree>`;
const sampler = (name: string, method: string, path: string, inner = '', extra = '') =>
  `<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="${name}" enabled="true">${prop('HTTPSampler.domain', 'shop.test')}${prop('HTTPSampler.path', path)}${prop('HTTPSampler.method', method)}${extra}</HTTPSamplerProxy><hashTree>${inner}</hashTree>`;
const plan = (inner: string, variables = '') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3"><hashTree><TestPlan testclass="TestPlan" testname="Review" enabled="true"><elementProp name="TestPlan.user_defined_variables" elementType="Arguments"><collectionProp name="Arguments.arguments">${variables}</collectionProp></elementProp></TestPlan><hashTree>${inner}</hashTree></hashTree></jmeterTestPlan>`;
const variable = (name: string, value: string) => `<elementProp name="${name}" elementType="Argument">${prop('Argument.name', name)}${prop('Argument.value', value)}</elementProp>`;
const folder = (items: unknown[], name: string) => (items as CollectionFolder[]).find((n) => n.kind === 'folder' && n.name === name)!;
const request = (items: unknown[], name: string) => (items as SavedHttpRequest[]).find((n) => n.kind === 'http' && n.name === name)!;
const messages = (text: string) => importDocument(text).document.findings.map((f) => `${f.severity} | ${f.message}`);

describe('a JMeter plan: the numbers of a thread group', () => {
  it('a number written as a property or a variable is read as what the plan gives it, and the import says so', () => {
    const text = plan(
      group('Buyers', prop('ThreadGroup.num_threads', '${__P(threads,50)}') + prop('ThreadGroup.ramp_time', '${__P(ramp)}') + '<boolProp name="ThreadGroup.scheduler">true</boolProp>' + prop('ThreadGroup.duration', '${howLong}'), sampler('Home', 'GET', '/'), '${loops}'),
      variable('loops', '${__P(loops,10)}'),
    );
    const { document: d } = importDocument(text);
    // 50 users (the default of the property), a ramp-up of 1 (JMeter's __P without a default), 10 loops through the variable; the duration has no number
    expect(d.loadTests![0]!.data).toMatchObject({ vus: 50, rampUp: 1, iterations: 10, duration: 60 });
    expect(d.environments[0]!.variables).toEqual(expect.arrayContaining([{ key: 'threads', value: '50', enabled: true }, { key: 'loops', value: '10', enabled: true }]));
    const f = d.findings.filter((x) => x.code === 'VALUE_NEEDED').map((x) => `${x.field} | ${x.message}`);
    expect(f).toEqual(
      expect.arrayContaining([
        'vus | "Buyers": the number of users is ${__P(threads,50)} in the plan, not a number: the load test has 50, the value the plan gives it',
        'rampUp | "Buyers": the ramp-up is ${__P(ramp)} in the plan, not a number: the load test has 1, what JMeter uses when the property is not given',
        'iterations | "Buyers": the loop count is ${loops} in the plan, not a number: the load test has 10, the value the plan gives it',
        'duration | "Buyers": the duration is ${howLong} in the plan, not a number, and the plan gives it no value: the load test has no duration from the plan',
      ]),
    );
  });

  it('plain numbers say nothing', () => {
    const f = messages(plan(group('Buyers', prop('ThreadGroup.num_threads', '5'), sampler('Home', 'GET', '/'), '3')));
    expect(f.filter((m) => /not a number/.test(m))).toEqual([]);
  });

  it('a duration counts only when the thread group is scheduled: without it the loop count ends the test', () => {
    const off = importDocument(plan(group('G', prop('ThreadGroup.num_threads', '4') + '<boolProp name="ThreadGroup.scheduler">false</boolProp>' + prop('ThreadGroup.duration', '300'), sampler('Home', 'GET', '/'), '5'))).document.loadTests![0]!.data;
    expect(off).toMatchObject({ vus: 4, iterations: 5, duration: 60 });
    const on = importDocument(plan(group('G', prop('ThreadGroup.num_threads', '4') + '<boolProp name="ThreadGroup.scheduler">true</boolProp>' + prop('ThreadGroup.duration', '300'), sampler('Home', 'GET', '/'), '5'))).document.loadTests![0]!.data;
    expect(on).toMatchObject({ vus: 4, iterations: '', duration: 300 });
  });
});

describe('a JMeter plan: throughput timers', () => {
  const timed = (timer: string) => importDocument(plan(group('G', prop('ThreadGroup.num_threads', '2'), timer + sampler('Home', 'GET', '/')))).document;
  it('a Constant Throughput Timer names samples a minute, in a property with its name and value as children', () => {
    const d = timed('<ConstantThroughputTimer testclass="ConstantThroughputTimer" testname="Rate" enabled="true"><intProp name="calcMode">1</intProp><doubleProp><name>throughput</name><value>600.0</value><savedValue>0.0</savedValue></doubleProp></ConstantThroughputTimer><hashTree/>');
    expect(d.loadTests![0]!.data.rps).toBe(10);
  });
  it('a Precise Throughput Timer names samples in its period (an hour unless said)', () => {
    const precise = (period: string) => `<PreciseThroughputTimer testclass="PreciseThroughputTimer" testname="Rate" enabled="true"><doubleProp><name>throughput</name><value>7200.0</value><savedValue>0.0</savedValue></doubleProp>${period}</PreciseThroughputTimer><hashTree/>`;
    expect(timed(precise('<intProp name="throughputPeriod">3600</intProp>')).loadTests![0]!.data.rps).toBe(2);
    expect(timed(precise('<intProp name="throughputPeriod">60</intProp>')).loadTests![0]!.data.rps).toBe(120);
    expect(timed(precise('')).loadTests![0]!.data.rps).toBe(2);
  });
  it('a timer with no rate is named, not dropped', () => {
    const d = timed('<ConstantThroughputTimer testclass="ConstantThroughputTimer" testname="Rate" enabled="true"></ConstantThroughputTimer><hashTree/>');
    expect(d.loadTests![0]!.data.rps).toBe('');
    expect(d.findings.map((f) => f.message)).toContain('"Rate" (ConstantThroughputTimer, in G): the ConstantThroughputTimer (it names no rate) was not imported');
  });
});

describe('a JMeter plan: text', () => {
  it('characters written by number are read (the line breaks of a body), once', () => {
    expect(decodeNumericRefs('a&#xd;&#10;b &#60;&#38;&#x41; &amp;#10; <![CDATA[&#10;]]> &#0;')).toBe('a\r\nb &lt;&amp;A &amp;#10; <![CDATA[&#10;]]> &#0;');
    const body = '<boolProp name="HTTPSampler.postBodyRaw">true</boolProp><elementProp name="HTTPsampler.Arguments" elementType="Arguments"><collectionProp name="Arguments.arguments"><elementProp name="" elementType="HTTPArgument"><stringProp name="Argument.value">line one&#xd;&#10;line two &amp;#10; &#60;b&#62;</stringProp></elementProp></collectionProp></elementProp>';
    const d = importDocument(plan(group('G', '', sampler('Send', 'POST', '/send', '', body)))).document;
    expect(request(folder(d.collections[0]!.items, 'G').items, 'Send').request.body).toEqual({ type: 'text', content: 'line one\r\nline two &#10; <b>' });
  });

  it('a function inside a function stays as text and is named; an escaped comma is a comma of the argument', () => {
    const header = (name: string, value: string) => `<elementProp name="" elementType="Header">${prop('Header.name', name)}${prop('Header.value', value)}</elementProp>`;
    const headers = `<HeaderManager testclass="HeaderManager" testname="H" enabled="true"><collectionProp name="HeaderManager.headers">${header('X-User', '${__P(${envName}.user,bob)}')}${header('X-Sep', '${__P(sep,a\\,b)}')}${header('X-Host', '${__P(host2,${fallbackHost})}')}${header('X-Plain', 'a ${one} and ${two}')}${header('X-Open', '${never closed and ${three}')}</collectionProp></HeaderManager><hashTree/>`;
    const d = importDocument(plan(group('G', '', sampler('Home', 'GET', '/', headers)))).document;
    const got = Object.fromEntries(request(folder(d.collections[0]!.items, 'G').items, 'Home').request.headers.map((h) => [h.key, h.value]));
    expect(got).toEqual({ 'X-User': '${__P(${envName}.user,bob)}', 'X-Sep': '{{sep}}', 'X-Host': '{{host2}}', 'X-Plain': 'a {{one}} and {{two}}', 'X-Open': '${never closed and {{three}}' });
    expect(d.environments[0]!.variables).toEqual([{ key: 'sep', value: 'a,b', enabled: true }, { key: 'host2', value: '{{fallbackHost}}', enabled: true }]);
    expect(d.findings.filter((f) => f.code === 'TEMPLATE_TAG_UNSUPPORTED').map((f) => f.message)).toEqual(['${__P(${envName}.user,bob)} has a variable or function inside it, which has no equal here: it stays as text']);
  });
});

describe('a JMeter plan: assertions and extractors', () => {
  const assertion = (name: string, field: string) =>
    `<ResponseAssertion testclass="ResponseAssertion" testname="${name}" enabled="true"><collectionProp name="Asserion.test_strings"><stringProp name="1">/api/</stringProp></collectionProp>${prop('Assertion.test_field', field)}<intProp name="Assertion.test_type">2</intProp></ResponseAssertion><hashTree/>`;

  it('an assertion on what was sent (URL, request headers, request data) is a finding, never a check of the response body', () => {
    const d = importDocument(plan(group('G', '', sampler('Home', 'GET', '/', assertion('On URL', 'Assertion.sample_label') + assertion('On headers', 'Assertion.request_headers') + assertion('On data', 'Assertion.request_data') + assertion('On body', 'Assertion.response_data'))))).document;
    const home = request(folder(d.collections[0]!.items, 'G').items, 'Home');
    expect(home.testScript).toContain('tp.test("On body"');
    expect(home.testScript).not.toMatch(/On URL|On headers|On data/);
    expect(d.findings.filter((f) => f.severity === 'not-imported').map((f) => f.message)).toEqual([
      '"On URL" (ResponseAssertion, in G › Home): the assertion on the URL (/api/) was not imported',
      '"On headers" (ResponseAssertion, in G › Home): the assertion on the request\'s headers (/api/) was not imported',
      '"On data" (ResponseAssertion, in G › Home): the assertion on the request\'s data (/api/) was not imported',
    ]);
  });

  it('a regular expression extractor takes the match its number names', () => {
    const extractor = (name: string, n: string) => `<RegexExtractor testclass="RegexExtractor" testname="${name}" enabled="true">${prop('RegexExtractor.refname', name)}${prop('RegexExtractor.regex', 'id=(\\d+)')}${prop('RegexExtractor.template', '$1$')}${prop('RegexExtractor.default', 'none')}${prop('RegexExtractor.match_number', n)}</RegexExtractor><hashTree/>`;
    const d = importDocument(plan(group('G', '', sampler('Home', 'GET', '/', extractor('first', '1') + extractor('third', '3') + extractor('any', '0') + extractor('every', '-1'))))).document;
    const lines = request(folder(d.collections[0]!.items, 'G').items, 'Home').testScript!.split('\n');
    expect(lines[0]).toBe('{ const m = new RegExp("id=(\\\\d+)").exec(tp.response.text()); tp.variables.set("first", m ? m[1] : "none"); }');
    expect(lines[1]).toBe('{ const all = [...tp.response.text().matchAll(new RegExp("id=(\\\\d+)", \'g\'))]; const m = all[2]; tp.variables.set("third", m ? m[1] : "none"); }');
    expect(lines[2]).toContain('const m = all[Math.floor(Math.random() * all.length)];');
    expect(lines[3]).toContain('.exec(tp.response.text()); tp.variables.set("every"');
    expect(d.findings.filter((f) => f.code === 'JMETER_LOGIC').map((f) => f.message)).toEqual(['"every" (RegexExtractor, in G › Home): its match number is -1 (every match, as every_1, every_2 …); here "every" is the first match only']);
    // the lines do what they say
    const run = (line: string, body: string) => {
      const set: Record<string, string> = {};
      new Function('tp', line)({ response: { text: () => body }, variables: { set: (k: string, v: string) => void (set[k] = v) } });
      return set;
    };
    expect(run(lines[1]!, 'id=1 id=2 id=3 id=4')).toEqual({ third: '3' });
    expect(run(lines[1]!, 'id=1')).toEqual({ third: 'none' });
    expect(['1', '2']).toContain(run(lines[2]!, 'id=1 id=2').any);
    expect(run(lines[2]!, 'nothing')).toEqual({ any: 'none' });
  });
});

/* ------------------------------------------------------------------ a JMeter results file (.jtl) */

describe('a JMeter results file: times and nested samples', () => {
  let dir: string;
  const T0 = Date.UTC(2026, 10, 2, 9, 0, 0);
  const HEADER = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';
  const row = (ts: string | number, elapsed = 100) => `${ts},${elapsed},Home,200,OK,G 1-1,text,true,,10,10,1,1,http://x,90,0,0`;
  beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), 'tp-jtl-review-'))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, lines: string[]) => {
    writeFileSync(join(dir, name), lines.join('\n') + '\n');
    return join(dir, name);
  };

  it('a row with no time is left out and counted: the test does not start in 1970', async () => {
    const r = await readJtl(file('empty-time.jtl', [HEADER, row(T0), row(''), row(T0 + 1500), row(0)]));
    expect(r).toMatchObject({ samples: 2, skipped: 2, startedAt: new Date(T0).toISOString(), notes: ['2 rows were left out: the time could not be read (an empty timeStamp)'] });
    expect(r.snapshot.series).toHaveLength(2);
    expect(r.snapshot.elapsedSec).toBeCloseTo(1.6, 1);
    // a file read whole says nothing
    expect((await readJtl(file('whole.jtl', [HEADER, row(T0)]))).skipped).toBeUndefined();
  });

  it('samples years apart are put in their buckets without a walk over every second between them', async () => {
    const t0 = performance.now();
    const r = await readJtl(file('years.jtl', [HEADER, row(1000), row(T0)]));
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(r.samples).toBe(2);
    expect(r.snapshot.series).toHaveLength(600);
    expect(r.startedAt).toBe(new Date(1000).toISOString());
  });

  it('times written as dates are read', async () => {
    expect(jtlTime('1700000000000')).toBe(1700000000000);
    expect(jtlTime('2026/11/30 10:15:02.123')).toBe(new Date(2026, 10, 30, 10, 15, 2, 123).getTime());
    expect(jtlTime('2026-11-30 10:15:02')).toBe(new Date(2026, 10, 30, 10, 15, 2).getTime());
    expect(jtlTime('2026-11-30T10:15:02,5')).toBe(new Date(2026, 10, 30, 10, 15, 2, 500).getTime());
    expect(jtlTime('2026-11-30 10:15:02.123+0100')).toBe(Date.UTC(2026, 10, 30, 9, 15, 2, 123));
    expect(jtlTime('2026-11-30T10:15:02Z')).toBe(Date.UTC(2026, 10, 30, 10, 15, 2));
    expect(jtlTime('')).toBeNaN();
    expect(jtlTime('half past ten')).toBeNaN();
    const r = await readJtl(file('dates.jtl', [HEADER, row('2026/11/30 10:15:02.123'), row('2026/11/30 10:15:03.123', 300)]));
    expect(r).toMatchObject({ samples: 2, startedAt: new Date(2026, 10, 30, 10, 15, 2, 123).toISOString() });
    expect(r.snapshot.series).toHaveLength(2);
    expect(r.snapshot.elapsedSec).toBeCloseTo(1.3, 1);
  });

  it('when no time can be read the reason says so, with one of them', async () => {
    await expect(readJtl(file('words.jtl', [HEADER, row('half past ten'), row('a bit later')]))).rejects.toThrow('The times of the samples could not be read (the first is "half past ten")');
    await expect(readJtl(file('blank.jtl', [HEADER, row('')]))).rejects.toThrow(/could not be read \(the timeStamp is empty\)/);
  });

  it('XML: a sample inside a sample (a redirect, an embedded resource) is part of its parent', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testResults version="1.2">
<httpSample t="300" lt="100" ts="${T0}" s="true" lb="Home" rc="200" rm="OK" tn="G 1-1" by="900" na="2">
  <httpSample t="100" lt="50" ts="${T0}" s="true" lb="Home-0" rc="302" rm="Found" tn="G 1-1" by="100" na="2"/>
  <httpSample t="200" lt="50" ts="${T0 + 100}" s="true" lb="Home-1" rc="200" rm="OK" tn="G 1-1" by="800" na="2">
    <responseHeader class="java.lang.String">x</responseHeader>
  </httpSample>
  <samplerData class="java.lang.String">GET /</samplerData>
</httpSample>
<sample t="50" ts="${T0 + 400}" s="true" lb="Group" rc="200" rm="OK" tn="G 1-1" by="1" na="2"><httpSample t="20" ts="${T0 + 400}" s="false" lb="Inner" rc="500" rm="E" tn="G 1-1" by="1" na="2"/></sample>
<httpSample t="80" lt="70" ts="${T0 + 500}" s="false" lb="Pay" rc="500" rm="Server Error" tn="G 1-2" by="100" na="2"/>
</testResults>
`;
    writeFileSync(join(dir, 'nested.xml'), xml);
    const r = await readJtl(join(dir, 'nested.xml'));
    expect(r).toMatchObject({ samples: 3, format: 'xml' });
    expect(r.snapshot.perRequest!.map((p) => [p.name, p.requests, p.errors])).toEqual([['Home', 1, 0], ['Group', 1, 0], ['Pay', 1, 1]]);
    expect(r.snapshot.statusCodes).toEqual({ '200': 2, '500': 1 });
  });
});

/* ------------------------------------------------------------------ live metrics out, the server's numbers */

const POINT: LoadPoint = { at: 1_800_000_000_000, rps: 120, errorsPerSec: 2, p95Ms: 34.5, users: 10, requestsTotal: 600, errorsTotal: 7 };
const FIELDS = 'rps=120,errors_per_second=2,p95_ms=34.5,users=10i,requests_total=600i,errors_total=7i 1800000000000000000';
const snapAt = (t: number, requests: number): LoadSnapshot => ({ series: [{ t, rps: 10, p95: 20, errors: 0, vus: 2 }], requests, errors: 0, activeVUs: 2 }) as unknown as LoadSnapshot;

describe('an address with a user and a password', () => {
  const SECRET = 'http://ops:s3cr3t%40pw@metrics.test:8086/api/v2/write?org=me&token=tok-123';

  it('the user and password become a Basic authorization; the address sent has neither', () => {
    expect(splitUrlCredentials(SECRET)).toMatchObject({ url: 'http://metrics.test:8086/api/v2/write?org=me&token=tok-123', authorization: `Basic ${Buffer.from('ops:s3cr3t@pw').toString('base64')}` });
    expect(splitUrlCredentials('http://metrics.test/write')).toEqual({ url: 'http://metrics.test/write', secrets: [] });
  });

  it('a text is shown without the user, password and query of an address in it', () => {
    expect(redactUrls(`Request cannot be constructed from a URL that includes credentials: ${SECRET}`)).toBe('Request cannot be constructed from a URL that includes credentials: http://metrics.test:8086/api/v2/write');
    expect(redactUrls('connect ECONNREFUSED 127.0.0.1:1')).toBe('connect ECONNREFUSED 127.0.0.1:1');
    expect(redactUrls('bad password s3cr3t@pw given', ['s3cr3t@pw'])).toBe('bad password *** given');
  });

  it('the sink sends them as a header (one given wins), and a failure never keeps the address', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const ok = (async (url: string, init: RequestInit) => (calls.push({ url: String(url), headers: init.headers as Record<string, string> }), new Response(null, { status: 204 }))) as unknown as typeof fetch;
    const sink = metricsSink(parseMetricsOut(`influxdb:${SECRET}`), { fetchFn: ok });
    sink.push(snapAt(1, 10));
    expect(await sink.close()).toEqual({ kind: 'influxdb', to: 'http://metrics.test:8086/api/v2/write', sent: 1, failed: 0 });
    expect(calls[0]!.url).toBe('http://metrics.test:8086/api/v2/write?org=me&token=tok-123');
    expect(calls[0]!.headers.authorization).toBe(`Basic ${Buffer.from('ops:s3cr3t@pw').toString('base64')}`);
    const own = metricsSink(parseMetricsOut(`influxdb:${SECRET}`), { fetchFn: ok, headers: { Authorization: 'Token abc' } });
    own.push(snapAt(1, 10));
    await own.close();
    expect(calls[1]!.headers).toMatchObject({ Authorization: 'Token abc' });
    expect(calls[1]!.headers.authorization).toBeUndefined();
    // a reason that quotes the address (as fetch does for one with a user in it)
    const failing = (async (url: string) => {
      throw new TypeError(`Request cannot be constructed from a URL that includes credentials: ${SECRET} (asked ${url}, password s3cr3t@pw)`);
    }) as unknown as typeof fetch;
    const bad = metricsSink(parseMetricsOut(`influxdb:${SECRET}`), { fetchFn: failing });
    bad.push(snapAt(1, 10));
    const stats = await bad.close();
    expect(stats).toMatchObject({ sent: 0, failed: 1 });
    expect(stats.error).toContain('http://metrics.test:8086/api/v2/write');
    expect(JSON.stringify(stats)).not.toMatch(/s3cr3t|tok-123|ops:/);
  });

  it('really sent: a store behind Basic authorization takes the points', async () => {
    const seen: Array<{ url: string; auth?: string }> = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url ?? '', auth: req.headers.authorization });
      req.resume();
      res.writeHead(204).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const sink = metricsSink(parseMetricsOut(`influxdb:http://ops:pw123@127.0.0.1:${(server.address() as AddressInfo).port}/write?db=load`));
      sink.push(snapAt(1, 10));
      const stats = await sink.close();
      expect(stats).toMatchObject({ sent: 1, failed: 0 });
      expect(stats.error).toBeUndefined();
      expect(seen).toEqual([{ url: '/write?db=load', auth: `Basic ${Buffer.from('ops:pw123').toString('base64')}` }]);
    } finally {
      await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
    }
  });

  it('the server\'s numbers are read the same way, and a failure never keeps the address', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const ok = (async (url: string, init: RequestInit) => (calls.push({ url: String(url), headers: init.headers as Record<string, string> }), new Response('up 1\n', { status: 200 }))) as unknown as typeof fetch;
    const r = await scrapeServerMetrics({ url: 'http://ops:s3cr3t@server.test:9100/metrics?token=tok-123', metrics: ['up'], everyMs: 60_000, fetchFn: ok }).stop();
    expect(r).toMatchObject({ from: 'http://server.test:9100/metrics', series: [{ name: 'up' }] });
    expect(calls[0]!.url).toBe('http://server.test:9100/metrics?token=tok-123');
    expect(calls[0]!.headers.authorization).toBe(`Basic ${Buffer.from('ops:s3cr3t').toString('base64')}`);
    const failing = (async () => {
      throw new TypeError('Request cannot be constructed from a URL that includes credentials: http://ops:s3cr3t@server.test:9100/metrics?token=tok-123');
    }) as unknown as typeof fetch;
    const bad = await scrapeServerMetrics({ url: 'http://ops:s3cr3t@server.test:9100/metrics?token=tok-123', everyMs: 60_000, fetchFn: failing }).stop();
    expect(bad.failed).toBeGreaterThanOrEqual(1);
    expect(bad.error).toBe('Request cannot be constructed from a URL that includes credentials: http://server.test:9100/metrics');
  });
});

describe('InfluxDB tags', () => {
  it('a line break is a space, written as one; a backslash at the end cannot take the separator with it', () => {
    expect(influxLines([POINT], { test: 'Shop\ncheckout\r\nnight' })).toBe(`testpion_load,test=Shop\\ checkout\\ night ${FIELDS}`);
    expect(influxLines([POINT], { a: 'C:\\load\\', b: 'x' })).toBe(`testpion_load,a=C:\\load,b=x ${FIELDS}`);
    // a value that is only backslashes has nothing left: the tag is left out, the line stays whole
    expect(influxLines([POINT], { a: '\\\\', b: 'x' })).toBe(`testpion_load,b=x ${FIELDS}`);
    expect(influxLines([POINT], {})).toBe(`testpion_load ${FIELDS}`);
  });
});

describe('a Prometheus page with exemplars', () => {
  it('the exemplar after the value is not the value, and its labels are not the sample\'s', () => {
    expect(parsePrometheusText('foo_bucket{le="1"} 5 # {trace_id="abc"} 0.67 1700000000.0\nfoo_count 9 # {trace_id="x"} 1\nbar{path="/a # {b}"} 3\nbaz 4 1700000000000\n')).toEqual([
      { name: 'foo_bucket', labels: { le: '1' }, value: 5 },
      { name: 'foo_count', labels: {}, value: 9 },
      { name: 'bar', labels: { path: '/a # {b}' }, value: 3 },
      { name: 'baz', labels: {}, value: 4 },
    ]);
  });
});

describe('a load test with live metrics out', () => {
  let server: Server;
  let base: string;
  const lines: string[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/hit') return res.writeHead(200).end('ok');
        lines.push(...Buffer.concat(chunks).toString().split('\n'));
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));

  it('the last second goes out too: the totals the store has are the totals of the test', async () => {
    const snap = await runLoadObserved({ target: { kind: 'http', request: { method: 'GET', url: `${base}/hit` } }, virtualUsers: 2, durationSec: 3, thinkTimeMs: 20 }, {}, { workers: 1 }, { metricsOut: `influxdb:${base}/write?db=load` });
    expect(snap.metricsOut).toMatchObject({ failed: 0 });
    expect(snap.metricsOut!.sent).toBe(lines.length);
    const totals = lines.map((l) => Number(/requests_total=(\d+)i/.exec(l)![1]));
    expect(totals[totals.length - 1]).toBe(snap.requests);
  }, 20_000);
});
