/** The leftovers of the reviews of 2026-12: each was listed as open in planning/review-2026-12-17.md. */
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CookieJar, EncryptedFileSecretStore, isLocalHost, MemorySecretStore, mergeCollectionTexts, parseSetCookieHeader, runChecks, setProxySettings } from '../../packages/core/src/index.js';
import { isPublicSuffix } from '../../packages/core/src/cookies/public-suffix.js';
import { compileXsd } from '../../packages/core/src/eval/xsd.js';
import { validateXml } from '../../packages/core/src/eval/xsd-validate.js';
import { reserveBudget } from '../../packages/core/src/eval/rag/judge.js';
import { signAwsV4 } from '../../packages/core/src/protocols/http/signing.js';
import { webhookInputs } from '../../packages/core/src/runner/flow-webhooks.js';
import { pop3Run } from '../../packages/core/src/samplers/mail-pop3.js';
import { withFileLock } from '../../packages/core/src/storage/file-lock.js';
import { workspaceMemory } from '../../apps/desktop/backend/app-files.js';

const temp = () => mkdtempSync(join(tmpdir(), 'tp-1222-'));

describe('AWS Signature V4 path', () => {
  const sign = (url: string, service: string) => {
    const h = new Headers();
    signAwsV4('GET', new URL(url), h, undefined, { accessKey: 'AK', secretKey: 'SK', region: 'us-east-1', service }, new Date('2026-12-22T00:00:00Z'));
    return h.get('authorization')!.split('Signature=')[1];
  };
  /** The signature worked out here from the canonical path AWS documents. */
  const expected = (path: string) => {
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');
    const mac = (k: string | Buffer, s: string) => createHmac('sha256', k).update(s).digest();
    const canonical = ['GET', path, '', 'host:h.example\nx-amz-date:20261222T000000Z\n', 'host;x-amz-date', hash('')].join('\n');
    const text = ['AWS4-HMAC-SHA256', '20261222T000000Z', '20261222/us-east-1/execute-api/aws4_request', hash(canonical)].join('\n');
    return createHmac('sha256', mac(mac(mac(mac('AWS4SK', '20261222'), 'us-east-1'), 'execute-api'), 'aws4_request')).update(text).digest('hex');
  };
  it('encodes the path as sent once more, and leaves out empty segments', () => {
    expect(sign('https://h.example/a%20b/c', 'execute-api')).toBe(expected('/a%2520b/c'));
    expect(sign('https://h.example/items(1)/x', 'execute-api')).toBe(expected('/items%281%29/x'));
    expect(sign('https://h.example/a//b/', 'execute-api')).toBe(expected('/a/b/'));
  });
});

describe('cookies for a domain many owners share', () => {
  it('are refused, and stay with the host that is such a name itself', () => {
    expect(parseSetCookieHeader('a=1; Domain=co.uk', 'https://shop.co.uk/')).toBeUndefined();
    expect(parseSetCookieHeader('a=1; Domain=github.io', 'https://me.github.io/')).toBeUndefined();
    expect(parseSetCookieHeader('a=1; Domain=shop.co.uk', 'https://api.shop.co.uk/')).toMatchObject({ domain: 'shop.co.uk', hostOnly: false });
    expect(parseSetCookieHeader('a=1; Domain=github.io', 'https://github.io/')).toMatchObject({ domain: 'github.io', hostOnly: true });
    expect(parseSetCookieHeader('a=1; Domain=localhost', 'http://localhost/')).toMatchObject({ domain: 'localhost', hostOnly: false });
    expect(isPublicSuffix('example.com')).toBe(false);
    expect(isPublicSuffix('go.de')).toBe(false);
  });
});

describe('a webhook without declared inputs', () => {
  it('refuses a field that names a variable that is defined', () => {
    const defined = (n: string) => n === 'baseUrl';
    expect(webhookInputs({ inputs: undefined }, { orderId: 7 }, defined)).toEqual({ orderId: 7 });
    expect(() => webhookInputs({ inputs: undefined }, { orderId: 7, baseUrl: 'http://evil.example' }, defined)).toThrow(/baseUrl.*already defined.*expose\.inputs/s);
    expect(webhookInputs({ inputs: [{ name: 'baseUrl' }] as never }, { baseUrl: 'http://x' }, defined)).toEqual({ baseUrl: 'http://x' });
  });
});

it('similarity by embedding without a model says so instead of scoring with the mock', async () => {
  const [r] = await runChecks([{ type: 'similarity', method: 'embedding', expected: 'a' }], { testType: 'llm', text: 'a', body: 'a', services: { providers: {} } } as never);
  expect(r).toMatchObject({ passed: false });
  expect(r!.message).toMatch(/needs an embedding model/);
});

describe('a host with an address of its own in Settings', () => {
  afterEach(() => setProxySettings({ mode: 'env' }));
  it('is local or remote by where it goes', () => {
    setProxySettings({ mode: 'env', hosts: 'api.test=203.0.113.9, shop.example=127.0.0.1' });
    expect([isLocalHost('api.test'), isLocalHost('shop.example'), isLocalHost('other.test'), isLocalHost('[::1]')]).toEqual([false, true, true, true]);
  });
});

describe('XML Schema: a repeated sequence with parts that may be left out', () => {
  const e = (n: string, o: string) => `<xs:element name="${n}" type="xs:string" ${o}/>`;
  const schema = (g: string) => compileXsd(`<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="r"><xs:complexType>${g}</xs:complexType></xs:element></xs:schema>`);
  const any = 'minOccurs="0" maxOccurs="unbounded"';
  it('checks a long list', () => {
    const s = schema(`<xs:sequence maxOccurs="unbounded">${e('a', 'minOccurs="0"')}${e('b', any)}</xs:sequence>`);
    expect(validateXml(`<r><a/>${'<b/>'.repeat(20_000)}</r>`, s)).toMatchObject({ valid: true });
    expect(validateXml(`<r><a/>${'<b/>'.repeat(3000)}<c/></r>`, s).valid).toBe(false);
  });
  it('still holds each part to its number', () => {
    // b is 3 or more in a row, wherever it stands; a is needed before every run of b in the second schema
    const three = schema(`<xs:sequence maxOccurs="unbounded">${e('a', 'minOccurs="0"')}${e('b', 'minOccurs="3" maxOccurs="unbounded"')}</xs:sequence>`);
    const ok = (s: ReturnType<typeof schema>, xml: string) => validateXml(`<r>${xml}</r>`, s).valid;
    expect([3, 4, 5, 6, 7, 8].map((n) => ok(three, '<b/>'.repeat(n)))).toEqual([true, true, true, true, true, true]);
    expect([ok(three, '<b/><b/>'), ok(three, '<a/><b/><b/><a/><b/><b/><b/>'), ok(three, '<a/><b/><b/><b/><b/><a/><b/><b/><b/>')]).toEqual([false, false, true]);
    const needs = schema(`<xs:sequence maxOccurs="unbounded">${e('a', '')}${e('b', 'maxOccurs="unbounded"')}</xs:sequence>`);
    expect([ok(needs, '<a/><b/><b/><b/>'), ok(needs, '<b/>'), ok(needs, '<a/><a/><b/>')]).toEqual([true, false, false]);
  });
});

it('near the cost limit a judge call waits for the ones in flight, so the limit is passed by one call at most', async () => {
  const budget = { calls: 0, cached: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  let sent = 0;
  let refused = 0;
  const one = async () => {
    try {
      const release = await reserveBudget(budget, { maxCostUsd: 0.1 }, 0.03, 'no score');
      sent++;
      await new Promise((r) => setTimeout(r, 2));
      budget.costUsd += 0.03;
      release();
    } catch {
      refused++;
    }
  };
  await Promise.all(Array.from({ length: 20 }, one));
  expect(sent).toBe(4);
  expect(refused).toBe(16);
  expect(budget.costUsd).toBeCloseTo(0.12);
});

describe('a request both sides moved to different folders', () => {
  const req = { id: 'r1', kind: 'request', name: 'Login', request: { method: 'GET', url: 'http://x' } };
  const col = (where: 'top' | 'A' | 'B') =>
    JSON.stringify({ schemaVersion: '1.0', id: 'c', name: 'API', version: 1, variables: [], items: [{ id: 'fa', kind: 'folder', name: 'A', items: where === 'A' ? [req] : [] }, { id: 'fb', kind: 'folder', name: 'B', items: where === 'B' ? [req] : [] }, ...(where === 'top' ? [req] : [])] });
  const placeOf = (text: string) => (JSON.parse(text).items as Array<{ name: string; items?: unknown[] }>).filter((f) => f.items?.length).map((f) => f.name);
  it('is a conflict that names both places and can be settled either way', () => {
    const r = mergeCollectionTexts(col('top'), col('A'), col('B'))!;
    expect(r.conflicts).toEqual(['API ▸ Login: moved to A here and to B on the other side']);
    expect(r.items[0]).toMatchObject({ kind: 'setting', ours: 'A', theirs: 'B', base: '(top of the collection)' });
    expect(placeOf(r.text)).toEqual(['A']);
    expect(placeOf(mergeCollectionTexts(col('top'), col('A'), col('B'), { [r.items[0]!.key]: 'theirs' })!.text)).toEqual(['B']);
    expect(mergeCollectionTexts(col('top'), col('A'), col('A'))!.conflicts).toEqual([]);
  });
});

describe('secrets.json written by two processes', () => {
  const cipher = { isAvailable: () => true, encrypt: (s: string) => Buffer.from(s), decrypt: (b: Buffer) => b.toString() };
  it('keeps what both saved, and leaves no lock behind', async () => {
    const file = join(temp(), 'secrets.json');
    const [a, b] = [new EncryptedFileSecretStore(file, cipher), new EncryptedFileSecretStore(file, cipher)];
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).set(`k${i}`, `v${i}`)));
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).secrets)).toHaveLength(20);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });
  it('waits for a lock, and takes over one a dead process left', async () => {
    const file = join(temp(), 'x.json');
    writeFileSync(`${file}.lock`, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, old, old);
    const t = Date.now();
    expect(await withFileLock(file, () => 'done')).toBe('done');
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe('cookies and values set by scripts', () => {
  it('belong to the workspace in its folder: a clone with the same id starts without them', async () => {
    const appDir = temp();
    const make = (name: string) => {
      const root = join(appDir, name);
      mkdirSync(root);
      writeFileSync(join(root, 'workspace.json'), JSON.stringify({ id: 'ws-1', name }));
      return { id: 'ws-1', root };
    };
    const secrets = new MemorySecretStore({ scoped: true });
    const [mine, clone] = [make('mine'), make('clone')];
    const m = workspaceMemory(appDir, secrets, mine);
    await m.values.set('globals', '', 'page', 3, false);
    m.values.flush();
    m.cookies.jar.set({ name: 'sid', value: 's', domain: 'x.example' });
    await m.cookies.flush();
    const again = workspaceMemory(appDir, secrets, mine);
    expect([again.values.get('globals'), again.cookies.jar.list().length]).toEqual([{ page: 3 }, 1]);
    const other = workspaceMemory(appDir, secrets, clone);
    expect([other.values.get('globals'), other.cookies.jar.list().length]).toEqual([{}, 0]);
  });
});

describe('a mail password without TLS', () => {
  const conn = (answers: string[]) => {
    const wrote: string[] = [];
    const c = { name: 'pop3://mail.example.com:110', secure: false, readLine: async () => Buffer.from(answers.shift() ?? '+OK'), write: (s: string) => void wrote.push(s.trim()), startTls: async () => void (c.secure = true) };
    return { c, wrote };
  };
  const ask = { user: 'ada', password: 'pw', startTls: false, delete: 1 };
  it('is not sent to a remote server that has none; TLS is used when it is there', async () => {
    const none = conn(['+OK hi', '-ERR no']);
    await expect(pop3Run(none.c as never, { ...ask, clearPassword: false })).rejects.toThrow(/was not sent/);
    expect(none.wrote.join('\n')).not.toMatch(/PASS|USER/);
    const has = conn(['+OK hi', '+OK go']);
    await pop3Run(has.c as never, { ...ask, clearPassword: false });
    expect(has.c.secure).toBe(true);
    const local = conn(['+OK hi']);
    await pop3Run(local.c as never, { ...ask, clearPassword: true });
    expect(local.wrote).toContain('PASS pw');
  });
});

it('a jar still keeps cookies of an ordinary parent domain', () => {
  const jar = new CookieJar();
  jar.storeFromResponse('https://api.example.com/', ['a=1; Domain=example.com']);
  expect(jar.headerFor('https://www.example.com/')).toBe('a=1');
});
