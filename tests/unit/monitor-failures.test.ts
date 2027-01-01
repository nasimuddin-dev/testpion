// A monitor's alert names the requests that failed; an OpenCollection environment gets the variables of the one it extends.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { parseOpenCollection } from '../../packages/core/src/import/opencollection-import.js';
import { alertMessage, notifyMonitorWebhook } from '../../packages/core/src/runner/monitor-alerts.js';
import type { MonitorResult } from '../../packages/core/src/runner/monitors.js';

const result = (o: Partial<MonitorResult>): MonitorResult => ({ monitorId: 'm', runId: 'run-1', startedAt: '2027-01-01T00:00:00Z', durationMs: 1, status: 'failed', total: 9, passed: 2, failed: 6, errors: 1, trigger: 'schedule', ...o });

describe('what failed, in the mail of a monitor', () => {
  const failures = [1, 2, 3, 4, 5].map((i) => ({ name: `Step ${i}`, why: 'expected status 200, got 503' }));
  it('the first five and how many more', () => {
    const { text } = alertMessage({ id: 'm', name: 'Shop' }, result({ failures }));
    expect(text).toContain('What failed:\n- Step 1: expected status 200, got 503\n');
    expect(text).toContain('\n- and 2 more\n');
  });
  it('nothing when it passes again, or when there is nothing to name', () => {
    expect(alertMessage({ id: 'm', name: 'Shop' }, result({ status: 'passed', failures })).text).not.toContain('What failed');
    expect(alertMessage({ id: 'm', name: 'Shop' }, result({})).text).not.toContain('What failed');
  });
});

it('calls nobody in a chat with what an API answered', async () => {
  let text = '';
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => (((text = JSON.parse(raw).text as string), res.end('ok'))));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const sent = await notifyMonitorWebhook(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { id: 'm', name: 'Shop' }, result({ failures: [{ name: 'Read', why: 'got "@everyone <!channel> down"' }] }));
    expect(sent.ok).toBe(true);
    expect(text).toContain('- Read: got');
    expect(text).not.toMatch(/@everyone|<!channel>/);
  } finally {
    server.close();
  }
});

describe('an environment that extends another one', () => {
  const doc = (environments: unknown[]) => parseOpenCollection(JSON.stringify({ opencollection: '1.0.0', info: { name: 'Shop' }, config: { environments }, items: [] }));
  const v = (name: string, value: string) => ({ name, value });
  it('gets its variables, its own in their place', () => {
    const d = doc([{ name: 'Base', variables: [v('host', 'a'), v('port', '1')] }, { name: 'Dev', extends: 'Base', variables: [v('port', '2'), v('user', 'ada')] }, { name: 'Mine', extends: 'Dev', variables: [] }]);
    const values = d.environments!.map((e) => e.variables.map((x) => `${x.key}=${x.value}`).join(' '));
    expect(values).toEqual(['host=a port=1', 'host=a port=2 user=ada', 'host=a port=2 user=ada']);
    expect(d.findings.map((f) => f.message).join()).not.toMatch(/extends/);
  });
  it('a circle and a missing one are reported, and end', () => {
    const d = doc([{ name: 'A', extends: 'B', variables: [v('a', '1')] }, { name: 'B', extends: 'A', variables: [v('b', '2')] }, { name: 'C', extends: 'Gone', variables: [v('c', '3')] }]);
    expect(d.environments!.map((e) => e.variables.length)).toEqual([2, 2, 1]);
    expect(d.findings.map((f) => f.message).join('\n')).toMatch(/extends it in turn[\s\S]*not in the collection/);
  });
});
