import { randomInt } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coverKey, fingerprintSecrets, secretFinder } from '../../packages/shared/src/secret-cover';
import { DEFAULT_REDACT_FIELDS } from '../../packages/shared/src/secrets';
import { Backend } from '../../apps/desktop/backend/backend';

// Hide secrets on the screen: which parts of a text are covered, and that the window never gets a value.

const key = coverKey((n) => randomInt(n));
const finder = (...values: string[]) => secretFinder(fingerprintSecrets(values, key, DEFAULT_REDACT_FIELDS));
const covered = (text: string, ...values: string[]) => finder(...values)(text).map((r) => text.slice(r.start, r.end));

describe('what is covered', () => {
  it('the value of a secret variable, wherever it stands in a text', () => {
    expect(covered('user=ann&pw=blue-Horse!7&x=1 and blue-Horse!7', 'blue-Horse!7')).toEqual(['blue-Horse!7', 'blue-Horse!7']);
    expect(covered('blue-Horse!7', 'blue-Horse!7')).toEqual(['blue-Horse!7']);
    expect(covered('blue-Horse!8 blue-horse!7 lue-Horse!7', 'blue-Horse!7')).toEqual([]);
  });

  it('as it is written in JSON, in an address and line by line', () => {
    const v = 'a"b\\c d/é9';
    expect(covered(`x ${JSON.stringify(v)} y`, v)).toEqual([JSON.stringify(v).slice(1, -1)]);
    expect(covered(`https://x.test/?q=${encodeURIComponent(v)}&n=1`, v)).toEqual([encodeURIComponent(v)]);
    expect(covered('  QUJDREVGR0hJSktMTU5P  ', 'first line of it, long enough\nQUJDREVGR0hJSktMTU5P\n')).toEqual(['QUJDREVGR0hJSktMTU5P']);
  });

  it('a value whose name says it is a secret, in JSON, a header line, YAML and an environment file', () => {
    expect(covered('{"password": "hunter two", "name": "Ann"}')).toEqual(['hunter two']);
    expect(covered('GET / HTTP/1.1\nX-API-Key: abc123\nAccept: */*\n')).toEqual(['abc123']);
    expect(covered("curl -H 'X-API-Key: abc123' https://x.test")).toEqual(['abc123']);
    expect(covered('auth:\n  password: s3cret\n  user: ann')).toEqual(['s3cret']);
    expect(covered('export API_KEY=abc123\nPORT=8080')).toEqual(['abc123']);
  });

  it('a value with the shape of a secret, the scheme before it stays', () => {
    expect(covered('Authorization is Bearer abcdef0123456789abcdef')).toEqual(['abcdef0123456789abcdef']);
  });

  it('never a reference, a mask, a type or an ordinary field', () => {
    for (const t of ['{"password": "{{password}}"}', 'Authorization: Bearer {{token}}', '{"token": "[REDACTED]"}', '"password": "••••••"', 'password: string;', '{"totalTokens": "1234"}', 'Content-Type: application/json'])
      expect(covered(t), t).toEqual([]);
    const f = finder();
    expect(f.named('Authorization', 'abc')).toBe(true);
    expect(f.named('Authorization', '{{token}}')).toBe(false);
    expect(f.named('Accept', 'abc')).toBe(false);
    expect(f.named(undefined, 'abc')).toBe(false);
  });

  it('overlapping parts are one', () => {
    expect(covered('{"token": "Bearer abcdef0123456789abcdef"}', 'abcdef0123456789abcdef')).toEqual(['Bearer abcdef0123456789abcdef']);
  });

  it('many values in a big text are found without holding up the window', () => {
    const values = Array.from({ length: 60 }, (_, i) => `value-${i}-`.padEnd(12 + (i % 30), 'x') + i);
    const filler = Array.from({ length: 20_000 }, (_, i) => `row ${i} has text`).join('\n');
    const text = `${filler}${values[59]}${filler}`;
    const f = finder(...values);
    const t0 = performance.now();
    expect(f(text).map((r) => text.slice(r.start, r.end))).toEqual([values[59]]);
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it('values under four characters are left out', () => {
    expect(fingerprintSecrets(['abc', '', '   '], key, []).prints).toEqual([]);
  });
});

describe('what the window gets', () => {
  let be: Backend | undefined;
  afterEach(async () => {
    await be?.dispose();
    be = undefined;
  });

  it('fingerprints and never a value; new ones by themselves while the switch is on', async () => {
    const sent: Array<{ channel: string; payload: unknown }> = [];
    be = new Backend({ appDir: mkdtempSync(join(tmpdir(), 'tp-hide-')), emit: (channel: string, payload: unknown) => void sent.push({ channel, payload }) } as never);
    await be.invoke('ws.create', { name: 'Hide' });
    const prints = () => sent.filter((e) => e.channel === 'secrets.prints');
    const env = { id: 'env-dev', name: 'Dev', variables: [{ key: 'word', value: '', secret: true, enabled: true }, { key: 'plain', value: 'visible-value', enabled: true }] };
    await be.invoke('env.save', { env, secrets: { word: 'first-Value-1' } });
    expect(prints()).toHaveLength(0); // off: nothing is worked out or sent

    const answer = await be.invoke('secrets.prints', {});
    expect(JSON.stringify(answer)).not.toContain('first-Value-1');
    const f = secretFinder(answer as never);
    expect(f('say first-Value-1 now')).toEqual([{ start: 4, end: 17 }]);
    expect(f('visible-value')).toEqual([]);

    await be.invoke('settings.save', { ...be.settings, screenPrivacy: true });
    sent.length = 0;
    await be.invoke('env.save', { env, secrets: { word: 'second-Value-2' } });
    expect(prints()).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain('second-Value-2');
    expect(secretFinder(prints()[0]!.payload as never)('second-Value-2')).toHaveLength(1);
    await be.invoke('env.list', {});
    expect(prints()).toHaveLength(1); // nothing new: nothing sent
  });

  it('a value of the wrong type in settings.json is dropped', async () => {
    const { normalizeUiPrefs } = await import('../../packages/core/src/model/ui-prefs');
    expect(normalizeUiPrefs({ screenPrivacy: 'yes' } as never)).toEqual({});
    expect(normalizeUiPrefs({ screenPrivacy: true } as never)).toEqual({ screenPrivacy: true });
  });
});
