import { describe, expect, it } from 'vitest';
import * as YAML from 'yaml';
import { scanFileText, stripFileText } from '../../packages/core/src/git/staged-secrets.js';

// A signing secret typed into the `key` of a jwt check is a secret like any other: the commit check refuses it, in a test
// file and in a saved request, and what a key may otherwise be (a variable, a public key, an address) is left alone.
const test = (key: string) => `name: t\ntests:\n  - name: token\n    type: http\n    request: { url: "https://api.example.com" }\n    assertions: [{ type: jwt, path: $.token, key: ${key} }]\n`;

describe('the key of a jwt check', () => {
  it('is a secret when typed into a test file, and the fix keeps the file readable', () => {
    for (const key of ['my-signing-secret', '"my-signing-secret"', 'base64:c2VjcmV0LXNpZ25pbmc=']) {
      const r = stripFileText('tests/t.yaml', test(key));
      expect(r.findings.map((f) => [f.confidence, f.variable]), key).toEqual([['high', '{{jwtSecret}}']]);
      expect(r.text).not.toContain('signing-secret');
      expect(YAML.parse(r.text).tests[0].assertions[0].key).toBe('{{jwtSecret}}');
    }
  });

  it('is left alone when it is a variable, a public key or an address', () => {
    for (const key of ['"{{jwtSecret}}"', 'https://auth.example.com/.well-known/jwks.json', '"-----BEGIN PUBLIC KEY-----\\nMFkw\\n-----END PUBLIC KEY-----"', '{ kty: RSA, n: abc, e: AQAB }', `'{"keys":[]}'`])
      expect(scanFileText('tests/t.yaml', test(key)), key).toEqual([]);
  });

  it('is a secret in the checks of a saved request', () => {
    const collection = { id: 'c', name: 'API', variables: [], items: [{ kind: 'request', id: 'r', name: 'Token', request: { method: 'GET', url: 'https://api.example.com' }, assertions: [{ type: 'jwt', key: 'my-signing-secret' }] }] };
    const r = stripFileText('collections/c.json', JSON.stringify(collection));
    expect(r.findings.map((f) => f.confidence)).toEqual(['high']);
    expect(r.text).toContain('{{jwtSecret}}');
    expect(r.text).not.toContain('my-signing-secret');
  });
});
