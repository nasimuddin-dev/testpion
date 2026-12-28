import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyFlowEdit, editFlowFile, WorkspaceStore } from '../../packages/core/src/index';
import { parse } from 'yaml';

// Faults of the flow editor found in the review of 2026-12-28: steps known only by their number, branches left behind.

const urls = (text: string) => (parse(text).tests as Array<{ url: string }>).map((t) => t.url.split('/').pop());
const step = (n: string, more = '') => `  - type: http\n    url: https://x.test/${n}\n${more}`;
const file = 'flow.test.yaml';
const edit = (text: string, op: unknown) => applyFlowEdit(text, op as never, { file }).text;
const idOf = (n: number) => `flow-test:flow-test-yaml-${n}`;

describe('steps without a name or an id', () => {
  const text = `name: F\ntests:\n${step('a')}${step('b')}${step('c')}${step('d')}`;

  it('removing several removes those, not the ones that move into their place', () => {
    expect(urls(edit(text, { op: 'removeStep', id: [idOf(1), idOf(2)] }))).toEqual(['c', 'd']);
    expect(urls(edit(text, { op: 'removeStep', id: [idOf(3), idOf(4)] }))).toEqual(['a', 'b']);
  });

  it('duplicating several copies those', () => {
    expect(urls(edit(text, { op: 'duplicateStep', id: [idOf(1), idOf(2)] }))).toEqual(['a', 'a', 'b', 'b', 'c', 'd']);
  });

  it('what waits for a numbered step still waits for it after a step before it is gone, or came in', () => {
    const waits = `name: F\ntests:\n${step('a')}${step('b')}${step('c', `    dependsOn: ["${idOf(2)}"]\n`)}`;
    for (const op of [{ op: 'removeStep', id: idOf(1) }, { op: 'addStep', step: { type: 'http', url: 'https://x.test/new', name: 'New' }, after: idOf(1) }]) {
      const tests = parse(edit(waits, op)).tests as Array<{ id?: string; url: string; dependsOn?: string[] }>;
      const b = tests.find((t) => t.url.endsWith('/b'))!;
      expect(b.id).toBeTruthy();
      expect(tests.find((t) => t.url.endsWith('/c'))!.dependsOn).toEqual([b.id]);
    }
  });
});

describe('a branch without its condition', () => {
  const text = `name: F\ntests:\n  - id: cond\n    name: Cond\n    type: condition\n    if: "1 == 1"\n${step('a', '    id: a\n    name: A\n    when: true\n    dependsOn: [cond]\n')}`;
  it('goes when the step waits for something else, stays when it still waits for it', () => {
    expect(edit(text, { op: 'updateStep', id: 'a', set: { dependsOn: null } })).not.toContain('when:');
    expect(edit(text, { op: 'updateStep', id: 'a', set: { url: 'https://x.test/z' } })).toContain('when: true');
  });
});

describe('small ones', () => {
  it('a recorded variable called like a built-in property is added', () => {
    const text = `name: F\ntests:\n${step('a')}`;
    const out = parse(edit(text, { op: 'insertSteps', steps: [{ type: 'http', url: 'https://x.test/n', name: 'N' }], vars: { constructor: 'x', base: 'y' } }));
    expect({ ...out.defaults.vars }).toEqual({ constructor: 'x', base: 'y' });
  });

  it('two pasted steps whose names read alike keep their own followers', () => {
    const store = WorkspaceStore.create(join(mkdtempSync(join(tmpdir(), 'tp-paste-')), 'ws'), 'P');
    const s = (name: string, url: string, more = '') => `  - name: ${name}\n    type: http\n    url: https://x.test/${url}\n${more}`;
    store.writeTestFile('src.test.yaml', `name: S\ntests:\n${s('Get pet', 'one', '    id: ""\n')}${s('get-pet', 'two', '    id: ""\n')}`);
    store.writeTestFile('to.test.yaml', `name: T\ntests:\n${s('Z', 'z')}`);
    const r = editFlowFile(store, 'to.test.yaml', { op: 'pasteSteps', from: 'src.test.yaml', ids: ['Get pet', 'get-pet'] });
    expect(new Set(r.added).size).toBe(2);
    store.close();
  });
});
