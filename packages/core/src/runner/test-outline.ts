import { readFileSync } from 'node:fs';
import type { Node } from 'yaml';
import { isMap, isSeq, lineCounter, parseDocument } from '../util/lazy-yaml.js';
import { docBlocks, isDocFile } from './doc-blocks.js';
import { discoverFiles, loadTestsFromFile } from './loader.js';

/** One test of a file and where it is written, for an editor's list of tests (`testpion test --list`). */
export interface OutlinedTest {
  id: string;
  name: string;
  type: string;
  tags?: string[];
  /** 1-based lines of the file: where the test starts and ends. */
  line: number;
  endLine: number;
  /** It runs once per row of its dataset: its results have the id with `:<row>` behind it. */
  dataset?: true;
}
export interface TestFileOutline {
  file: string;
  tests: OutlinedTest[];
  /** Its tests wait for each other (`dependsOn`): they are run together. */
  flow?: true;
  /** Why the file cannot be read as tests. */
  error?: string;
}

/** Where each entry of the file's list of tests starts and ends, in order. */
function placesOf(text: string, file: string): Array<{ line: number; endLine: number; dataset: boolean }> {
  if (isDocFile(file)) return docBlocks(text).map((b) => ({ line: b.line, endLine: b.line + b.code.split('\n').length - 1, dataset: false }));
  const lc = lineCounter();
  const doc = parseDocument(text, { lineCounter: lc });
  const root = doc.contents;
  const list = isSeq(root) ? root : isMap(root) ? root.get('tests', true) : undefined;
  const nodes: Node[] = isSeq(list) ? (list.items as Node[]) : root ? [root as Node] : [];
  return nodes.map((n) => {
    const [from, to] = n.range ?? [0, 0];
    const has = isMap(n) && isMap(n.get('dataset', true));
    return { line: lc.linePos(from).line, endLine: Math.max(lc.linePos(from).line, lc.linePos(Math.max(from, to - 1)).line), dataset: has };
  });
}

/** The tests of one file with their lines; a dataset is not read. A file that cannot be loaded answers with `error`. */
export async function outlineTestFile(file: string, text?: string): Promise<TestFileOutline> {
  const tests: OutlinedTest[] = [];
  try {
    const source = text ?? readFileSync(file, 'utf8');
    const places = placesOf(source, file);
    let flow = false;
    let i = 0;
    for await (const t of loadTestsFromFile(file, source, { templates: true })) {
      const own = (t as { line?: number }).line; // a block of a Markdown page knows its line (a block without a request is no test)
      const at = (own ? places.find((p) => p.line === own) : places[i++]) ?? { line: 1, endLine: 1, dataset: false };
      flow ||= !!t.dependsOn?.length;
      tests.push({
        id: t.id ?? t.name,
        name: t.name,
        type: t.type,
        ...(t.tags?.length ? { tags: t.tags } : {}),
        line: at.line,
        endLine: at.endLine,
        ...(at.dataset ? { dataset: true as const } : {}),
      });
    }
    return { file, tests, ...(flow ? { flow: true as const } : {}) };
  } catch (e) {
    return { file, tests, error: (e as Error).message };
  }
}

/** The outline of every test file of these paths and globs; files with no tests are left out. */
export async function outlineTests(patterns: string[], cwd: string): Promise<TestFileOutline[]> {
  const out = new Map<string, TestFileOutline>();
  for (const p of patterns)
    for await (const f of discoverFiles(p, cwd)) {
      if (out.has(f)) continue;
      const o = await outlineTestFile(f);
      if (o.tests.length || o.error) out.set(f, o);
    }
  return [...out.values()];
}
