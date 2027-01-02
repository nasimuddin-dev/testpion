import { describe, expect, it } from 'vitest';
import { runChecks } from '../../packages/core/src/eval/checks.js';

// An id too long for JavaScript (9007199254740993 is read as …992): a check that names it as a text compares the digits of the
// response; a check that names it as a number is as before (the test file's number has lost its digits already).
const text = '{"id":9007199254740993,"list":[{"id":1844674407370955161}],"n":5}';
const ctx = () => ({ body: JSON.parse(text), text, testType: 'http' }) as never;
const passes = async (check: Record<string, unknown>) => (await runChecks([check as never], ctx()))[0]!.passed;

describe('checks of long whole numbers', () => {
  it('tell two ids apart that JavaScript reads as one', async () => {
    for (const [check, right, wrong] of [
      [{ type: 'equals', path: '$.id' }, '9007199254740993', '9007199254740992'],
      [{ type: 'contains', path: '$.list[0].id' }, '1844674407370955161', '1844674407370955162'],
      [{ type: 'jmespath', path: 'id' }, '9007199254740993', '9007199254740992'],
      [{ type: 'jq', path: '.id' }, '9007199254740993', '9007199254740992'],
    ] as const) {
      expect(await passes({ ...check, expected: right }), `${check.type} ${right}`).toBe(true);
      expect(await passes({ ...check, expected: wrong }), `${check.type} ${wrong}`).toBe(false);
    }
    expect(await passes({ type: 'not-equals', path: '$.id', expected: '9007199254740992' })).toBe(true);
    expect(await passes({ type: 'equals', expected: { id: '9007199254740993', list: [{ id: '1844674407370955161' }], n: 5 } })).toBe(true);
  });

  it('leave a number and a short text as they were', async () => {
    expect(await passes({ type: 'equals', path: '$.id', expected: Number('9007199254740993') })).toBe(true);
    expect(await passes({ type: 'equals', path: '$.n', expected: '5' })).toBe(true);
    expect(await passes({ type: 'jq', path: '.n', expected: 5 })).toBe(true);
  });
});
