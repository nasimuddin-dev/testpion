// A remote MCP server that asks for a sign-in, and the authorization server it names, both on localhost. Plain JavaScript
// (no build, no packages): the unit tests import it and the UI plan mcp-sign-in runs it as a program.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const read = (req) => new Promise((r) => { let b = ''; req.on('data', (d) => (b += d)).on('end', () => r(b)); });
const listen = (srv, port = 0) => new Promise((r) => srv.listen(port, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`)));

export async function startOAuthMcp({ port = 0, expiresIn = 3600, register = true } = {}) {
  const seen = { registrations: 0, authorize: [], token: [], authHeaders: [], mcp: 0, unauthorized: 0 };
  const codes = new Map();
  const valid = new Set();
  const refresh = new Set();
  let asUrl = '';
  let mcpUrl = '';
  const issue = () => {
    const access_token = `at-${randomUUID()}`;
    const refresh_token = `rt-${randomUUID()}`;
    valid.add(access_token);
    refresh.add(refresh_token);
    return { access_token, refresh_token, token_type: 'Bearer', expires_in: expiresIn, scope: 'tools:read' };
  };
  const as = createServer(async (req, res) => {
    const u = new URL(req.url, asUrl);
    const json = (code, v) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    seen.authHeaders.push(req.headers);
    if (u.pathname === '/.well-known/oauth-authorization-server')
      return json(200, { issuer: asUrl, authorization_endpoint: `${asUrl}/authorize`, token_endpoint: `${asUrl}/token`, ...(register ? { registration_endpoint: `${asUrl}/register` } : {}), response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'] });
    if (u.pathname === '/register') {
      const body = JSON.parse(await read(req));
      seen.registrations++;
      return json(201, { ...body, client_id: `client-${seen.registrations}` });
    }
    if (u.pathname === '/authorize') {
      const q = Object.fromEntries(u.searchParams);
      seen.authorize.push(q);
      const code = randomUUID();
      codes.set(code, q);
      const to = new URL(q.redirect_uri);
      to.searchParams.set('code', code);
      to.searchParams.set('state', q.state);
      return res.writeHead(302, { location: to.href }).end();
    }
    if (u.pathname === '/token') {
      const f = Object.fromEntries(new URLSearchParams(await read(req)));
      seen.token.push(f);
      if (f.grant_type === 'client_credentials') return json(200, issue());
      if (f.grant_type === 'refresh_token') return refresh.delete(f.refresh_token) ? json(200, issue()) : json(400, { error: 'invalid_grant' });
      const q = codes.get(f.code);
      codes.delete(f.code);
      const ok = q && q.code_challenge === createHash('sha256').update(f.code_verifier ?? '').digest('base64url');
      return ok ? json(200, issue()) : json(400, { error: 'invalid_grant' });
    }
    json(404, {});
  });
  const mcp = createServer(async (req, res) => {
    const json = (code, v, h = {}) => res.writeHead(code, { 'content-type': 'application/json', ...h }).end(v === undefined ? '' : JSON.stringify(v));
    if (req.url.startsWith('/.well-known/oauth-protected-resource')) return json(200, { resource: mcpUrl, authorization_servers: [asUrl], scopes_supported: ['tools:read'] });
    if (!valid.has((req.headers.authorization ?? '').replace(/^Bearer /, ''))) {
      seen.unauthorized++;
      return json(401, { error: 'unauthorized' }, { 'www-authenticate': `Bearer resource_metadata="${new URL('/.well-known/oauth-protected-resource', mcpUrl)}", scope="tools:read"` });
    }
    if (req.method !== 'POST') return json(405, undefined);
    seen.mcp++;
    const m = JSON.parse(await read(req));
    if (m.id === undefined) return res.writeHead(202).end();
    const ok = (result) => json(200, { jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') return ok({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'protected', version: '1' } });
    if (m.method === 'tools/list') return ok({ tools: [{ name: 'whoami', description: 'Says who is signed in', inputSchema: { type: 'object', properties: {} } }] });
    if (m.method === 'tools/call') return ok({ content: [{ type: 'text', text: 'signed in' }] });
    if (m.method === 'ping') return ok({});
    json(200, { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no such method' } });
  });
  asUrl = await listen(as);
  mcpUrl = `${await listen(mcp, port)}/mcp`;
  return {
    url: mcpUrl,
    issuer: asUrl,
    seen,
    /** Every access token stops working (the refresh tokens still do). */
    expire: () => valid.clear(),
    /** The refresh tokens stop working too. */
    revoke: () => (valid.clear(), refresh.clear()),
    close: () => Promise.all([as, mcp].map((s) => (s.closeAllConnections(), new Promise((r) => s.close(r))))),
  };
}

if (process.argv[2] === '--run') {
  const s = await startOAuthMcp({ port: Number(process.argv[3] ?? 0) });
  console.log(s.url);
}
