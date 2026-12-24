import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { checkedSource, sharedPrompts, sharedSourceProblems } from '../../packages/core/src/index.js';
import { testFileOfInput } from '../../packages/core/src/runner/test-from-ref.js';
import { runCli } from '../helpers.js';

// Saved AI prompts shared from another workspace (workspace.json `shared`, kind prompts): listed and used here, changed there.
const home = mkdtempSync(join(tmpdir(), 'tp-shared-prompts-'));
const be = new Backend({ appDir: home, emit: () => undefined });
afterAll(async () => {
  await be.dispose();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

describe('saved AI prompts shared from another workspace', () => {
  const other = join(dirname(be.ws.root), 'platform-ai');
  const file = join(other, 'library', 'ai-prompts.json');
  mkdirSync(join(other, 'library'), { recursive: true });
  writeFileSync(join(other, 'workspace.json'), JSON.stringify({ schemaVersion: '1.0', id: 'pa', name: 'Platform AI' }));
  const data = { provider: 'mock', model: 'mock', prompt: 'Summarise {{text}}', evaluators: [{ type: 'contains', value: 'x' }] };
  writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: '1.0',
      folders: [],
      items: [
        { id: 'p1', name: 'Summary', folder: 'Team', data },
        { id: 7, name: 'broken' },
      ],
    }),
  );
  // (never shared: it belongs to that workspace)
  writeFileSync(join(other, 'library', 'monitors.json'), JSON.stringify({ items: [{ id: 'm', name: 'M', data: {} }] }));
  const rel = relative(be.ws.root, other).split('\\').join('/');

  it('is found by default, listed read-only, and never part of the own list', async () => {
    const r = (await be.invoke('ws.shareAdd', { path: rel })) as { shared: Array<{ kinds: string[] }>; prompts: unknown };
    expect(r.shared[0]!.kinds).toEqual(['prompts']);
    expect(r.prompts).toEqual([{ name: 'Summary', from: 'platform-ai' }]);
    expect(await be.invoke('ws.sharedPrompts', {})).toEqual([{ id: 'shared:platform-ai:p1', name: 'Summary', folder: 'Team', data, shared: 'platform-ai' }]);
    const own = (await be.invoke('lib.get', { kind: 'ai-prompts' })) as { items: Array<{ id: string }> };
    expect(own.items.some((i) => i.id.startsWith('shared:'))).toBe(false);
  });

  it('is saved as a test of this workspace', async () => {
    const f = testFileOfInput(be.ws, { ref: { kind: 'saved', library: 'ai-prompts', itemId: 'shared:platform-ai:p1' } });
    expect(JSON.stringify(f)).toContain('Summarise {{text}}');
    expect(JSON.stringify(f)).toContain('"Summary"');
  });

  it('the command line lists them', async () => {
    const r = await runCli(['workspace', 'share', '-w', be.ws.root, '--json'], { home });
    expect(JSON.parse(r.out)).toMatchObject({ data: { prompts: [{ name: 'Summary', id: 'shared:platform-ai:p1', from: 'platform-ai' }] } });
    expect((await runCli(['workspace', 'share', '-w', be.ws.root], { home })).out).toContain('Summary');
  });

  it('a file that cannot be read gives none; a folder without prompts is said', () => {
    writeFileSync(file, '{ not json');
    expect(sharedPrompts(be.ws)).toEqual([]);
    rmSync(file);
    expect(sharedPrompts(be.ws)).toEqual([]);
    expect(sharedSourceProblems(be.ws)).toMatchObject([{ problem: 'has no saved AI prompts' }]);
    expect(() => checkedSource(be.ws.root, rel, ['prompts'])).toThrow(/has no saved AI prompts/);
  });
});
