import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

let answer = '';
vi.mock('../../packages/core/src/net/proxy.js', async (original) => ({ ...(await original<object>()), netFetch: async () => new Response(answer) }));
const { fetchImportInputs } = await import('../../packages/core/src/import/fetch-url.js');
const { readScript } = await import('../../packages/core/src/import/js-literal.js');
const { isWsdl } = await import('../../packages/core/src/import/wsdl.js');
const { isJmx } = await import('../../packages/core/src/import/jmx-import.js');
const { importInputs, planInputs, WorkspaceStore } = await import('../../packages/core/src/index.js');

it('a page made to keep the reader busy ends', { timeout: 20_000 }, () => {
  let s = 'const v0 = "x";\n';
  for (let i = 1; i <= 35; i++) s += `const v${i} = [v${i - 1}, v${i - 1}];\n`;
  expect(readScript(`${s}show(v35)`).calls('show')).toHaveLength(1);
  // a small one is read as before
  expect(readScript('const a = "x"; const b = [a, a]; show(b)').calls('show')).toEqual([[['x', 'x']]]);
});

it('comments before a document are skipped, however many', { timeout: 5_000 }, async () => {
  const comments = '<!-- a -->\n'.repeat(5_000);
  answer = `${comments}<svg/>`;
  expect((await fetchImportInputs('https://203.0.113.7/a.svg')).inputs[0]!.text).toBe(answer);
  answer = `${comments}<!DOCTYPE html><p>hello</p>`;
  await expect(fetchImportInputs('https://203.0.113.7/a')).rejects.toThrow(/web page/);
});

it('two versions of one API in one import stay two collections, and are updated each by its own', () => {
  const root = mkdtempSync(join(tmpdir(), 'tp-two-versions-'));
  try {
    const store = WorkspaceStore.create(root, 'two');
    const doc = (v: string, more = '') => `{"openapi":"3.0.0","info":{"title":"Orders API","version":"${v}"},"servers":[{"url":"https://x.test"}],"paths":{"/${v}/orders":{"get":{"summary":"List ${v}${more}","responses":{"200":{"description":"ok"}}}}}}`;
    const inputs = (more = '') => ['v1', 'v2'].map((v) => ({ name: v, text: doc(v, more), source: `https://x.test/${v}.json`, fileCount: 1 }));
    const first = importInputs(store, inputs(), { update: true }).imported.map((x) => x.result!);
    expect(new Set(first.map((r) => r.collection!.id)).size).toBe(2);
    expect(first.map((r) => r.updated)).toEqual([undefined, undefined]);
    const ids = first.map((r) => r.collection!.id);
    expect(planInputs(store, inputs()).inputs.map((p) => ('plan' in p ? p.plan.reimport?.[0]?.collectionId : ''))).toEqual(ids);
    expect(importInputs(store, inputs(), { update: true }).imported.map((x) => x.result!.updated?.[0]?.collectionId)).toEqual(ids);
    expect(store.listCollections()).toHaveLength(2);
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('the checks that look past comments end too', { timeout: 5_000 }, () => {
  const comments = '<!-- a -->'.repeat(150);
  expect(isWsdl(`${comments}<svg/>`)).toBe(false);
  expect(isWsdl(`${comments}<definitions xmlns="http://schemas.xmlsoap.org/wsdl/">`)).toBe(true);
  expect(isJmx(`${comments}<svg/>`)).toBe(false);
  expect(isJmx(`${comments}<jmeterTestPlan >`)).toBe(true);
});
