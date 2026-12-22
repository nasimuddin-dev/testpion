/**
 * Proposals and AI settings against bad input (mock provider only: nothing here needs a model). A proposal id or a
 * target path that leaves the workspace is refused before anything is read, sent or written; a hand-edited proposal
 * cannot write outside tests/; settings.json with AI settings of the wrong shape falls back to the defaults.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyProposal,
  checkAiCaps,
  discardProposal,
  draftFlowProposal,
  getProposal,
  listProposals,
  normalizeAiSettings,
  runAiTask,
  undoProposal,
  WorkspaceManager,
} from '../../packages/core/src/index.js';
import { tempDir } from '../helpers.js';
import { harness } from './harness.js';
import { saveProposal } from '../../packages/core/src/ai/proposal.js';
import { SHOP } from './fixtures.js';

const FLOW = 'name: F\ntests:\n  - id: a\n    type: http\n    method: GET\n    url: "{{baseUrl}}/x"\n';
const ANSWER = `\`\`\`yaml\n${FLOW}\`\`\``;

describe('proposal ids and target paths', () => {
  it('refuses a proposal id with path traversal in every operation', () => {
    const h = harness();
    try {
      for (const id of ['../../settings', 'ai-../../x', '..\\..\\secrets', 'ai-ok/../../x', 'C:\\Windows\\x', '/etc/passwd', 'ai-'])
        for (const op of [getProposal, applyProposal, discardProposal, undoProposal] as Array<(s: typeof h.store, id: string) => unknown>)
          expect(() => op(h.store, id)).toThrow(/is not a proposal id/);
    } finally {
      h.cleanup();
    }
  });

  it('refuses a target path outside tests/ (or not a test file) before anything is sent', async () => {
    const h = harness({ rules: [{ match: '.', response: ANSWER }] });
    try {
      // the same answer on every OS: C:\… and ..\… are plain file names to node:path on Linux and macOS, refused all the same
      for (const path of [
        '../outside.yaml',
        '../../.local/x.yaml',
        'a/../../../x.yaml',
        'C:\\Windows\\x.yaml',
        'C:/Windows/x.yaml',
        'C:x.yaml',
        '..\\..\\x.yaml',
        'a\\..\\..\\x.yaml',
        '\\\\server\\share\\x.yaml',
        '//server/share/x.yaml',
        '/tmp/x.yaml',
        '%2e%2e/x.yaml',
        'tests/../../x.yaml',
        'notes.txt',
      ])
        await expect(runAiTask(h.deps, { task: 'design-flow', question: 'a flow', path })).rejects.toThrow(/escapes the workspace|YAML or JSON/);
      expect(h.rec.requests).toHaveLength(0);
      // tests/ in front is accepted (and dropped)
      const r = await runAiTask(h.deps, { task: 'design-flow', question: 'a flow', path: 'tests/ai/ok.yaml' });
      expect(r.proposal!.items[0]!.path).toBe('ai/ok.yaml');
    } finally {
      h.cleanup();
    }
  });

  it('a flow from a collection refuses a path outside tests/ before the draft is built', async () => {
    const h = harness();
    try {
      h.store.saveCollection(structuredClone(SHOP));
      await expect(draftFlowProposal(h.store, { kind: 'collection', collectionId: 'shop' }, { path: '../../evil.yaml', surface: 'cli' })).rejects.toThrow(/escapes the workspace/);
      await expect(runAiTask(h.deps, { task: 'flow-from-collection', item: { kind: 'collection', collectionId: 'shop' }, path: '../evil.yaml' })).rejects.toThrow(/escapes the workspace/);
      expect(h.rec.requests).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it('a hand-edited proposal cannot write (or undo) outside tests/', async () => {
    const h = harness({ rules: [{ match: '.', response: ANSWER }] });
    try {
      const r = await runAiTask(h.deps, { task: 'design-flow', question: 'a flow', path: 'ai/f.yaml' });
      const id = r.proposal!.id;
      const file = join(h.store.root, '.local', 'ai', 'proposals', `${id}.json`);
      const p = getProposal(h.store, id);
      for (const path of ['../../escaped.yaml', 'C:\\escaped.yaml', '..\\..\\escaped.yaml', '/escaped.yaml']) {
        writeFileSync(file, JSON.stringify({ ...p, items: p.items.map((i) => ({ ...i, path })) }));
        expect(() => applyProposal(h.store, id)).toThrow(/Nothing of .* could be applied: .*escapes the workspace/);
      }
      expect(readdirSync(h.store.path('tests'), { recursive: true }).filter((f) => String(f).includes('escaped'))).toEqual([]);
      expect(existsSync(join(h.store.root, '..', 'escaped.yaml'))).toBe(false);
      expect(existsSync(join(h.store.root, 'escaped.yaml'))).toBe(false);
      // an undo record pointing outside tests/ is refused too
      writeFileSync(file, JSON.stringify({ ...p, status: 'applied', applied: { at: p.createdAt, items: ['i1'], undo: [{ item: 'i1', file: { path: '../../escaped.yaml', before: 'x' } }] } }));
      expect(() => undoProposal(h.store, id)).toThrow(/escapes the workspace/);
      expect(existsSync(join(h.store.root, '..', 'escaped.yaml'))).toBe(false);
      // a damaged file says so, not an internal error
      writeFileSync(file, '{ not json');
      expect(() => getProposal(h.store, id)).toThrow(/cannot be read/);
    } finally {
      h.cleanup();
    }
  });

  it('an unknown status is an error, not an empty list', () => {
    const h = harness();
    try {
      expect(listProposals(h.store, { status: 'open' })).toEqual([]);
      expect(() => listProposals(h.store, { status: 'opne' as 'open' })).toThrow(/not a proposal status/);
    } finally {
      h.cleanup();
    }
  });
});

describe('AI settings of the wrong shape', () => {
  it('fall back to the defaults, field by field', () => {
    for (const bad of [null, 'x', 42, [], { small: 'claude', large: { provider: 5 } }, { localOnly: 'yes', privacy: 'all', maskPersonalData: 0 }]) expect(normalizeAiSettings(bad)).toBeUndefined();
    expect(normalizeAiSettings({ maxTokensPerCall: -5, dailyTokens: 'abc', dailyBudgetUsd: 0, small: { provider: 'ollama', model: 7 }, privacy: 'names', localOnly: true })).toEqual({
      small: { provider: 'ollama' },
      privacy: 'names',
      localOnly: true,
    });
    expect(normalizeAiSettings({ maxTokensPerCall: 1000, dailyTokens: 5000, dailyBudgetUsd: 0.5, large: { provider: 'claude-app', model: 'opus' }, maskPersonalData: false })).toEqual({
      maxTokensPerCall: 1000,
      dailyTokens: 5000,
      dailyBudgetUsd: 0.5,
      large: { provider: 'claude-app', model: 'opus' },
      maskPersonalData: false,
    });
  });

  it('settings.json with broken AI settings loads (no cap refuses every call) and keeps the rest', () => {
    const t = tempDir('tp-ai-settings-');
    try {
      mkdirSync(t.dir, { recursive: true });
      writeFileSync(
        join(t.dir, 'settings.json'),
        JSON.stringify({ assistantProvider: 'mock-ai', density: 'compact', ai: { models: 'x', small: ['ollama'], maxTokensPerCall: -1, dailyTokens: -10, dailyBudgetUsd: 'lots', localOnly: 'true' } }),
      );
      const s = new WorkspaceManager(t.dir).loadSettings();
      expect(s.ai).toBeUndefined();
      expect(s.assistantProvider).toBe('mock-ai');
      expect(s.density).toBe('compact');
      expect(() => checkAiCaps(undefined, s.ai, { tokens: 100 })).not.toThrow();
      expect(readdirSync(t.dir)).toContain('settings.json');
    } finally {
      t.cleanup();
    }
  });

  it('the cap refusal names the setting to change', () => {
    try {
      checkAiCaps(undefined, { maxTokensPerCall: 50 }, { tokens: 100 });
      expect.unreachable();
    } catch (e) {
      const err = e as { message: string; suggestions?: string[] };
      expect(err.message).toMatch(/over the cap of 50 per call/);
      expect(err.suggestions!.join(' ')).toMatch(/Settings ▸ AI Assistant ▸ Limits.*ai.maxTokensPerCall/);
    }
  });
});

describe('undo of an applied proposal', () => {
  it('leaves a file that was edited since the proposal was applied, says so, and restores it only when forced', async () => {
    const h = harness({ rules: [{ match: '.', response: ANSWER }] });
    try {
      h.store.writeTestFile('ai/f.yaml', 'name: Mine\ntests: []\n');
      const made = async () => {
        const r = await runAiTask(h.deps, { task: 'design-flow', question: 'a flow', path: 'ai/f.yaml' });
        const id = r.proposal!.id;
        expect(applyProposal(h.store, id).applied).toHaveLength(1);
        expect(h.store.readTestFile('ai/f.yaml')).toBe(FLOW);
        return id;
      };
      // untouched since apply: undo puts the old file back
      const first = await made();
      expect(getProposal(h.store, first).applied!.undo[0]!.file!.wrote).toMatch(/^[0-9a-f]{64}$/);
      expect(undoProposal(h.store, first)).toEqual({ id: first, restored: 1 });
      expect(h.store.readTestFile('ai/f.yaml')).toBe('name: Mine\ntests: []\n');
      // edited after apply: the edit is not thrown away
      const second = await made();
      const edited = `${FLOW}  - id: b\n    type: http\n    method: GET\n    url: "{{baseUrl}}/y"\n`;
      h.store.writeTestFile('ai/f.yaml', edited);
      const r = undoProposal(h.store, second);
      expect(r.restored).toBe(0);
      expect(r.skipped).toEqual([{ item: expect.any(String), path: 'tests/ai/f.yaml', reason: 'changed since the proposal was applied: left as it is' }]);
      expect(h.store.readTestFile('ai/f.yaml')).toBe(edited);
      // asked for explicitly: the content from before the proposal comes back
      const third = await made();
      h.store.writeTestFile('ai/f.yaml', 'name: Another edit\ntests: []\n');
      expect(undoProposal(h.store, third, { force: true })).toEqual({ id: third, restored: 1 });
      expect(h.store.readTestFile('ai/f.yaml')).toBe(edited);
    } finally {
      h.cleanup();
    }
  });

  it('a proposal applied before this check existed (no hash kept) is undone as before', async () => {
    const h = harness({ rules: [{ match: '.', response: ANSWER }] });
    try {
      const r = await runAiTask(h.deps, { task: 'design-flow', question: 'a flow', path: 'ai/old.yaml' });
      const id = r.proposal!.id;
      applyProposal(h.store, id);
      const file = readdirSync(join(h.store.root, '.local', 'ai', 'proposals')).find((f) => f.includes(id))!;
      const path = join(h.store.root, '.local', 'ai', 'proposals', file);
      const doc = JSON.parse(readFileSync(path, 'utf8'));
      delete doc.applied.undo[0].file.wrote;
      writeFileSync(path, JSON.stringify(doc));
      h.store.writeTestFile('ai/old.yaml', 'name: Edited\ntests: []\n');
      expect(undoProposal(h.store, id)).toEqual({ id, restored: 1 });
      expect(existsSync(join(h.store.root, 'tests', 'ai', 'old.yaml'))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  const inCollection = (kind: 'collection' | 'request', data: unknown, target?: unknown) => ({
    schemaVersion: 1,
    id: 'ai-undo-c1',
    task: 'tidy-import',
    status: 'open',
    createdAt: new Date().toISOString(),
    items: [{ id: 'i1', kind, title: 'Change', selected: true, before: '', after: '', data, target }],
  });

  it('undoing a change to a collection never drops a request added since, and can be asked for again', () => {
    const h = harness();
    try {
      const c = h.store.saveCollection({ ...SHOP } as never);
      const first = c.items[0]!;
      saveProposal(h.store, inCollection('collection', { collectionId: c.id, ops: [{ op: 'rename', id: first.id, name: 'Renamed by the tidy' }] }) as never);
      applyProposal(h.store, 'ai-undo-c1');
      expect(h.store.getCollection(c.id).items[0]!.name).toBe('Renamed by the tidy');
      const edited = h.store.getCollection(c.id);
      edited.items.push({ kind: 'http', id: 'mine', name: 'Mine', request: { method: 'GET', url: '/mine' } } as never);
      h.store.saveCollection(edited);
      const r = undoProposal(h.store, 'ai-undo-c1');
      expect(r).toMatchObject({ restored: 0, skipped: [{ path: `collections/${c.id}` }] });
      expect(h.store.getCollection(c.id).items.some((i) => i.id === 'mine')).toBe(true);
      // what was left is still there to undo: once the edit is gone, or when forced
      h.store.saveCollection({ ...h.store.getCollection(c.id), items: h.store.getCollection(c.id).items.filter((i) => i.id !== 'mine') });
      expect(undoProposal(h.store, 'ai-undo-c1')).toEqual({ id: 'ai-undo-c1', restored: 1 });
      expect(h.store.getCollection(c.id).items[0]!.name).toBe(first.name);
      expect(() => undoProposal(h.store, 'ai-undo-c1')).toThrow(/nothing to undo/);
    } finally {
      h.cleanup();
    }
  });

  it('an added request that was edited since is kept; one that was not is removed', () => {
    const h = harness();
    try {
      const c = h.store.saveCollection({ ...SHOP } as never);
      const count = c.items.length;
      const add = () => inCollection('request', { name: 'Added', request: { method: 'GET', url: '/a' } }, { kind: 'collection', collectionId: c.id });
      saveProposal(h.store, add() as never);
      applyProposal(h.store, 'ai-undo-c1');
      const now = h.store.getCollection(c.id);
      (now.items.at(-1) as { request: { url: string } }).request.url = '/edited';
      h.store.saveCollection(now);
      expect(undoProposal(h.store, 'ai-undo-c1').restored).toBe(0);
      expect(h.store.getCollection(c.id).items).toHaveLength(count + 1);
      expect(undoProposal(h.store, 'ai-undo-c1', { force: true }).restored).toBe(1);
      expect(h.store.getCollection(c.id).items).toHaveLength(count);
    } finally {
      h.cleanup();
    }
  });
});
