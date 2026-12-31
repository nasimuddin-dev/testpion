import { extname } from 'node:path';
import type { CheckConfig, TestCase } from '../model/types.js';
import { ApsError } from '../errors.js';
import { importHttpFile } from '../import/http-file.js';
import { slugify } from '../util/ids.js';
import { parseYaml } from '../util/lazy-yaml.js';

/**
 * Runnable documentation: a Markdown page is a test file. Every ```http block that holds a request (the .http format) is a step,
 * and so is every ```yaml test block (a step as in a test file). A block says what must hold, and what later blocks may use, in
 * comments above its request:
 *
 *     # @name create                       the step's name; {{create.response.body.id}} reads its answer
 *     # @expect 201                        a status, a class (2xx) or a list (200, 204); without one: a success status
 *     # @expect $.status = open            a value; `# @expect $.id` only that it is there
 *     # @expect { type: latency, max: 500 }  any other check
 *     # @extract orderId = $.id            {{orderId}} in the blocks after it
 *     # @after create                      wait for that block, although no value of it is used
 *
 * A block marked `no-run` (```http no-run) and one that shows an answer (HTTP/1.1 200 …) are only text.
 */
export const isDocFile = (path: string): boolean => /^\.(md|markdown)$/.test(extname(path).toLowerCase());

export interface DocBlock {
  lang: 'http' | 'yaml';
  code: string;
  /** Line of the block's first line of code, from 1. */
  line: number;
}

/** The blocks of a page that run, in order. */
export function docBlocks(markdown: string): DocBlock[] {
  const out: DocBlock[] = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const open = /^(\s{0,3}(?:>\s?)*\s*)(`{3,}|~{3,})\s*(.*)$/.exec(lines[i]!);
    if (!open) continue;
    const [, indent, ticks, info] = open as unknown as [string, string, string, string];
    const close = new RegExp(`^[\\s>]*${ticks[0] === '`' ? '`' : '~'}{${ticks.length},}\\s*$`);
    const start = i + 1;
    let end = start;
    while (end < lines.length && !close.test(lines[end]!)) end++;
    const words = info
      .toLowerCase()
      .split(/[\s{},]+/)
      .filter(Boolean);
    const lang = words[0] === 'http' || words[0] === 'rest' ? 'http' : (words[0] === 'yaml' || words[0] === 'yml') && words.includes('test') ? 'yaml' : undefined;
    if (lang && !words.includes('no-run')) {
      const code = lines
        .slice(start, end)
        .map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l.trimStart()))
        .join('\n');
      if (lang === 'yaml' || !/^HTTP\/[\d.]+\s+\d/i.test(code.trimStart())) out.push({ lang, code, line: start + 1 });
    }
    i = end;
  }
  return out;
}

const STATUS = /^(\dxx|\d{3}|success|error)$/i;

function expectOf(text: string, where: string): CheckConfig {
  const t = text.trim();
  if (t.startsWith('{')) {
    const check = parseYaml(t) as CheckConfig | undefined;
    if (!check || typeof check !== 'object' || !check.type) throw new ApsError('ConfigurationError', `@expect needs a check with a type, like { type: latency, max: 500 } ${where}`);
    return check;
  }
  const codes = t.split(/[\s,]+/).filter(Boolean);
  if (codes.length && codes.every((c) => STATUS.test(c))) {
    const list = codes.map((c) => (/^\d+$/.test(c) ? Number(c) : c.toLowerCase()));
    return { type: 'status', expected: list.length === 1 ? list[0] : list } as CheckConfig;
  }
  const value = /^(\$\S*?)\s*={1,2}\s*(.*)$/.exec(t);
  if (value) {
    let expected: unknown = value[2]!.trim();
    try {
      expected = JSON.parse(expected as string);
    } catch {
      /* a plain word */
    }
    return { type: 'equals', path: value[1], expected } as CheckConfig;
  }
  if (/^\$\S*$/.test(t)) return { type: 'exists', path: t } as CheckConfig;
  throw new ApsError('ConfigurationError', `"@expect ${t}" is not understood ${where}`, {
    suggestions: ['Use a status (201, 2xx), a value ($.status = open), a path that must exist ($.id), or a check ({ type: latency, max: 500 })'],
  });
}

/** The steps of a page's blocks. `normalize` makes a step of what a test file would hold (loader.ts, which reads pages through this). */
export function docTests(blocks: DocBlock[], file: string | undefined, normalize: (raw: Record<string, unknown>, file?: string, index?: number) => TestCase): Array<TestCase & { line: number }> {
  const at = (b: DocBlock) => (file ? `in ${file}, line ${b.line}` : `in the block at line ${b.line}`);
  const taken = new Set<string>();
  const unique = (name: string) => {
    let n = name;
    for (let i = 2; taken.has(n.toLowerCase()); i++) n = `${name} (${i})`;
    taken.add(n.toLowerCase());
    return n;
  };
  // the requests are read together: a name of one block is chained in another, and @variables hold for the page
  const http = blocks.filter((b) => b.lang === 'http');
  for (const b of http)
    if (/^###/m.test(b.code))
      throw new ApsError('ConfigurationError', `One request per block: "###" separates requests in an .http file ${at(b)}`, { suggestions: ['Give each request its own ```http block'] });
  const steps: Array<{ raw: Record<string, unknown>; gives: string[]; after: string[]; block: DocBlock; ref?: string }> = [];
  const page = importHttpFile(http.map((b, i) => `### tp-block-${i}\n${b.code}`).join('\n'));
  const variables = Object.fromEntries(page.collection.variables.map((v) => [v.key, v.value]));
  const requests = page.collection.items.filter((x) => x.kind !== 'folder');
  let r = 0;
  for (const b of blocks) {
    if (b.lang === 'yaml') {
      const raw = parseYaml(b.code) as Record<string, unknown> | undefined;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ApsError('ConfigurationError', `A yaml test block holds one step ${at(b)}`);
      steps.push({ raw, gives: Object.keys((raw.extract as object) ?? {}), after: [], block: b });
      continue;
    }
    const i = http.indexOf(b);
    const marks = [...b.code.matchAll(/^\s*(?:#|\/\/)\s*@(name|expect|extract|after)\s+(.+?)\s*$/gm)].map((m) => ({ key: m[1]!, value: m[2]! }));
    const ref = marks.find((m) => m.key === 'name')?.value.split(/\s/)[0];
    const item = requests[r];
    // a block without a request (only @variables, or not one at all) gives none
    if (!item || (item.name !== `tp-block-${i}` && item.name !== ref)) {
      if (/^(WEBSOCKET|GRPC)\s/m.test(b.code))
        throw new ApsError('ConfigurationError', `An http block runs HTTP and GraphQL requests ${at(b)}`, { suggestions: ['Write a gRPC or WebSocket step in a ```yaml test block, or mark this one: ```http no-run'] });
      if (b.code.split('\n').some((l) => l.trim() && !/^\s*(#|\/\/|@)/.test(l)))
        throw new ApsError('ConfigurationError', `This http block has no request line (GET https://…) ${at(b)}`, { suggestions: ['Mark a block that is not to be run: ```http no-run'] });
      continue;
    }
    r++;
    const extract: Record<string, string> = {};
    for (const m of marks.filter((x) => x.key === 'extract')) {
      const e = /^([\w.-]+)\s*=\s*(\S.*)$/.exec(m.value);
      if (!e) throw new ApsError('ConfigurationError', `"@extract ${m.value}" is not understood ${at(b)}`, { suggestions: ['# @extract orderId = $.id'] });
      extract[e[1]!] = e[2]!;
    }
    const checks = marks.filter((x) => x.key === 'expect').map((x) => expectOf(x.value, at(b)));
    if (!checks.some((c) => c.type === 'status')) checks.unshift({ type: 'status', expected: 'success' } as CheckConfig);
    const graphql = item.kind === 'graphql';
    // (GraphQL answers a refused operation with 200 too)
    if (graphql && !checks.some((c) => c.type.startsWith('graphql'))) checks.push({ type: 'graphql-no-errors' } as CheckConfig);
    const [method, url] = graphql ? ['GraphQL', item.request.endpoint] : [item.request.method, item.request.url];
    steps.push({
      raw: {
        type: item.kind,
        name: ref ?? `${method} ${url.replace(/^\{\{[^}]+\}\}|^https?:\/\/[^/]+/, '') || url}`,
        ...(graphql ? { ...item.request } : { request: item.request }),
        checks,
        ...(Object.keys(extract).length ? { extract } : {}),
        ...(item.preRequestScript ? { preRequestScript: item.preRequestScript } : {}),
        ...(item.testScript ? { testScript: item.testScript } : {}),
      },
      gives: [...Object.keys(extract), ...(ref ? [`${ref}.response`] : [])],
      after: marks.filter((x) => x.key === 'after').map((x) => x.value),
      block: b,
      ref,
    });
  }
  const ids: string[] = [];
  const base = file
    ? slugify(
        file
          .split(/[\\/]/)
          .pop()!
          .replace(/\.[^.]+$/, ''),
      )
    : 'docs';
  return steps.map((s, i) => {
    const name = unique(String(s.raw.name ?? `Block at line ${s.block.line}`));
    const id = String(s.raw.id ?? `${base}:${slugify(name) || `block-${i + 1}`}`);
    ids.push(id);
    const uses = [...JSON.stringify(s.raw).matchAll(/\{\{\s*([^{}|]+?)\s*(?:\|[^{}]*)?\}\}/g)].map((m) => m[1]!);
    const waits = new Set<string>([s.raw.dependsOn ?? []].flat().map(String));
    // the nearest block before it that gives a value it uses
    for (const u of uses)
      for (let j = i - 1; j >= 0; j--)
        if (steps[j]!.gives.some((g) => u === g || u.startsWith(`${g}.`) || u.startsWith(`${g}[`))) {
          waits.add(ids[j]!);
          break;
        }
    for (const a of s.after) {
      const j = steps.findIndex((x, k) => k < i && x.ref === a);
      if (j < 0) throw new ApsError('ConfigurationError', `"@after ${a}" names no block before this one ${at(s.block)}`);
      waits.add(ids[j]!);
    }
    const vars = s.raw.type === 'http' ? { ...variables, ...((s.raw.vars as object) ?? {}) } : (s.raw.vars as object | undefined);
    return { ...normalize({ ...s.raw, name, id, ...(waits.size ? { dependsOn: [...waits] } : {}), ...(vars && Object.keys(vars).length ? { vars } : {}) }, file, i), line: s.block.line };
  });
}
