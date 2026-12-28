import { describe, expect, it } from 'vitest';
import { unreadablePrograms } from '../../packages/core/src/debugger/unreadable';
import type { DebuggerExchange } from '../../packages/core/src/debugger/proxy-types';

// HTTPS ▸ Programs that could not be read: one entry per program, with the likely reason and what to do.

const REFUSED = 'The program did not trust the TestPion root certificate (install it, or turn HTTPS decryption off for this host)';
let n = 0;
const ex = (application: string | undefined, host: string, o: Partial<DebuggerExchange> = {}): DebuggerExchange => ({
  id: `e${++n}`,
  startedAt: new Date(1_700_000_000_000 + n * 1000).toISOString(),
  kind: 'http',
  method: 'GET',
  url: `https://${host}/`,
  host,
  clientPort: n,
  application,
  requestHeaders: {},
  requestBodyBytes: 0,
  responseBodyBytes: 0,
  ...o,
});
const refused = (app: string | undefined, host: string) => ex(app, `${host}:443`, { kind: 'tunnel', method: 'CONNECT', error: REFUSED });

describe('programs whose HTTPS could not be read', () => {
  it('a program none of whose HTTPS was read does not trust the root; its own way to trust it is said first', () => {
    const r = unreadablePrograms([refused('node', 'a.test'), refused('node', 'b.test'), refused('node', 'b.test')]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ program: 'node', reason: 'untrusted', refused: 3, read: 0 });
    expect(r[0]!.hosts.map((h) => [h.host, h.refused])).toEqual([['b.test', 2], ['a.test', 1]]);
    expect(r[0]!.advice[0]).toContain('NODE_EXTRA_CA_CERTS');
    expect(unreadablePrograms([refused('SomeApp', 'a.test')])[0]!.advice[0]).toContain('start the program again');
  });

  it('a program that was read for other hosts keeps a certificate of its own for these', () => {
    const r = unreadablePrograms([ex('OneDrive', 'x.test'), refused('OneDrive', 'pin.test')]);
    expect(r[0]).toMatchObject({ reason: 'pinned', read: 1, hosts: [{ host: 'pin.test' }] });
    expect(r[0]!.advice[0]).toContain('keep them encrypted');
  });

  it('what was refused before the root was trusted, or was read later, is not listed', () => {
    expect(unreadablePrograms([refused('app', 'a.test'), refused('app', 'b.test'), ex('app', 'a.test')])).toEqual([]);
    expect(unreadablePrograms([ex('app', 'x.test'), refused('app', 'a.test'), ex('app', 'a.test')])).toEqual([]);
  });

  it('an ordinary tunnel, a server with a bad certificate and hosts kept encrypted do not count', () => {
    expect(unreadablePrograms([ex('app', 'a.test:443', { kind: 'tunnel' }), ex('app', 'b.test', { error: 'self-signed certificate' })])).toEqual([]);
    expect(unreadablePrograms([refused('app', 'a.test')], { kept: (h) => h === 'a.test' })).toEqual([]);
  });

  it('a refusal whose program was gone before it was looked up counts for the one that refuses the same host', () => {
    const r = unreadablePrograms([refused(undefined, 'a.test'), refused('app', 'a.test'), refused(undefined, 'shared.test'), refused('app', 'shared.test'), refused('other', 'shared.test')]);
    expect(r.map((p) => [p.program, p.refused])).toEqual([['app', 3], ['other', 1], [undefined, 1]]);
  });

  it('a connection without a known owner is an entry of its own, and the busiest program comes first', () => {
    const r = unreadablePrograms([refused(undefined, 'z.test'), refused('app', 'a.test'), refused('App', 'b.test')]);
    expect(r.map((p) => [p.program, p.refused])).toEqual([['app', 2], [undefined, 1]]);
  });
});
