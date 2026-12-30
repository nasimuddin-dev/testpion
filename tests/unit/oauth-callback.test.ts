import { request } from 'node:http';
import { describe, expect, it } from 'vitest';
import { listenForOAuthCallback } from '../../packages/core/src/protocols/http/oauth-callback.js';

/** A request with the address exactly as given (fetch would tidy it). */
const get = (port: number, path: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    })
      .on('error', reject)
      .end();
  });

describe('waiting for the browser to come back from a sign-in', () => {
  it('goes on waiting after an address that is no URL, and takes the answer', async () => {
    const back = await listenForOAuthCallback({ state: 's1' });
    const port = Number(new URL(back.redirectUri).port);
    expect((await get(port, '//')).status).toBe(404);
    expect((await get(port, '/favicon.ico')).status).toBe(404);
    const page = await get(port, '/callback?code=c1&state=s1');
    expect(page.body).toContain('Authorization complete');
    expect((await back.params).get('code')).toBe('c1');
  });

  it.each([
    ['another state', 'code=c1&state=other', /state mismatch/],
    ['a refusal', 'error=access_denied&state=s1', /access_denied/],
  ])('says failed for %s', async (_what, query, error) => {
    const back = await listenForOAuthCallback({ state: 's1' });
    const page = await get(Number(new URL(back.redirectUri).port), `/callback?${query}`);
    expect(page.body).toContain('Authorization failed');
    await expect(back.params).rejects.toThrow(error);
  });
});
