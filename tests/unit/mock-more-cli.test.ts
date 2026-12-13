// `testpion mock-grpc`: a number an option gives is checked, not silently replaced by a default.
import { describe, expect, it } from 'vitest';
import { numberOption } from '../../packages/cli/src/commands/mock-more.js';

describe('a number given to mock-grpc', () => {
  it('is taken as it is, zero included; an option that was not given is undefined', () => {
    expect(numberOption('0', '--list-length', 0, 50)).toBe(0);
    expect(numberOption('250', '--delay', 0, 60_000)).toBe(250);
    expect(numberOption(undefined, '--delay', 0, 60_000)).toBeUndefined();
  });

  it('is refused when it is not a whole number in the range', () => {
    expect(() => numberOption('abc', '--delay', 0, 60_000)).toThrow(/--delay must be a whole number from 0 to 60000, not "abc"/);
    expect(() => numberOption('', '--delay', 0, 60_000)).toThrow(/--delay must be a whole number/);
    expect(() => numberOption('-5', '--delay', 0, 60_000)).toThrow(/--delay must be a whole number/);
    expect(() => numberOption('51', '--list-length', 0, 50)).toThrow(/--list-length must be a whole number from 0 to 50/);
  });
});
