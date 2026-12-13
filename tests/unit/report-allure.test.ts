// The Allure report: the files of an allure-results directory for a run.
import { describe, expect, it } from 'vitest';
import { allureExecutor, allureResults, type AllureFile } from '../../packages/core/src/report/allure.js';
import type { CheckResult, RunSummary, TestResult } from '../../packages/core/src/model/types.js';

const T0 = Date.UTC(2026, 11, 5, 9, 0, 0);

const summary = (over: Partial<RunSummary> = {}): RunSummary => ({
  runId: 'run-1',
  name: 'Shop API',
  startedAt: new Date(T0).toISOString(),
  finishedAt: new Date(T0 + 5000).toISOString(),
  durationMs: 5000,
  total: 4,
  passed: 1,
  failed: 1,
  skipped: 1,
  errors: 1,
  latency: { count: 0, min: 0, max: 0, mean: 0, p50: 0, p90: 0, p95: 0, p99: 0 },
  tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  costUsd: 0,
  cancelled: false,
  environment: 'staging',
  scores: {},
  reproducibility: {},
  ...over,
});

const check = (name: string, passed: boolean, message: string): CheckResult => ({ type: 'status', name, passed, source: 'deterministic', message });

const result = (over: Partial<TestResult>): TestResult => ({
  id: 't',
  name: 'test',
  type: 'http',
  status: 'passed',
  startedAt: new Date(T0).toISOString(),
  durationMs: 120,
  attempts: 1,
  checks: [],
  ...over,
});

const ids = () => {
  let n = 0;
  return () => `id-${++n}`;
};
const opts = () => ({ uuid: ids(), now: () => T0, version: '9.9.9', host: 'build-7', env: {} });

const parse = (files: AllureFile[], name: string) => JSON.parse(files.find((f) => f.name === name)!.content);
const label = (r: { labels: Array<{ name: string; value: string }> }, name: string) => r.labels.filter((l) => l.name === name).map((l) => l.value);

const four: TestResult[] = [
  result({
    id: 'a',
    name: 'Orders / List orders',
    tags: ['smoke', 'orders'],
    input: 'GET https://shop.test/orders',
    output: '{"orders":[],"token":"***"}',
    checks: [check('status is 200', true, 'status 200')],
  }),
  result({
    id: 'b',
    name: 'Orders / Refunds / Refund an order',
    status: 'failed',
    startedAt: new Date(T0 + 1000).toISOString(),
    durationMs: 300,
    input: 'POST https://shop.test/refunds',
    output: 'not found',
    checks: [check('status is 201', false, 'expected 201, got 404'), check('has an id', true, 'ok')],
  }),
  result({
    id: 'c',
    name: 'Health',
    status: 'error',
    startedAt: new Date(T0 + 2000).toISOString(),
    error: {
      kind: 'NetworkError',
      message: 'connect ECONNREFUSED 127.0.0.1:1',
      what: 'connect ECONNREFUSED 127.0.0.1:1',
      why: 'The server did not answer.',
      suggestions: ['Check that the server runs.'],
    } as TestResult['error'],
  }),
  result({ id: 'd', name: 'Orders / Delete order', status: 'skipped', startedAt: new Date(T0 + 3000).toISOString(), durationMs: 0, metadata: { reason: 'depends on a failed step' } }),
];

describe('the Allure report', () => {
  it('writes one result per test, one container per suite and the three overview files', async () => {
    const { files } = await allureResults(summary({ origin: { kind: 'collection', collectionId: 'c1' } }), four, opts());
    expect(files.map((f) => f.name)).toEqual([
      'id-2-attachment.txt',
      'id-3-attachment.json',
      'id-1-result.json',
      'id-5-attachment.txt',
      'id-6-attachment.txt',
      'id-4-result.json',
      'id-7-result.json',
      'id-8-result.json',
      'id-9-container.json',
      'id-10-container.json',
      'id-11-container.json',
      'environment.properties',
      'executor.json',
      'categories.json',
    ]);
  });

  it('a passed test: labels from the collection and folders, tags, the request and response attached', async () => {
    const { files } = await allureResults(summary({ origin: { kind: 'collection', collectionId: 'c1' } }), four, opts());
    const r = parse(files, 'id-1-result.json');
    expect(r).toMatchObject({ uuid: 'id-1', name: 'List orders', fullName: 'Shop API / Orders / List orders', status: 'passed', stage: 'finished', start: T0, stop: T0 + 120 });
    expect(r.statusDetails).toBeUndefined();
    expect(label(r, 'parentSuite')).toEqual(['Shop API']);
    expect(label(r, 'suite')).toEqual(['Orders']);
    expect(label(r, 'subSuite')).toEqual([]);
    expect(label(r, 'tag')).toEqual(['smoke', 'orders']);
    expect(label(r, 'framework')).toEqual(['testpion']);
    expect(label(r, 'language')).toEqual(['yaml']);
    expect(label(r, 'host')).toEqual(['build-7']);
    expect(label(r, 'thread')).toEqual(['main']);
    expect(r.attachments).toEqual([
      { name: 'Request', source: 'id-2-attachment.txt', type: 'text/plain' },
      { name: 'Response', source: 'id-3-attachment.json', type: 'application/json' },
    ]);
    // the attachment is what the result holds, as it is (already redacted by the runner)
    expect(files.find((f) => f.name === 'id-3-attachment.json')!.content).toBe('{"orders":[],"token":"***"}');
    expect(r.steps).toEqual([
      { name: 'status is 200', status: 'passed', stage: 'finished', start: T0 + 120, stop: T0 + 120, statusDetails: { message: 'status 200' }, steps: [], attachments: [], parameters: [] },
    ]);
  });

  it('a failed check is failed, an error of the request is broken, a skipped test says why', async () => {
    const { files } = await allureResults(summary({ origin: { kind: 'collection', collectionId: 'c1' } }), four, opts());
    const failed = parse(files, 'id-4-result.json');
    expect(failed.status).toBe('failed');
    expect(failed.statusDetails.message).toBe('status is 201: expected 201, got 404');
    expect(failed.statusDetails.trace).toContain('[deterministic] status is 201: expected 201, got 404');
    expect(failed.steps.map((s: { status: string }) => s.status)).toEqual(['failed', 'passed']);
    expect(label(failed, 'subSuite')).toEqual(['Refunds']);

    const broken = parse(files, 'id-7-result.json');
    expect(broken.status).toBe('broken');
    expect(broken.statusDetails.message).toBe('NetworkError: connect ECONNREFUSED 127.0.0.1:1');
    expect(broken.statusDetails.trace).toContain('hint: Check that the server runs.');
    expect(broken.attachments).toEqual([]);
    // no folder: the collection is the suite
    expect(label(broken, 'suite')).toEqual(['Shop API']);
    expect(label(broken, 'parentSuite')).toEqual([]);

    const skipped = parse(files, 'id-8-result.json');
    expect(skipped.status).toBe('skipped');
    expect(skipped.statusDetails).toEqual({ message: 'depends on a failed step' });
  });

  it('containers name the tests of each suite and span their times', async () => {
    const { files } = await allureResults(summary({ origin: { kind: 'collection', collectionId: 'c1' } }), four, opts());
    expect(parse(files, 'id-9-container.json')).toEqual({ uuid: 'id-9', name: 'Shop API / Orders', children: ['id-1', 'id-8'], befores: [], afters: [], start: T0, stop: T0 + 3000 });
    expect(parse(files, 'id-10-container.json')).toMatchObject({ name: 'Shop API / Orders / Refunds', children: ['id-4'] });
    expect(parse(files, 'id-11-container.json')).toMatchObject({ name: 'Shop API', children: ['id-7'] });
  });

  it('the overview files: environment, executor and the two categories', async () => {
    const { files } = await allureResults(summary(), four, {
      ...opts(),
      baseUrl: 'https://shop.test/api v1',
      env: { GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW: 'CI', GITHUB_RUN_NUMBER: '42', GITHUB_RUN_ID: '777', GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'acme/shop' },
    });
    expect(files.find((f) => f.name === 'environment.properties')!.content).toBe('Environment=staging\nTestPion=9.9.9\nBase.URL=https://shop.test/api v1\nRun=Shop API\n');
    expect(parse(files, 'executor.json')).toEqual({
      name: 'TestPion',
      reportName: 'TestPion 9.9.9',
      type: 'github',
      buildName: 'CI #42',
      buildOrder: 42,
      buildUrl: 'https://github.com/acme/shop/actions/runs/777',
    });
    const categories = parse(files, 'categories.json');
    expect(categories.map((c: { name: string; matchedStatuses: string[] }) => [c.name, c.matchedStatuses])).toEqual([
      ['Failed checks', ['failed']],
      ['Errors of the request', ['broken']],
    ]);
  });

  it('the executor is recognised from the CI variables, else it is local', () => {
    expect(allureExecutor({}, '1.0.0')).toEqual({ name: 'TestPion', reportName: 'TestPion 1.0.0', type: 'local' });
    expect(allureExecutor({ CI: '1' }).type).toBe('ci');
    expect(allureExecutor({ GITLAB_CI: 'true', CI_PIPELINE_ID: '9', CI_PIPELINE_IID: '3', CI_PIPELINE_URL: 'https://gitlab.test/p/9' })).toMatchObject({
      type: 'gitlab',
      buildName: 'Pipeline #9',
      buildOrder: 3,
      buildUrl: 'https://gitlab.test/p/9',
    });
    expect(allureExecutor({ JENKINS_URL: 'https://ci.test/', JOB_NAME: 'shop', BUILD_NUMBER: '12', BUILD_URL: 'https://ci.test/job/shop/12/' })).toMatchObject({
      type: 'jenkins',
      buildName: 'shop #12',
      buildOrder: 12,
    });
    expect(allureExecutor({ TF_BUILD: 'True', BUILD_BUILDID: '5' })).toMatchObject({ type: 'azure', buildOrder: 5 });
  });

  it('is the same for the same results, ids and clock; the history id stays when the run is another one', async () => {
    const s = summary({ origin: { kind: 'collection', collectionId: 'c1' } });
    const a = await allureResults(s, four, opts());
    const b = await allureResults(s, four, opts());
    expect(b).toEqual(a);
    // another run: other ids and times, the same tests
    let n = 100;
    const later = four.map((r) => ({ ...r, startedAt: new Date(T0 + 86_400_000).toISOString() }));
    const c = await allureResults({ ...s, runId: 'run-2' }, later, { ...opts(), uuid: () => `other-${++n}` });
    const history = (files: AllureFile[]) => files.filter((f) => f.name.endsWith('-result.json')).map((f) => JSON.parse(f.content).historyId);
    expect(history(c.files)).toEqual(history(a.files));
    expect(new Set(history(a.files)).size).toBe(4);
    expect(history(a.files)[0]).toMatch(/^[0-9a-f]{32}$/);
  });

  it('two tests of one name in one suite are two tests: a failed one is not shown as a retry of the passed one', async () => {
    const twins = [result({ id: 'a', name: 'Get user', file: 'users.yaml', status: 'failed', checks: [check('status', false, 'expected 200, got 500')] }), result({ id: 'b', name: 'Get user', file: 'users.yaml' }), result({ id: 'c', name: 'Get user', file: 'users.yaml' })];
    const history = (files: AllureFile[]) => files.filter((f) => f.name.endsWith('-result.json')).map((f) => JSON.parse(f.content).historyId as string);
    const first = history((await allureResults(summary(), twins, opts())).files);
    expect(new Set(first).size).toBe(3);
    // the same in the next run, and the first of them keeps the id a single test of that name has
    expect(history((await allureResults(summary({ runId: 'run-2' }), twins, opts())).files)).toEqual(first);
    expect(history((await allureResults(summary(), twins.slice(0, 1), opts())).files)).toEqual(first.slice(0, 1));
  });

  it('gives each file to `write` as it is made, and then keeps none', async () => {
    const all = (await allureResults(summary(), four, opts())).files;
    const taken: AllureFile[] = [];
    const streamed = await allureResults(summary(), four, { ...opts(), write: async (f) => void taken.push(f) });
    expect(streamed.files).toEqual([]);
    expect(taken).toEqual(all);
  });

  it('a data-driven test: the row and the iteration are parameters, and each row has its own history', async () => {
    const rows: TestResult[] = [
      result({ id: 'r1', name: '#1 Create user', metadata: { row: { user: 'ada', admin: true } } }),
      result({ id: 'r2', name: '#2 Create user', metadata: { row: { user: 'bob', admin: false } } }),
    ];
    const { files } = await allureResults(summary({ origin: { kind: 'collection', collectionId: 'c1', iterations: 2 } }), rows, opts());
    const [a, b] = [parse(files, 'id-1-result.json'), parse(files, 'id-2-result.json')];
    expect(a.parameters).toEqual([
      { name: 'iteration', value: '1' },
      { name: 'user', value: 'ada' },
      { name: 'admin', value: 'true' },
    ]);
    expect(b.parameters[1]).toEqual({ name: 'user', value: 'bob' });
    expect(a.historyId).not.toBe(b.historyId);
    expect(a.testCaseId).toBe(b.testCaseId);
    expect([a.name, b.name]).toEqual(['Create user', 'Create user']);
    // the caller's row wins over the metadata
    const given = await allureResults(summary(), [rows[0]!], { ...opts(), rowOf: () => ({ city: 'Oslo' }) });
    expect(parse(given.files, 'id-1-result.json').parameters).toEqual([{ name: 'city', value: 'Oslo' }]);
  });

  it('a flow: one step per step of the flow, its checks below it', async () => {
    const flow = result({
      id: 'f',
      name: 'Checkout',
      type: 'flow',
      status: 'failed',
      file: 'tests\\flows\\checkout.yaml',
      durationMs: 500,
      checks: [check('sub-flow steps', false, '1 of 3 steps did not pass')],
      metadata: {
        steps: [
          { name: 'Log in', status: 'passed', durationMs: 100, checks: [check('status is 200', true, 'status 200')] },
          { name: 'Pay', status: 'failed', durationMs: 250, error: 'status is 200: got 402' },
          { name: 'Receipt', status: 'error', durationMs: 50, error: 'timed out' },
        ],
      },
    });
    const { files } = await allureResults(summary(), [flow], opts());
    const r = parse(files, 'id-1-result.json');
    expect(label(r, 'parentSuite')).toEqual(['Shop API']);
    expect(label(r, 'suite')).toEqual(['tests/flows/checkout.yaml']);
    expect(r.steps.map((s: { name: string; status: string; start: number; stop: number }) => [s.name, s.status, s.start - T0, s.stop - T0])).toEqual([
      ['Log in', 'passed', 0, 100],
      ['Pay', 'failed', 100, 350],
      ['Receipt', 'broken', 350, 400],
      ['sub-flow steps', 'failed', 500, 500],
    ]);
    expect(r.steps[0].steps).toMatchObject([{ name: 'status is 200', status: 'passed' }]);
    expect(r.steps[1].steps).toMatchObject([{ name: 'failed checks', status: 'failed', statusDetails: { message: 'status is 200: got 402' } }]);
    expect(r.steps[2].steps).toMatchObject([{ name: 'error', status: 'broken' }]);
  });

  it('a location from the caller or the metadata gives the suites; a retried test that passed is flaky; an async source works', async () => {
    async function* source() {
      yield result({ id: 'x', name: 'Get pet', attempts: 3, metadata: { location: ['Pets', 'v2', 'Read', 'Get pet'], worker: 4 } });
      yield result({ id: 'y', name: 'Other', startedAt: 'not a date' });
    }
    const { files } = await allureResults(summary(), source(), { ...opts(), locationOf: (r) => (r.id === 'y' ? ['Pets', 'Other'] : undefined) });
    const x = parse(files, 'id-1-result.json');
    expect([label(x, 'parentSuite'), label(x, 'suite'), label(x, 'subSuite'), label(x, 'thread')]).toEqual([['Pets'], ['v2'], ['Read'], ['4']]);
    expect(x.statusDetails).toEqual({ flaky: true });
    const y = parse(files, 'id-2-result.json');
    expect(label(y, 'suite')).toEqual(['Pets']);
    // no start time in the result: the clock's
    expect(y.start).toBe(T0);
  });

  it('environment.properties escapes what the format reads specially', async () => {
    const { files } = await allureResults(summary({ environment: 'ü=1\nx', name: '#first' }), [], opts());
    expect(files.find((f) => f.name === 'environment.properties')!.content).toBe('Environment=\\u00fc=1\\nx\nTestPion=9.9.9\nRun=\\#first\n');
  });
});
