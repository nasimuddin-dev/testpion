/** The design pass of 2026-12-27: axis labels that say different numbers, and the groups of Settings. */
import { describe, expect, it } from 'vitest';
import { axisMs, niceMax } from '../../apps/desktop/src/lib/axis';
import { SETTINGS_GROUPS, SETTINGS_TABS } from '../../apps/desktop/src/lib/settings-index';

describe('the time axis of a chart', () => {
  it('never says the same time for two lines', () => {
    for (const top of [0.3, 0.78, 1, 1.4, 4, 9, 40, 900, 2400, 70_000]) {
      const max = niceMax(Math.max(1, top));
      expect(axisMs(max / 2), `half of ${max} ms`).not.toBe(axisMs(max));
    }
  });
  it('keeps its short forms', () => {
    expect([0.5, 1, 2.5, 250, 1000, 2500].map(axisMs)).toEqual(['0.5 ms', '1 ms', '2.5 ms', '250 ms', '1 s', '2.5 s']);
  });
});

describe('the sections of Settings', () => {
  it('every tab is in exactly one group', () => {
    const grouped = SETTINGS_GROUPS.flatMap((g) => g.tabs.map((t) => t.id));
    expect([...grouped].sort()).toEqual(SETTINGS_TABS.map((t) => t.id).sort());
  });
});
