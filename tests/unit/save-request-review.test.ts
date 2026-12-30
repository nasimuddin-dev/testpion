import { describe, expect, it } from 'vitest';
import { externalizeSecrets } from '../../packages/core/src/import/save-request.js';
import { collectionToAsyncApi, importAsyncApi, type HttpRequestSpec, type LibraryItem } from '../../packages/core/src/index.js';
import { applyPrivacy } from '../../packages/core/src/ai/context.js';
import { accessLogToPlan } from '../../packages/core/src/load/access-log.js';
import { Redactor } from '../../packages/core/src/util/redact.js';

const save = (r: Partial<HttpRequestSpec>) => externalizeSecrets({ method: 'POST', url: 'https://x.test/a', ...r } as HttpRequestSpec, new Redactor());

describe('saving a request without its secrets', () => {
  it('keeps a value that is a reference already, also behind a scheme', () => {
    const r = save({ headers: [{ key: 'Authorization', value: 'Bearer {{token}}' }, { key: 'X-Api-Key', value: '{{a}}:{{b}}' }], auth: { type: 'bearer', token: '{{t}}' } });
    expect(r.placeholders).toEqual([]);
    expect(r.request.headers![0]!.value).toBe('Bearer {{token}}');
    // what is typed beside a reference is a secret still
    expect(save({ headers: [{ key: 'Authorization', value: 'Bearer abc-{{token}}' }] }).request.headers![0]!.value).toBe('{{authorization}}');
  });

  it('takes the secrets of every kind of auth, and nothing else', () => {
    const auth = (a: HttpRequestSpec['auth']) => save({ auth: a }).request.auth as unknown as Record<string, unknown>;
    expect(auth({ type: 'hawk', id: 'me', key: 'typed' })).toEqual({ type: 'hawk', id: 'me', key: '{{hawkKey}}' });
    expect(auth({ type: 'httpsig', keyId: 'k1', privateKey: 'typed' })).toEqual({ type: 'httpsig', keyId: 'k1', privateKey: '{{privateKey}}' });
    expect(auth({ type: 'oauth2', grantType: 'token-exchange', tokenUrl: 'https://login.test/token', clientId: 'c', clientSecret: 's', privateKey: 'p', dpopKey: 'd', subjectToken: 't', subjectTokenType: 'jwt' })).toEqual({
      type: 'oauth2', grantType: 'token-exchange', tokenUrl: 'https://login.test/token', clientId: 'c', clientSecret: '{{clientSecret}}', privateKey: '{{privateKey}}', dpopKey: '{{dpopKey}}', subjectToken: '{{subjectToken}}', subjectTokenType: 'jwt',
    });
    expect(auth({ type: 'headers', headers: [{ key: 'X-Api-Key', value: 'typed' }, { key: 'X-Team', value: 'blue' }] })).toEqual({ type: 'headers', headers: [{ key: 'X-Api-Key', value: '{{xApiKey}}' }, { key: 'X-Team', value: 'blue' }] });
    expect(auth({ type: 'apiKey', key: 'X-Api-Key', value: 'typed', in: 'header' })).toMatchObject({ key: 'X-Api-Key', value: '{{apiKey}}' });
  });

  it('takes the secrets written into the address', () => {
    const r = save({ url: 'https://me:pw@x.test/a?q=1&api_key=typed&access_token={{t}}#top' });
    expect(r.request.url).toBe('https://me:{{password}}@x.test/a?q=1&api_key={{apiKey}}&access_token={{t}}#top');
    expect(r.placeholders.map((p) => p.where)).toEqual(['URL password', 'query api_key']);
    expect(save({ url: '{{baseUrl}}/a?q=a:b@c' }).request.url).toBe('{{baseUrl}}/a?q=a:b@c');
  });

  it('leaves the rest of a JSON body as it was written', () => {
    const content = '{ "id": 12345678901234567890, "n": {{count}}, "list": ["password", "x"],\n  "password": "a\\"b", "note": "say \\"token\\": \\"no\\"", "token": "{{t}}", "deep": {"client_secret" : "s"} }';
    const r = save({ body: { type: 'json', content } });
    expect((r.request.body as { content: string }).content).toBe(content.replace('"a\\"b"', '"{{password}}"').replace('"client_secret" : "s"', '"client_secret" : "{{clientSecret}}"'));
    expect(r.placeholders.map((p) => p.variable)).toEqual(['password', 'clientSecret']);
  });

  it('gives a new variable a name the request does not use', () => {
    expect(save({ url: '{{password}}/a', body: { type: 'json', content: '{"password":"x"}' } }).placeholders[0]!.variable).toBe('password2');
  });
});

describe('AsyncAPI export', () => {
  const conn = (id: string, name: string, data: Record<string, unknown>): LibraryItem => ({ id, name, data });
  it('keeps topics, servers and messages apart that look alike as names', () => {
    const { doc, text } = collectionToAsyncApi({ name: 'x' }, [
      conn('1', 'A', { url: 'kafka://a:9092', mode: 'kafka', topic: 'orders.created', message: '{"a":1}', savedMessages: [{ name: 'A', message: '{"b":1}' }, { name: 'A', message: '{"a":1}' }] }),
      conn('2', 'B', { url: 'kafka://b:9092', mode: 'kafka', topic: 'orders-created', message: '{"c":1}' }),
      conn('3', 'C', { url: 'kafka://b:9092', mode: 'kafka', topic: 'orders.created', message: '{"d":1}' }),
      conn('4', 'D', { url: 'kafka://b:9092', mode: 'kafka', topic: 'constructor', message: '{"e":1}' }),
    ]);
    expect(Object.values(doc.channels).map((c: any) => [c.address, c.servers.length, Object.keys(c.messages)])).toEqual([
      ['orders.created', 2, ['A', 'A_2', 'C']],
      ['orders-created', 1, ['B']],
      ['constructor', 1, ['D']],
    ]);
    const again = importAsyncApi(text).savedItems!.websocket.map((i) => (i.data as { topic?: string }).topic);
    expect(again).toEqual(expect.arrayContaining(['orders.created', 'orders-created', 'constructor']));
  });

  it('writes no password, and a variable in the host as a server variable', () => {
    const { doc, text, notes } = collectionToAsyncApi({ name: 'x' }, [
      conn('1', 'A', { url: 'mqtt://me:hunter2@broker.test:1883', mode: 'mqtt', topic: 't', message: '1' }),
      conn('2', 'B', { url: 'wss://{{host}}:8443/live?token=abc', mode: 'websocket', message: '1' }),
    ]);
    expect(text).not.toMatch(/hunter2|\bme:|token=abc/);
    expect(notes).toEqual(['broker.test:1883: the user name and password in its address were left out']);
    expect(Object.values(doc.servers)).toEqual([
      { host: 'broker.test:1883', protocol: 'mqtt' },
      { host: '{host}:8443', protocol: 'wss', variables: { host: { description: 'The TestPion variable {{host}}' } } },
    ]);
    expect(importAsyncApi(text).environment!.variables.map((v) => v.value)).toContain('wss://{{host}}:8443');
  });
});

it('a path sent to a model as metadata has no query values', () => {
  expect(applyPrivacy({ path: '/orders?customer=Zoe&page=2' }, 'metadata')).toEqual({ path: '/orders?customer=…&page=…' });
  expect(applyPrivacy({ path: '/orders?customer=Zoe' }, 'names')).toEqual({ path: '/orders' });
  expect(applyPrivacy({ path: '/orders?customer=Zoe' }, 'full')).toEqual({ path: '/orders?customer=Zoe' });
});

it('a replayed log keeps an author and drops an authorization', () => {
  const plan = accessLogToPlan([{ time: 1e12, method: 'GET', path: '/b?author=le+guin&auth=x&oauth_x=1' }], { baseUrl: 'http://localhost:1' });
  expect(plan.rows[0]!.path).toBe('/b?author=le+guin');
});
