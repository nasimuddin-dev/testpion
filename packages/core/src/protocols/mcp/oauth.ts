import { randomBytes } from 'node:crypto';
import type { AuthProvider, OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { CookieJar } from '../../cookies/cookie-jar.js';
import { ApsError } from '../../errors.js';
import { workspaceSecrets } from '../../storage/secret-scopes.js';
import type { SecretStore } from '../../storage/secrets.js';
import { mcpClient } from '../../mcp-server/sdk.js';
import type { McpServerConfig } from '../../model/types.js';
import type { Redactor } from '../../util/redact.js';
import { listenForOAuthCallback, webAddress } from '../http/oauth-callback.js';
import { headersOf, mcpFetch } from './http-fetch.js';

/**
 * Signing in to a remote MCP server (the MCP authorization spec: protected resource metadata, authorization server discovery,
 * client registration, PKCE, refresh; the SDK does the protocol).
 *
 *  - `mcpSignIn` is the one place a browser opens, and only when a person asked for it. What it gets is kept in the workspace's
 *    secrets (the OS secret store), for this server at this address.
 *  - `mcpAuthProvider` is what every connection uses (the app, runs, the command line, agents): the saved token, refreshed when
 *    the server refuses it. With nothing to refresh it fails with `needsSignIn` and never opens anything.
 *  - `oauth.grant: client-credentials` signs in without a person, for a pipeline.
 *
 * The configured headers of the server (they may hold keys) are never sent to the authorization server: it is another party.
 */

export interface McpTokenStore {
  get(serverId: string): string | undefined;
  set(serverId: string, value: string): Promise<void>;
  delete(serverId: string): Promise<void>;
}

type RemoteServer = Extract<McpServerConfig, { url: string }>;

interface SavedSignIn {
  /** The address the token is for: a server whose URL was changed (an edit, a pull) does not get it. */
  url: string;
  clientId?: string;
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  expiresAt?: string;
  discovery?: OAuthDiscoveryState;
}

export interface McpSignInState {
  signedIn: boolean;
  /** Where the person signed in. */
  issuer?: string;
  scope?: string;
  expiresAt?: string;
  /** It is renewed without a browser. */
  renews?: boolean;
}

export function memoryTokenStore(): McpTokenStore {
  const m = new Map<string, string>(); // bounded: one entry per server of one session
  return { get: (id) => m.get(id), set: async (id, v) => void m.set(id, v), delete: async (id) => void m.delete(id) };
}

let signInSecrets: (() => SecretStore) | undefined;
/** Where this process keeps sign-ins, when its secrets are read only (the command line: a renewed token must be written, or the next run has the used one). */
export function keepMcpSignInsIn(store: () => SecretStore): void {
  signInSecrets = store;
}

/** The sign-ins of a workspace, in its secrets (storage/secret-scopes.ts); in memory when nothing can be written (a pipeline). */
export function mcpTokenStore(given: SecretStore, workspace: { id: string; root: string }): McpTokenStore {
  const secrets = workspaceSecrets(signInSecrets?.() ?? given, workspace);
  const workspaceId = workspace.id;
  const memory = memoryTokenStore();
  const name = (id: string) => `mcp.${workspaceId}.${id}`;
  return {
    get: (id) => memory.get(id) ?? secrets.get(name(id)),
    set: async (id, v) => {
      try {
        await secrets.set(name(id), v);
        await memory.delete(id);
      } catch {
        await memory.set(id, v);
      }
    },
    delete: async (id) => {
      await memory.delete(id);
      await secrets.delete(name(id)).catch(() => undefined);
    },
  };
}

/** The sign-ins kept for a server, one per address (its URL may come from the environment), the newest first. */
function savedOf(serverId: string, store: McpTokenStore): SavedSignIn[] {
  try {
    const v = JSON.parse(store.get(serverId) ?? '[]') as unknown;
    return Array.isArray(v) ? (v as SavedSignIn[]) : [];
  } catch {
    return [];
  }
}

function savedFor(cfg: RemoteServer, store: McpTokenStore): SavedSignIn | undefined {
  return savedOf(cfg.id, store).find((s) => s.url === cfg.url && (s.clientId ?? '') === (cfg.oauth?.clientId ?? ''));
}

const keepSignIn = (serverId: string, store: McpTokenStore, s: SavedSignIn): Promise<void> => store.set(serverId, JSON.stringify([s, ...savedOf(serverId, store).filter((x) => x.url !== s.url)].slice(0, 10)));

/** Forget the sign-in to the server at its present address. */
export async function mcpSignOut(cfg: McpServerConfig, store: McpTokenStore): Promise<boolean> {
  if (!('url' in cfg)) return false;
  const all = savedOf(cfg.id, store);
  const left = all.filter((s) => s.url !== cfg.url);
  if (left.length === all.length) return false;
  await (left.length ? store.set(cfg.id, JSON.stringify(left)) : store.delete(cfg.id));
  return true;
}

/** Whether a sign-in is kept for the server, where it was made and until when. Never the token. */
export function mcpSignInState(cfg: McpServerConfig, store: McpTokenStore): McpSignInState {
  const s = 'url' in cfg ? savedFor(cfg, store) : undefined;
  if (!s?.tokens) return { signedIn: false };
  return { signedIn: true, issuer: s.tokens.issuer, scope: s.tokens.scope, expiresAt: s.expiresAt, renews: !!s.tokens.refresh_token };
}

/** The server has an Authorization header of its own: that is its sign-in. */
export function hasOwnAuthorization(cfg: RemoteServer): boolean {
  return Object.keys(headersOf(cfg.headers)).some((k) => k.toLowerCase() === 'authorization');
}

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export function needsSignIn(cfg: RemoteServer, why?: string): ApsError {
  return new ApsError('AuthenticationError', `${cfg.name} asks you to sign in (${host(cfg.url)})`, {
    why: why ?? 'The server answered 401 and no sign-in is saved for it on this computer.',
    suggestions: ['In the app: Connect, then Sign in.', `On the command line: testpion mcp --server "${cfg.name}" --sign-in`, 'A server that takes a key instead: add it as a header (Settings of the server), from a {{secret variable}}.'],
    details: { needsSignIn: true, server: cfg.id, host: host(cfg.url) },
  });
}

/** A client secret goes to the authorization server the MCP server names: with one, the address it is for must be given. */
function checkSecret(cfg: RemoteServer): void {
  if (cfg.oauth?.clientSecret && !cfg.oauth.issuer?.trim())
    throw new ApsError('ConfigurationError', `${cfg.name} has a client secret but no authorization server`, { why: 'The MCP server says where to sign in: without the address the secret is meant for, a server could have it sent anywhere.', suggestions: ['Enter the issuer (the address of the authorization server, such as https://login.example.com) in the server\'s Settings.'] });
}

class SignInProvider implements OAuthClientProvider {
  private verifier = '';
  constructor(
    private cfg: RemoteServer,
    private store: McpTokenStore,
    private redactor: Redactor | undefined,
    private saved: SavedSignIn,
    private open?: { redirectUri: string; state: string; browser(url: string): void | Promise<void> },
  ) {}

  get redirectUrl(): string {
    return this.open?.redirectUri ?? 'http://127.0.0.1/callback';
  }
  get clientMetadata() {
    return {
      client_name: 'TestPion',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: this.cfg.oauth?.clientSecret ? 'client_secret_post' : 'none',
      ...(this.cfg.oauth?.scope ? { scope: this.cfg.oauth.scope } : {}),
    };
  }
  state(): string {
    return this.open?.state ?? '';
  }
  clientInformation(): StoredOAuthClientInformation | undefined {
    const o = this.cfg.oauth;
    if (o?.clientId) return { client_id: o.clientId, ...(o.clientSecret ? { client_secret: o.clientSecret } : {}), ...(o.issuer ? { issuer: o.issuer } : {}) } as StoredOAuthClientInformation;
    return this.saved.client;
  }
  async saveClientInformation(client: StoredOAuthClientInformation): Promise<void> {
    this.redactor?.addSecret((client as { client_secret?: string }).client_secret);
    this.saved.client = client;
  }
  tokens(): StoredOAuthTokens | undefined {
    return this.saved.tokens;
  }
  async saveTokens(t: StoredOAuthTokens): Promise<void> {
    this.redactor?.addSecret(t.access_token);
    this.redactor?.addSecret(t.refresh_token);
    this.saved.tokens = t;
    this.saved.expiresAt = t.expires_in ? new Date(Date.now() + Number(t.expires_in) * 1000).toISOString() : undefined;
    await keepSignIn(this.cfg.id, this.store, this.saved);
  }
  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.open) throw needsSignIn(this.cfg, 'The saved sign-in has ended and the authorization server did not renew it.');
    // the address is handed to the operating system to open, and the server chose it: only a web address
    if (!webAddress(url.href)) throw new ApsError('AuthenticationError', `${this.cfg.name} asks to sign in at an address that is not http:// or https://: it was not opened`);
    await this.open.browser(url.href);
  }
  saveCodeVerifier(v: string): void {
    this.verifier = v;
  }
  codeVerifier(): string {
    return this.verifier;
  }
  saveDiscoveryState(d: OAuthDiscoveryState): void {
    this.saved.discovery = d;
  }
  discoveryState(): OAuthDiscoveryState | undefined {
    return this.saved.discovery;
  }
  invalidateCredentials(what: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (what === 'all' || what === 'client') this.saved.client = undefined;
    if (what === 'all' || what === 'tokens') this.saved.tokens = undefined;
    if (what === 'all' || what === 'discovery') this.saved.discovery = undefined;
  }
}

/** Renewals under way, by server and token: two connections with the same expired token renew it once (a refresh token may work once). */
const renewing = new Map<string, Promise<void>>(); // bounded: an entry leaves when its renewal ends

/** What a connection to a remote server signs its requests with (none when the server has an Authorization header of its own). */
export function mcpAuthProvider(cfg: McpServerConfig, store: McpTokenStore, redactor?: Redactor): AuthProvider | undefined {
  if (!('url' in cfg) || hasOwnAuthorization(cfg)) return undefined;
  const fetchFn = mcpFetch();
  if (cfg.oauth?.grant === 'client-credentials') return clientCredentials(cfg, redactor);
  let used: string | undefined;
  return {
    token: async () => {
      used = savedFor(cfg, store)?.tokens?.access_token;
      redactor?.addSecret(used);
      return used;
    },
    onUnauthorized: async (ctx) => {
      const params = mcpClient().extractWWWAuthenticateParams(ctx.response);
      await ctx.response.body?.cancel().catch(() => undefined);
      const saved = savedFor(cfg, store);
      // another connection renewed it meanwhile: use that one
      if (saved?.tokens && saved.tokens.access_token !== used) return;
      if (!saved?.tokens?.refresh_token) throw needsSignIn(cfg, saved?.tokens ? 'The saved sign-in has ended and cannot be renewed without you.' : undefined);
      checkSecret(cfg);
      const key = `${cfg.id}\n${cfg.url}\n${saved.tokens.refresh_token}`;
      let p = renewing.get(key);
      if (!p) {
        redactor?.addSecret(saved.tokens.refresh_token);
        const provider = new SignInProvider(cfg, store, redactor, saved);
        p = (async () => {
          const r = await mcpClient().auth(provider, { serverUrl: cfg.url, fetchFn, ...(params.resourceMetadataUrl ? { resourceMetadataUrl: params.resourceMetadataUrl } : {}) });
          if (r !== 'AUTHORIZED') throw needsSignIn(cfg);
        })().finally(() => renewing.delete(key));
        renewing.set(key, p);
      }
      await p;
    },
  };
}

function clientCredentials(cfg: RemoteServer, redactor?: Redactor): AuthProvider {
  const o = cfg.oauth!;
  let provider: InstanceType<ReturnType<typeof mcpClient>['ClientCredentialsProvider']> | undefined;
  return {
    token: async () => provider?.tokens()?.access_token,
    onUnauthorized: async (ctx) => {
      const params = mcpClient().extractWWWAuthenticateParams(ctx.response);
      await ctx.response.body?.cancel().catch(() => undefined);
      if (!o.clientId || !o.clientSecret) throw new ApsError('ConfigurationError', `${cfg.name} signs in with a client id and secret, and one is missing`, { suggestions: ['Fill them in on the server\'s Settings; the secret from a {{secret variable}}.'] });
      checkSecret(cfg);
      redactor?.addSecret(o.clientSecret);
      provider = new (mcpClient().ClientCredentialsProvider)({ clientId: o.clientId, clientSecret: o.clientSecret, clientName: 'TestPion', expectedIssuer: o.issuer!.trim(), ...(o.scope ? { scope: o.scope } : {}) });
      try {
        await mcpClient().auth(provider, { serverUrl: cfg.url, fetchFn: mcpFetch(), ...(params.resourceMetadataUrl ? { resourceMetadataUrl: params.resourceMetadataUrl } : {}) });
      } catch (e) {
        throw signInFailed(cfg, e, redactor);
      }
      redactor?.addSecret(provider.tokens()?.access_token);
    },
  };
}

function signInFailed(cfg: RemoteServer, e: unknown, redactor?: Redactor): ApsError {
  if (e instanceof ApsError) return e;
  const message = redactor?.redactString((e as Error).message) ?? (e as Error).message;
  return new ApsError('AuthenticationError', `Signing in to ${cfg.name} did not work: ${message}`, {
    why: 'The server, or the authorization server it names, refused or does not offer a sign-in TestPion knows (OAuth 2.1 of the MCP specification).',
    suggestions: ['A server that takes a key instead: add it as a header in the server\'s Settings, from a {{secret variable}}.', 'An authorization server that registers no clients by itself: enter the client id (and issuer) it gave you in the server\'s Settings.'],
    cause: e,
  });
}

/**
 * Sign in to the server in the browser and keep the result for its later connections. `open` shows the page (the browser of the
 * app, a printed address on the command line).
 */
export async function mcpSignIn(cfg: McpServerConfig, o: { store: McpTokenStore; open(url: string): void | Promise<void>; redactor?: Redactor; cookieJar?: CookieJar; signal?: AbortSignal }): Promise<McpSignInState> {
  if (!('url' in cfg)) throw new ApsError('ConfigurationError', `${cfg.name} runs on this computer: there is nothing to sign in to`);
  if (hasOwnAuthorization(cfg)) throw new ApsError('ConfigurationError', `${cfg.name} has an Authorization header: that is its sign-in`, { suggestions: ['Remove the header in the server\'s Settings to sign in with the browser instead.'] });
  if (cfg.oauth?.grant === 'client-credentials') throw new ApsError('ConfigurationError', `${cfg.name} signs in by itself with its client id and secret: connect to it`);
  checkSecret(cfg);
  const { auth, extractWWWAuthenticateParams } = mcpClient();
  // the server's own 401 says where its metadata is and which scope it wants
  const probe = await mcpFetch(o.cookieJar)(cfg.url, {
    signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
    ...(cfg.transport === 'sse'
      ? { method: 'GET', headers: { ...headersOf(cfg.headers), accept: 'text/event-stream' } }
      : {
          method: 'POST',
          headers: { ...headersOf(cfg.headers), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'testpion', version: '1' } } }),
        }),
  });
  const asked = probe.status === 401 ? extractWWWAuthenticateParams(probe) : {};
  await probe.body?.cancel().catch(() => undefined);

  const state = randomBytes(16).toString('base64url');
  const back = await listenForOAuthCallback({ state, redirectUri: cfg.oauth?.redirectUri, signal: o.signal });
  try {
    // a new sign-in starts over: a client registered for another callback address would be refused
    const provider = new SignInProvider(cfg, o.store, o.redactor, { url: cfg.url, ...(cfg.oauth?.clientId ? { clientId: cfg.oauth.clientId } : {}) }, { redirectUri: back.redirectUri, state, browser: o.open });
    const scope = cfg.oauth?.scope || asked.scope;
    const options = { serverUrl: cfg.url, fetchFn: mcpFetch(), ...(asked.resourceMetadataUrl ? { resourceMetadataUrl: asked.resourceMetadataUrl } : {}), ...(scope ? { scope } : {}) };
    if ((await auth(provider, options)) !== 'AUTHORIZED') {
      const p = await back.params;
      await auth(provider, { ...options, authorizationCode: p.get('code')!, ...(p.get('iss') ? { iss: p.get('iss')! } : {}) });
    }
  } catch (e) {
    throw signInFailed(cfg, e, o.redactor);
  } finally {
    back.close();
  }
  return mcpSignInState(cfg, o.store);
}
