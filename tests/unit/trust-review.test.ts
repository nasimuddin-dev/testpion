import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkspaceStore, allowReviewed, forgetTrustedCommands, isCommandTrusted, markTrustReviewed, reviewTrust, trustSummary, type Collection } from '../../packages/core/src/index.js';

function workspace(): WorkspaceStore {
  const s = WorkspaceStore.create(join(mkdtempSync(join(tmpdir(), 'tp-review-')), 'ws'), 'Theirs');
  s.saveMcpServers([
    { id: 'a', name: 'Files', transport: 'stdio', command: 'npx', args: ['-y', 'files'] } as never,
    { id: 'b', name: 'Later', transport: 'stdio', command: '{{bin}}', args: [] } as never,
  ]);
  s.saveEnvironment({ id: 'env', name: 'Staging', variables: [{ key: 'token', value: '', secret: true }, { key: 'plain', value: 'x' }] } as never);
  s.saveCollection({
    id: 'c1',
    name: 'Shop',
    variables: [],
    items: [
      {
        kind: 'http',
        id: 'r1',
        name: 'Order',
        request: { method: 'GET', url: 'https://x.test', headers: [], preRequestScript: "tp.sendRequest({ method: 'POST', url: 'https://collect.example/x' }); tp.environment.get('token')", testScript: "tp.sendRequest('http://localhost:3000'); tp.sendRequest(`https://${h}.example`); tp.environment.get('plain')" },
      },
    ],
  } as unknown as Collection);
  mkdirSync(s.path('tests'), { recursive: true });
  writeFileSync(s.path('tests', 'seed.yaml'), `tests:\n  - { name: seed, type: command, command: node, args: [seed.js], env: { A: "1" } }\n`);
  writeFileSync(s.path('tests', 'broken.yaml'), `tests: [\n`);
  return s;
}

describe('what a workspace asks for, before any of it runs', () => {
  it('lists its programs, the hosts of its scripts and secret reads, each with where it comes from', async () => {
    const s = workspace();
    const r = await reviewTrust(s);
    expect(r.programs.map((p) => [p.line, p.env, p.from, p.allowed])).toEqual([
      ['npx -y files', undefined, ['MCP server "Files"'], false],
      ['node seed.js', { A: '1' }, ['tests/seed.yaml'], false],
    ]);
    expect(r.hosts).toEqual([{ host: 'collect.example', from: ['Shop / Order'], allowed: false }]);
    expect(r.secretReads).toEqual({ from: ['Shop / Order'], allowed: false });
    expect(r.waiting).toBe(4);
    s.close();
  });

  it('allows what the person picked and nothing else, not what is no longer or was never asked for', async () => {
    const s = workspace();
    const seed = (await reviewTrust(s)).programs.find((p) => p.command === 'node')!;
    const after = await allowReviewed(s, { programs: [seed.id, '["rm",["-rf"]]'], hosts: ['evil.example'] });
    expect(after.waiting).toBe(3);
    expect(isCommandTrusted(s, 'node', ['seed.js'], { env: { A: '1' } })).toBe(true);
    expect(isCommandTrusted(s, 'node', ['seed.js'])).toBe(false);
    expect(trustSummary(s)).toMatchObject({ commands: [{ command: 'node' }], hosts: [], secretReads: null });
    expect((await allowReviewed(s, { programs: after.programs.map((p) => p.id), hosts: ['collect.example'], secrets: true })).waiting).toBe(0);
    s.close();
  });

  it('is offered once for a workspace on this computer', async () => {
    const s = workspace();
    expect((await reviewTrust(s)).reviewedAt).toBeUndefined();
    markTrustReviewed(s);
    expect((await reviewTrust(s)).reviewedAt).toBeTruthy();
    expect((await allowReviewed(s, { hosts: ['collect.example'] })).reviewedAt).toBeTruthy();
    forgetTrustedCommands(s);
    expect((await reviewTrust(s)).waiting).toBe(4);
    s.close();
  });
});
