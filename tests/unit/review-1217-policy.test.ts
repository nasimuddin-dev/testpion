// Review of 2026-12-17, the network policy and OAuth 2.0: provider addresses and proxies written as an address, the promise
// form of the name lookup, the authorization URL that is opened, and what a cached token is kept under.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import dns from 'node:dns';
import { createServer, type Server } from 'node:http';
import { applyAuth, clearTokenCache, executeHttp, NetConfig, setNetworkPolicy, type AuthConfig } from '../../packages/core/src/index.js';
import { assertLiteralAllowed } from '../../packages/core/src/net/policy.js';

let provider: Server;
let base = '';
let hits: string[] = [];
beforeAll(async () => {
  let n = 0;
  provider = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hits.push(`${req.method} ${req.url}`);
      const f = new URLSearchParams(body);
      const bad = (f.has('client_secret') && f.get('client_secret') !== 'right') || (f.has('password') && f.get('password') !== 'right');
      if (bad) return void res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"invalid_client"}');
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: `token-${++n}`, token_type: 'Bearer', expires_in: 3600 }));
    });
  });
  await new Promise<void>((r) => provider.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
});
afterAll(async () => {
  provider.closeAllConnections();
  await new Promise<void>((r) => provider.close(() => r()));
});
beforeEach(() => {
  hits = [];
  clearTokenCache();
});
afterEach(() => setNetworkPolicy({ blockPrivateNetworks: false, allowHosts: [], allowProcesses: true }));

const token = async (auth: Partial<Extract<AuthConfig, { type: 'oauth2' }>>, ctx: Parameters<typeof applyAuth>[3] = {}) => {
  const headers = new Headers();
  await applyAuth({ type: 'oauth2', grantType: 'client_credentials', tokenUrl: `${base}/token`, clientId: 'app', ...auth } as AuthConfig, headers, new URL('https://api.example.com/'), ctx);
  return headers.get('authorization');
};
const blocked = /Blocked by the network policy/;

describe('where private networks are blocked, an address written out is refused wherever a connection is made', () => {
  it('the OAuth 2.0 token URL, device URL, issuer and token exchange', async () => {
    setNetworkPolicy({ blockPrivateNetworks: true });
    await expect(token({ clientSecret: 'right' })).rejects.toThrow(blocked);
    await expect(token({ grantType: 'token-exchange', subjectToken: 'subject' })).rejects.toThrow(blocked);
    await expect(token({ grantType: 'device_code', deviceUrl: `${base}/device`, tokenUrl: 'https://login.example.com/token' })).rejects.toThrow(blocked);
    await expect(token({ tokenUrl: '', issuer: base })).rejects.toThrow(blocked);
    expect(hits).toEqual([]);
    // the administrator's allow-list still lets one through
    setNetworkPolicy({ allowHosts: ['127.0.0.1'] });
    expect(await token({ clientSecret: 'right' })).toMatch(/^Bearer token-/);
  });

  it('a request’s own proxy', async () => {
    setNetworkPolicy({ blockPrivateNetworks: true });
    await expect(executeHttp({ method: 'GET', url: 'http://93.184.216.34/x', settings: { proxy: base } }, { timeoutMs: 5000 })).rejects.toThrow(blocked);
    expect(hits).toEqual([]);
  });

  it('the proxy of the settings', () => {
    const net = new NetConfig();
    setNetworkPolicy({ blockPrivateNetworks: true });
    for (const url of ['http://10.0.0.5:3128', 'http://127.0.0.1:8888', 'http://[::1]:8888', 'http://localhost:8888', 'http://169.254.169.254'])
      expect(() => net.setProxy({ mode: 'custom', url }), url).toThrow(blocked);
    expect(net.settings.mode).toBe('env'); // nothing was applied
    expect(() => net.setProxy({ mode: 'custom', url: 'http://proxy.example.com:3128' })).not.toThrow();
    setNetworkPolicy({ allowHosts: ['10.0.0.5'] });
    expect(() => net.setProxy({ mode: 'custom', url: 'http://10.0.0.5:3128' })).not.toThrow();
    net.dispose();
  });

  it('on the desktop a proxy on this computer is fine', () => {
    const net = new NetConfig();
    expect(() => net.setProxy({ mode: 'custom', url: 'http://127.0.0.1:8888' })).not.toThrow();
    expect(() => assertLiteralAllowed('http://127.0.0.1:8888')).not.toThrow();
    net.dispose();
  });

  it('the promise form of the name lookup (what gRPC resolves with) refuses private answers too', async () => {
    const before = await dns.promises.lookup('localhost');
    expect(before.address).toBeTruthy();
    setNetworkPolicy({ blockPrivateNetworks: true });
    await expect(dns.promises.lookup('localhost')).rejects.toThrow(blocked);
    await expect(dns.promises.lookup('localhost', { all: true })).rejects.toThrow(blocked);
    setNetworkPolicy({ allowHosts: ['localhost'] });
    expect((await dns.promises.lookup('localhost')).address).toBe(before.address);
    setNetworkPolicy({ blockPrivateNetworks: false, allowHosts: [] });
    expect((await dns.promises.lookup('localhost', { all: true })).length).toBeGreaterThan(0);
  });
});

describe('the authorization URL of the authorization code grant', () => {
  it('is opened only when it is a web address', async () => {
    const opened: string[] = [];
    const openExternal = (url: string) => void opened.push(url);
    for (const authUrl of ['file:///C:/Windows/System32/calc.exe', 'file://server/share/x', 'ms-settings:privacy', 'javascript:alert(1)', 'not a url'])
      await expect(token({ grantType: 'authorization_code', authUrl }, { openExternal }), authUrl).rejects.toThrow(/must be an http:\/\/ or https:\/\/ address/);
    expect(opened).toEqual([]);
    expect(hits).toEqual([]);
  });
});

describe('a cached token', () => {
  it('is not the answer to another client secret or password', async () => {
    expect(await token({ clientSecret: 'right' })).toBe('Bearer token-1'.replace('1', (await token({ clientSecret: 'right' }))!.split('-')[1]!));
    const asked = hits.length;
    expect(asked).toBe(1); // the second one came from the cache
    await expect(token({ clientSecret: 'wrong' })).rejects.toThrow(/token request failed with HTTP 401/);
    expect(hits.length).toBe(asked + 1);
    // the password grant: the same user with a wrong password is asked, and refused
    await token({ grantType: 'password', username: 'ann', password: 'right' });
    await expect(token({ grantType: 'password', username: 'ann', password: 'wrong' })).rejects.toThrow(/HTTP 401/);
  });

  it('of one session is not handed to another', async () => {
    const first = await token({ clientSecret: 'right' });
    const other = new NetConfig();
    const theirs = await other.run(() => token({ clientSecret: 'right' }));
    expect(theirs).not.toBe(first);
    expect(hits.length).toBe(2);
    // and each keeps its own
    expect(await token({ clientSecret: 'right' })).toBe(first);
    expect(await other.run(() => token({ clientSecret: 'right' }))).toBe(theirs);
    expect(hits.length).toBe(2);
    other.dispose();
  });
});
