/** The Debugger's list, its counters and its search in bodies keep up while traffic never stops (signals every 50 ms). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { afterBurst } from '../../apps/desktop/src/lib/after-burst';

describe('steady traffic', () => {
  beforeEach(() => void vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => void vi.useRealTimers());

  it('a signal every 50 ms is answered at least every 500 ms; one burst is answered once', () => {
    const run = vi.fn();
    const b = afterBurst(run, 100, 500);
    for (let i = 0; i < 40; i++) (b.signal(), vi.advanceTimersByTime(50));
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(run.mock.calls.length).toBeLessThanOrEqual(4);
    vi.advanceTimersByTime(1000);
    run.mockClear();
    for (let i = 0; i < 5; i++) (b.signal(), vi.advanceTimersByTime(20));
    vi.advanceTimersByTime(1000);
    expect(run).toHaveBeenCalledTimes(1);
    b.signal();
    b.cancel();
    vi.advanceTimersByTime(1000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a search in bodies waits from when the text was typed, not from the newest row', async () => {
    vi.stubGlobal('window', { aps: undefined, addEventListener() {}, location: { search: '', hostname: '' } });
    const { deepSearchWait } = await import('../../apps/desktop/src/components/debugger/useExchangeList');
    vi.unstubAllGlobals();
    expect(deepSearchWait(10_000, 10_000, 0)).toBe(250);
    expect(deepSearchWait(10_200, 10_000, 0)).toBe(50);
    expect(deepSearchWait(12_000, 5_000, 11_000)).toBe(1_000);
    expect(deepSearchWait(14_000, 5_000, 11_000)).toBe(0);
  });
});
