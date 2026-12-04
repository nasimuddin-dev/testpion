// The rest of what the review of 0.59.0 found: each case failed before its fix.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { applyAuth, clearTokenCache, importDocument, Redactor, type AuthConfig } from '../../packages/core/src/index.js';
import { stepWaits } from '../../packages/core/src/runner/load-keys.js';
import { dbRecords } from '../../packages/core/src/runner/db-datasets.js';

let server: Server;
let base: string;
let elsewhere = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/token') return void res.writeHead(307, { location: '/elsewhere?secret=1' }).end();
    elsewhere++;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"access_token":"t","token_type":"Bearer","expires_in":60}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));

describe('the token address of OAuth 2.0', () => {
  it('a redirect is not followed: the secret goes only where it was told to', async () => {
    clearTokenCache();
    const auth: AuthConfig = { type: 'oauth2', grantType: 'client_credentials', tokenUrl: `${base}/token`, clientId: 'cid', clientSecret: 'sec' } as AuthConfig;
    const said = await applyAuth(auth, { headers: {}, url: `${base}/api`, method: 'GET', redactor: new Redactor() } as never).then(
      () => 'no error',
      (e: Error) => e.message,
    );
    expect(said).toMatch(/answered with a redirect \(307 to 127\.0\.0\.1:\d+\)/);
    expect(said).not.toMatch(/secret=1/);
    expect(elsewhere).toBe(0);
  });
});

describe("a step's waits under load", () => {
  it('waiting for the others at a together step ends with the test', async () => {
    const end = performance.now() + 150;
    const wait = stepWaits(1, () => end);
    const t0 = performance.now();
    await wait('s', { together: 5, withinMs: 60_000 } as never);
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("a step's own rate does not queue past the end of the test", async () => {
    const end = performance.now() + 150;
    const wait = stepWaits(1, () => end);
    const t0 = performance.now();
    await Promise.all(Array.from({ length: 5 }, () => wait('s', { rate: 0.1 } as never)));
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe('a database dataset', () => {
  it('a connection URL that names another host after its ? is refused', async () => {
    const read = async () => {
      for await (const _ of dbRecords('postgres://u:p@db.example.com/app?host=10.0.0.5', 'select 1')) void _;
    };
    await expect(read()).rejects.toThrow(/sets host after its \?/);
  });
});

describe('a JMeter plan', () => {
  const prop = (name: string, value: string) => `<stringProp name="${name}">${value}</stringProp>`;
  const plan = (underSampler: string, inGroup = '') =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3"><hashTree><TestPlan testclass="TestPlan" testname="More" enabled="true"></TestPlan><hashTree>` +
    `<ThreadGroup testclass="ThreadGroup" testname="Users" enabled="true"><elementProp name="ThreadGroup.main_controller" elementType="LoopController">${prop('LoopController.loops', '1')}</elementProp>${prop('ThreadGroup.num_threads', '10')}${prop('ThreadGroup.ramp_time', '1')}</ThreadGroup><hashTree>` +
    `<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="Get" enabled="true">${prop('HTTPSampler.domain', 'shop.test')}${prop('HTTPSampler.path', '/a')}${prop('HTTPSampler.method', 'GET')}</HTTPSamplerProxy><hashTree>${underSampler}</hashTree>${inGroup}` +
    `</hashTree></hashTree></hashTree></jmeterTestPlan>`;
  const findings = (text: string) => importDocument(text).document.findings.map((f) => f.message);

  it('a throughput timer for each thread says that its rate is now for the whole test', () => {
    const timer = `<ConstantThroughputTimer testclass="ConstantThroughputTimer" testname="Rate" enabled="true"><intProp name="calcMode">0</intProp><doubleProp><name>throughput</name><value>600.0</value></doubleProp></ConstantThroughputTimer><hashTree/>`;
    expect(findings(plan('', timer)).some((m) => /sets its rate for each thread; here 10 requests a second is the limit of the whole load test/.test(m))).toBe(true);
    const shared = timer.replace('>0</intProp>', '>1</intProp>');
    expect(findings(plan('', shared)).some((m) => /for each thread/.test(m))).toBe(false);
  });

  it("a Boundary Extractor's match number is carried", () => {
    const extractor = (n: string) =>
      `<BoundaryExtractor testclass="BoundaryExtractor" testname="Second" enabled="true">${prop('BoundaryExtractor.refname', 'id')}${prop('BoundaryExtractor.lboundary', '[')}${prop('BoundaryExtractor.rboundary', ']')}${prop('BoundaryExtractor.match_number', n)}${prop('BoundaryExtractor.default', 'none')}</BoundaryExtractor><hashTree/>`;
    const script = JSON.stringify(importDocument(plan(extractor('2'))).document);
    expect(script).toMatch(/n < 2/);
    expect(findings(plan(extractor('2'))).some((m) => /match number/.test(m))).toBe(false);
    expect(findings(plan(extractor('0'))).some((m) => /its match number is 0; here the first match is taken/.test(m))).toBe(true);
  });
});
