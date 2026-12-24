import { describe, expect, it } from 'vitest';
import { completionContext, completionText, normalizeAiSettings, runAiTask } from '../../packages/core/src/index.js';
import { harness } from './harness.js';

describe('the text to insert at the cursor', () => {
  const T = (answer: string, before: string, after = '', cut = false) => completionText(answer, before, after, cut);
  it('takes the answer as it is when it only continues', () => {
    expect(T('have.status(200);', 'tp.response.to.')).toBe('have.status(200);');
  });
  it('drops a fence, and what is before the cursor written again', () => {
    expect(T('```js\ntp.test("ok", () => {});\n```', 'tp.')).toBe('test("ok", () => {});');
    expect(T('const id = tp.response.json().id;', 'let a;\nconst id = ')).toBe('tp.response.json().id;');
    expect(T('tp.test("a")', '  tp.te')).toBe('st("a")');
    expect(T('test("a")', 'tp.te')).toBe('st("a")');
  });
  it('does not repeat what follows the cursor, and keeps the brackets it opened', () => {
    expect(T('tp.response.to.have.status(200);\n});', 'tp.test("ok", () => {\n  ', '\n});')).toBe('tp.response.to.have.status(200);');
    expect(T('json()', 'tp.response.', ')')).toBe('json()');
  });
  it('an indented empty line keeps its own indentation', () => {
    expect(T('  tp.x();\n  tp.y();', '{\n  ')).toBe('tp.x();\n  tp.y();');
  });
  it('a cut answer keeps its whole lines; an empty one is nothing', () => {
    expect(T('a();\nb(', '', '', true)).toBe('a();');
    expect(T('a(', '', '', true)).toBe('');
    expect(T('', 'x')).toBe('');
    expect(T('  \n', 'x')).toBe('');
  });
});

it('the task sends the script around the cursor and the tp.* reference, and proposes nothing', async () => {
  const h = harness({ rules: [{ match: '.', response: 'have.status(200);' }] });
  try {
    const before = `${'// long\n'.repeat(2000)}tp.response.to.`;
    const r = await runAiTask(h.deps, { task: 'complete-script', context: completionContext({ before, after: '\n// end', phase: 'post', response: { status: 200, body: { id: 1 } } }) });
    expect(r.text).toBe('have.status(200);');
    expect(r.proposal).toBeUndefined();
    const sent = h.rec.sent();
    expect(sent).toContain('tp.response.to.');
    expect(sent).toContain('// end');
    expect(sent.length).toBeLessThan(before.length);
  } finally {
    h.cleanup();
  }
});

it('the setting is one of three', () => {
  expect(normalizeAiSettings({ completion: 'typing' })).toEqual({ completion: 'typing' });
  expect(normalizeAiSettings({ completion: 'always' })).toBeUndefined();
});
