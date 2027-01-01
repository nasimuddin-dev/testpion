// A load test that runs into a rate limit says so: its times are those of the limiter.
import { describe, expect, it } from 'vitest';
import { loadLimitNote, loadReportHtml } from '../../packages/shared/src/index.js';
import { runLoadTest, startMockServer, type Collection } from '../../packages/core/src/index.js';

describe('a load test against a rate limit', () => {
  it('says what share was refused', () => {
    const note = (requests: number, statusCodes: Record<string, number>) => loadLimitNote({ requests, statusCodes });
    expect(note(100, { '200': 100 })).toBeUndefined();
    expect(note(0, {})).toBeUndefined();
    expect(note(100, { '200': 75, '429': 25 })).toMatch(/^25% of the requests were refused by a rate limit \(429\)/);
    expect(note(1000, { '200': 999, '429': 1 })).toMatch(/^Less than 1%/);
    expect(note(1000, { '200': 1, '429': 999 })).toMatch(/^More than 99%/);
    expect(note(10, { '429': 10 })).toMatch(/^100%/);
    expect(note(10, { OK: 5, RESOURCE_EXHAUSTED: 5 })).toMatch(/^50% .*\(RESOURCE_EXHAUSTED\)/);
  });

  it('in the result of a real test and in its report', async () => {
    const pets = { schemaVersion: '1.0', id: 'c', name: 'C', version: 1, variables: [], updatedAt: '', items: [{ kind: 'http', id: 'p', name: 'p', request: { method: 'GET', url: '{{baseUrl}}/p' }, examples: [{ id: 'e', name: 'ok', status: 200, headers: [], body: '{}' }] }] } as unknown as Collection;
    const mock = await startMockServer(pets, { faults: { rateLimit: { requests: 3, windowSeconds: 600 } } });
    try {
      const s = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${mock.url}/p` } }, virtualUsers: 1, durationSec: 20, maxIterations: 6 });
      expect(s.statusCodes).toEqual({ '200': 3, '429': 3 });
      expect(s.rateLimited).toMatch(/^50% of the requests were refused/);
      expect(loadReportHtml({ title: 'T', snapshot: s } as never)).toContain('50% of the requests were refused by a rate limit (429)');
    } finally {
      await mock.close();
    }
  });
});
