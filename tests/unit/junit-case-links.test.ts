import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { caseLinks, writeJUnitReport } from '../../packages/core/src/report/reports.js';
import { tempDir } from '../helpers.js';

describe('test cases of Xray and TestRail in the JUnit report', () => {
  it('reads them from the tags; other tags and odd values are left alone', () => {
    expect(caseLinks(['smoke', 'xray:shop-12', 'requirement:SHOP-1', 'requirement:SHOP-2'])).toEqual([['test_key', 'SHOP-12'], ['requirements', 'SHOP-1,SHOP-2']]);
    expect(caseLinks(['testrail:123', 'testrail:C7'])).toEqual([['test_id', 'C123, C7']]);
    expect(caseLinks(['xray:', 'xray:"><x', 'testrail:abc'])).toEqual([]);
    expect(caseLinks(undefined)).toEqual([]);
  });

  it('the properties come first in the testcase, and a test without such a tag has none', async () => {
    const tmp = tempDir();
    const f = join(tmp.dir, 'junit.xml');
    const r = (name: string, tags?: string[]) => ({ id: name, name, type: 'http', status: 'passed', durationMs: 5, checks: [], ...(tags ? { tags } : {}) });
    await writeJUnitReport(f, { name: 'R', total: 2, failed: 0, errors: 0, skipped: 0, durationMs: 10, startedAt: '2026-12-23T00:00:00Z' } as never, (async function* () { yield r('a', ['xray:SHOP-12']) as never; yield r('b') as never; })());
    const text = readFileSync(f, 'utf8');
    expect(text).toMatch(/<testcase name="a"[^>]*>\s*<properties><property name="test_key" value="SHOP-12"\/><\/properties>/);
    expect(text.match(/<properties>/g)).toHaveLength(1);
    tmp.cleanup();
  });
});
