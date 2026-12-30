import { expect, it, vi } from 'vitest';

// a page "on the internet" without the internet: the downloads are answered here, everything else is the real code
const asked: string[] = [];
vi.mock('../../packages/core/src/net/proxy.js', async (original) => ({
  ...(await original<object>()),
  netFetch: async (url: string) => {
    asked.push(url);
    if (url === 'https://203.0.113.7/scalar')
      return new Response(`<!doctype html><script>Scalar.createApiReference('#app', { sources: [{ title: 'Metadata', url: 'http://169.254.169.254/latest' }, { title: 'Local', url: 'http://localhost:4010/openapi.json' }, { title: 'Pets', url: '/pets.json' }] })</script>`);
    if (url === 'https://203.0.113.7/only-local') return new Response(`<!doctype html><script>Scalar.createApiReference('#app', { url: 'http://[::1]:4010/openapi.json' })</script>`);
    return new Response('{"openapi":"3.1.0","info":{"title":"Pets"},"paths":{}}');
  },
}));
const { fetchImportInputs, fetchImportText } = await import('../../packages/core/src/import/fetch-url.js');

it('a page on the internet does not make this computer ask its own network', async () => {
  const r = await fetchImportInputs('https://203.0.113.7/scalar');
  expect(r.inputs.map((i) => i.source)).toEqual(['https://203.0.113.7/pets.json']);
  expect(r.skipped).toMatchObject([{ path: 'Metadata', why: expect.stringMatching(/private network/) }, { path: 'Local', why: expect.stringMatching(/private network/) }]);
  await expect(fetchImportText('https://203.0.113.7/only-local')).rejects.toThrow(/private network/);
  expect(asked.filter((u) => /169\.254|localhost|::1/.test(u))).toEqual([]);
});
