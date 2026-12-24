import { afterEach, describe, expect, it } from 'vitest';
import { McpSession, Redactor, mcpSignIn, mcpSignInState, mcpSignOut, memoryTokenStore, type McpServerConfig } from '../../packages/core/src/index.js';
// @ts-expect-error a plain JavaScript helper (the UI plan runs it as a program)
import { startOAuthMcp } from '../helpers-oauth-mcp.mjs';

type Remote = Extract<McpServerConfig, { url: string }>;
const open: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((x) => x.close()));
});
const start = async (o = {}) => {
  const s = await startOAuthMcp(o);
  open.push(s);
  return s;
};
const config = (url: string, more: Partial<Remote> = {}): Remote => ({ id: 'remote', name: 'Remote', transport: 'streamable-http', url, ...more }) as Remote;
/** The person's browser: opens the page and follows it back to the app. */
const browser = async (url: string) => void (await fetch(url)).status;
const call = async (cfg: Remote, tokens = memoryTokenStore(), redactor?: Redactor) => {
  const s = new McpSession(cfg, redactor, { tokens });
  open.push(s);
  await s.connect(5000);
  return (await s.callTool('whoami', {})).content;
};
const signedIn = [{ type: 'text', text: 'signed in' }];

describe('sign-in to a remote MCP server', () => {
  it('without a sign-in: says so, registers nothing and opens nothing', async () => {
    const srv = await start();
    const e = await call(config(srv.url)).catch((x) => x);
    expect(e.kind).toBe('AuthenticationError');
    expect(e.details).toMatchObject({ needsSignIn: true, server: 'remote' });
    expect(srv.seen).toMatchObject({ registrations: 0, authorize: [] });
  });

  it('signs in with PKCE, keeps it, and every later connection uses it', async () => {
    const srv = await start();
    const tokens = memoryTokenStore();
    const cfg = config(srv.url);
    const state = await mcpSignIn(cfg, { store: tokens, open: browser });
    expect(state).toMatchObject({ signedIn: true, renews: true, scope: 'tools:read' });
    expect(state.issuer?.replace(/\/$/, '')).toBe(srv.issuer);
    expect(srv.seen.authorize[0]).toMatchObject({ code_challenge_method: 'S256', scope: 'tools:read', resource: srv.url });
    expect(await call(cfg, tokens)).toEqual(signedIn);
    expect(await call(cfg, tokens)).toEqual(signedIn);
    expect(srv.seen.authorize).toHaveLength(1);
    expect(await mcpSignOut(cfg, tokens)).toBe(true);
    expect(mcpSignInState(cfg, tokens)).toEqual({ signedIn: false });
  });

  it('renews an ended token once for connections made at the same time; asks again when it cannot be renewed', async () => {
    const srv = await start();
    const tokens = memoryTokenStore();
    const cfg = config(srv.url);
    await mcpSignIn(cfg, { store: tokens, open: browser });
    srv.expire();
    expect(await Promise.all([call(cfg, tokens), call(cfg, tokens), call(cfg, tokens)])).toEqual([signedIn, signedIn, signedIn]);
    expect(srv.seen.token.filter((t: { grant_type: string }) => t.grant_type === 'refresh_token')).toHaveLength(1);
    srv.revoke();
    const e = await call(cfg, tokens).catch((x) => x);
    expect(e.details).toMatchObject({ needsSignIn: true });
    expect(srv.seen.authorize).toHaveLength(1);
  });

  it('the token goes to its own address only, and the server\'s headers never to the authorization server', async () => {
    const srv = await start();
    const other = await start();
    const tokens = memoryTokenStore();
    const cfg = config(srv.url, { headers: [{ key: 'x-api-key', value: 'top-secret' }] });
    await mcpSignIn(cfg, { store: tokens, open: browser });
    srv.expire();
    expect(await call(cfg, tokens)).toEqual(signedIn);
    expect(srv.seen.authHeaders.some((h: Record<string, string>) => 'x-api-key' in h)).toBe(false);
    // the same server moved to another address (a pull): it does not get the token
    const e = await call({ ...cfg, url: other.url }, tokens).catch((x) => x);
    expect(e.details).toMatchObject({ needsSignIn: true });
    expect(mcpSignInState(cfg, tokens).signedIn).toBe(true);
  });

  it('client credentials: no browser; a secret needs the address it is for, and goes nowhere else', async () => {
    const srv = await start();
    const redactor = new Redactor([]);
    const oauth = { grant: 'client-credentials' as const, clientId: 'ci', clientSecret: 's3cret-value', issuer: srv.issuer };
    expect(await call(config(srv.url, { oauth }), undefined, redactor)).toEqual(signedIn);
    expect(srv.seen.authorize).toHaveLength(0);
    const { issuer: _i, ...noIssuer } = oauth;
    expect((await call(config(srv.url, { oauth: noIssuer })).catch((x) => x)).message).toMatch(/no authorization server/);
    const before = srv.seen.token.length;
    const e = await call(config(srv.url, { oauth: { ...oauth, issuer: 'https://login.example.com' } })).catch((x) => x);
    expect(e.kind).toBe('AuthenticationError');
    expect(srv.seen.token).toHaveLength(before);
  });

  it('cancelling ends the wait; an authorization server that registers no clients is explained', async () => {
    const srv = await start();
    const ctrl = new AbortController();
    const p = mcpSignIn(config(srv.url), { store: memoryTokenStore(), open: () => ctrl.abort(), signal: ctrl.signal });
    await expect(p).rejects.toMatchObject({ kind: 'CancelledError' });
    const closed = await start({ register: false });
    const e = await mcpSignIn(config(closed.url), { store: memoryTokenStore(), open: browser }).catch((x) => x);
    expect(e.suggestions.join(' ')).toMatch(/client id/);
    // an Authorization header is the server's sign-in already
    const own = config(srv.url, { headers: [{ key: 'Authorization', value: 'Bearer x' }] });
    await expect(mcpSignIn(own, { store: memoryTokenStore(), open: browser })).rejects.toThrow(/Authorization header/);
  });
});
