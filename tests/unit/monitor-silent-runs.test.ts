import { describe, expect, it } from 'vitest';
import { copyVariableToEnvironment, monitorAlert, MonitorScheduler, validateMonitor, type Monitor, type MonitorResult, type WorkspaceStore } from '../../packages/core/src/index.js';

const r = (status: MonitorResult['status'], silent = false) => ({ status, ...(silent ? { silent } : {}) }) as MonitorResult;

describe('alerts after runs that told nobody', () => {
  it('a failure seen with Run now does not keep the alert back, and a pass there is no recovery', () => {
    expect(monitorAlert({}, r('failed'), [r('failed', true), r('passed')])).toBe('failing');
    expect(monitorAlert({}, r('passed'), [r('passed', true), r('failed')])).toBe('recovered');
    expect(monitorAlert({}, r('failed'), [r('passed', true), r('failed')])).toBeUndefined();
    expect(monitorAlert({ alertAfter: 2 }, r('failed'), [r('failed', true), r('failed', true), r('failed')])).toBe('failing');
  });
  it('the scheduler looks behind them', async () => {
    const alerts: string[] = [];
    const m = { id: 'm', name: 'M', everyMinutes: 1, enabled: true, webhook: 'http://127.0.0.1:1/x' } as Monitor;
    const s = new MonitorScheduler({
      list: () => [m],
      last: () => ({ ...r('passed', true), startedAt: new Date(0).toISOString() }),
      recent: (_id, n) => [r('passed', true), r('passed', true), r('failed')].slice(0, n),
      run: async () => ({ ...r('passed'), runId: 'x', startedAt: new Date().toISOString(), durationMs: 1, total: 1, passed: 1, failed: 0, errors: 0 }) as MonitorResult,
      onAlert: (_m, a) => void alerts.push(String(a.ok)),
    });
    await s.tick();
    expect(alerts).toEqual(['false']);
  });
});

it('a monitor of a prompt evaluation has its environment and webhook checked too', () => {
  const store = { getLibrary: () => ({ items: [{ id: 'e', name: 'E', data: { type: 'prompt' } }], folders: [] }), getEnvironment: () => undefined, listEnvironments: () => [] } as unknown as WorkspaceStore;
  const m = { name: 'x', evaluation: 'e', everyMinutes: 5, enabled: true };
  expect(() => validateMonitor(store, { ...m, environment: 'Nope' })).toThrow(/No environment "Nope"/);
  expect(() => validateMonitor(store, { ...m, webhook: 'ftp://x' })).toThrow(/alert webhook/);
  expect(() => validateMonitor(store, m)).not.toThrow();
});

it('a secret is not written for an environment that another workspace shares', async () => {
  const envs = [
    { id: 'a', name: 'A', variables: [{ key: 'k', value: '', secret: true, enabled: true }] },
    { id: 'b', name: 'B', shared: 'Platform', variables: [] },
  ];
  const store = { id: 'w', root: 'Z:/none', listEnvironments: () => envs, path: (...p: string[]) => `Z:/none/${p.join('/')}` } as unknown as WorkspaceStore;
  let written = 0;
  const secrets = { writable: true, get: () => 'v', set: async () => void written++, delete: async () => {}, list: () => [] };
  await expect(copyVariableToEnvironment(store, 'A', 'B', 'k', { secrets: secrets as never })).rejects.toThrow(/shared from Platform/);
  expect(written).toBe(0);
});
