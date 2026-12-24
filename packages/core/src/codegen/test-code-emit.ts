import { DYNAMIC, envName, variablesOf, type CodeCheck, type CodeRequest, type CodeVariable, type TestCodeFormat } from './test-code-model.js';
import type { SnippetRequest } from './codegen.js';

/** The files `collectionToTestCode` and the code panel write: one writer for each tool, with only the helpers a file uses. */
interface CodeFile {
  title: string;
  requests: CodeRequest[];
  variables: CodeVariable[];
}

// (U+2028 / U+2029 end a line in older JavaScript)
const js = (v: unknown) => JSON.stringify(v).replace(/[\u2028\u2029]/g, (c) => (c === '\u2028' ? '\\u2028' : '\\u2029'));
const py = (v: unknown): string => (v === null ? 'None' : v === true ? 'True' : v === false ? 'False' : js(v));
const comment = (s: string) => s.replace(/[\r\n\u2028\u2029]+/g, ' ');
const dynamic = (s: string) => /\{\{\s*[\w.$-]+\s*\}\}/.test(s);
const indent = (lines: string[], pad: string) => lines.map((l) => (l ? pad + l : l));

/** Names that are each used once: a second "Get order" is "Get order (2)". */
function unique(names: string[], again: (name: string, n: number) => string): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    let out = name;
    for (let n = 2; used.has(out); n++) out = again(name, n);
    used.add(out);
    return out;
  });
}

export function emitTestCode(format: TestCodeFormat, file: CodeFile): string {
  return format === 'pytest' ? pytestFile(file) : jsFile(format, file);
}

/** One prepared request (the code panel): no variables, and one check. */
export function snippetTestCode(format: TestCodeFormat, r: SnippetRequest): string {
  const u = /^([^?#]*)/.exec(r.url)![1]!.replace(/^[a-z]+:\/\//i, '');
  const request: CodeRequest = {
    name: `${r.method} /${u.split('/').slice(1).join('/')}`,
    method: r.method,
    url: r.url,
    params: [],
    headers: r.headers.filter(([k]) => !/^(content-length|host)$/i.test(k) && !(r.form && /^content-type$/i.test(k))),
    ...(r.form ? { body: { kind: 'multipart' as const, fields: r.form } } : r.body ? { body: { kind: 'text' as const, text: r.body } } : {}),
    checks: [],
    left: [],
  };
  return emitTestCode(format, { title: request.name, requests: [request], variables: variablesOf([request], () => undefined) });
}

const checksOf = (r: CodeRequest): CodeCheck[] => (r.checks.length ? r.checks : [{ kind: 'status', label: 'the request succeeds', pattern: '^([1-3]..)$' }]);

/* ------------------------------------------------------------------ JavaScript: k6 and Playwright */

function jsFile(format: 'k6' | 'playwright', file: CodeFile): string {
  const k6 = format === 'k6';
  const all = file.requests;
  const texts = JSON.stringify(all) + JSON.stringify(file.variables);
  const fills = dynamic(texts);
  const s = (text: string) => (dynamic(text) ? `fill(${js(text)})` : js(text));
  const uses = {
    query: all.some((r) => r.params.length || r.body?.kind === 'form'),
    basic: all.some((r) => r.basic),
    pick: all.some((r) => r.checks.some((c) => c.kind === 'exists' || c.kind === 'equals')),
    parts: k6 && all.some((r) => r.body?.kind === 'multipart' && !r.body.fields.some((f) => f.file)),
    file: all.some((r) => r.body?.kind === 'file' || (r.body?.kind === 'multipart' && r.body.fields.some((f) => f.file))),
  };
  const t = (type: string) => (k6 ? '' : `: ${type}`);
  const out: string[] = [];
  if (k6) {
    out.push("import http from 'k6/http';", "import { check, group } from 'k6';");
    if (uses.basic) out.push("import encoding from 'k6/encoding';");
  } else {
    out.push("import { test, expect } from '@playwright/test';");
    if (uses.file) out.push("import { readFileSync } from 'node:fs';", "import { basename } from 'node:path';");
  }
  out.push('', `// ${comment(file.title)}: written by TestPion. Run it with: ${k6 ? 'k6 run <this file>' : 'npx playwright test <this file>'}`);
  if (k6) out.push('// More users: k6 run --vus 20 --duration 30s <this file>', "export const options = { vus: 1, iterations: 1, thresholds: { checks: ['rate==1'] } };");
  if (fills) {
    const env = (name: string) => (k6 ? `__ENV.${envName(name)}` : `process.env.${envName(name)}`);
    out.push('', `// Change a value with an environment variable${k6 ? ` (k6 run -e ${envName(file.variables[0]?.name ?? 'name')}=…)` : ''}.`);
    out.push(`const vars${t('Record<string, string | undefined>')} = {`, ...file.variables.map((v) => `  ${js(v.name)}: ${env(v.name)}${v.value !== undefined ? ` || ${js(v.value)}` : ''},`), '};');
    const made = DYNAMIC.filter((d) => texts.includes(d));
    const makers: Record<string, string> = {
      $guid: "'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16))",
      $timestamp: 'String(Math.floor(Date.now() / 1000))',
      $isoTimestamp: 'new Date().toISOString()',
      $randomInt: 'String(Math.floor(Math.random() * 1001))',
    };
    makers.$randomUUID = makers.$guid!;
    if (made.length) out.push(`const made${t('Record<string, () => string>')} = {`, ...made.map((d) => `  ${js(d)}: () => ${makers[d]},`), '};');
    out.push(
      `function fill(text${t('string')})${t('string')} {`,
      `  return text.replace(/\\{\\{\\s*([\\w.$-]+)\\s*\\}\\}/g, (_, name${t('string')}) => {`,
      ...(made.length ? ['    if (made[name]) return made[name]();'] : []),
      '    const value = vars[name];',
      `    if (value === undefined) throw new Error(\`Set the environment variable TP_\${name.replace(/\\W/g, '_')}\`);`,
      '    return fill(value);',
      '  });',
      '}',
    );
  }
  if (uses.query) out.push('', `const query = (pairs${t('string[][]')}) => pairs.map((p) => p.map(encodeURIComponent).join('=')).join('&');`);
  if (uses.basic)
    out.push(
      '',
      `const basic = (user${t('string')}, password${t('string')}) => 'Basic ' + ${k6 ? 'encoding.b64encode(`${user}:${password}`)' : "Buffer.from(`${user}:${password}`).toString('base64')"};`,
    );
  if (uses.pick)
    out.push(
      '',
      ...(k6
        ? [
            '// The value at a path of the JSON answer; undefined when it is not there.',
            'function pick(res, path) {',
            '  try {',
            '    return path.reduce((at, step) => (at === null || at === undefined ? undefined : at[step]), res.json());',
            '  } catch (e) {',
            '    return undefined;',
            '  }',
            '}',
          ]
        : ['// The value at a path of the JSON answer; undefined when it is not there.', 'const pick = (body: any, path: Array<string | number>) => path.reduce((at, step) => at?.[step], body);']),
    );
  if (uses.parts)
    out.push(
      '',
      '// (k6 sends a form without a file as multipart only when the parts are written out)',
      "const boundary = 'testpion-form-boundary';",
      'const parts = (fields) => fields.map(([name, value]) => `--${boundary}\\r\\nContent-Disposition: form-data; name="${name}"\\r\\n\\r\\n${value}\\r\\n`).join(\'\') + `--${boundary}--\\r\\n`;',
    );
  // k6 opens files before the test starts, never in it
  const files = new Map<string, string>();
  const opened = (path: string) => {
    if (!files.has(path)) files.set(path, `file${files.size + 1}`);
    return files.get(path)!;
  };
  const names = unique(
    all.map((r) => comment(r.name)),
    (n, i) => `${n} (${i})`,
  );
  const tests = all.map((r, i) => {
    const lines: string[] = r.left.map((l) => `// not in this test: ${comment(l)}`);
    const url = r.params.length ? `${s(r.url)} + ${js(r.url.includes('?') ? '&' : '?')} + query([${r.params.map(([k, v]) => `[${s(k)}, ${s(v)}]`).join(', ')}])` : s(r.url);
    const headers = r.headers.map(([k, v]) => `    ${js(k)}: ${s(v)},`);
    if (r.basic) headers.push(`    Authorization: basic(${s(r.basic[0])}, ${s(r.basic[1])}),`);
    const b = r.body;
    let body: string | undefined;
    let multipart = false;
    if (b?.kind === 'text') body = s(b.text);
    else if (b?.kind === 'form') body = `query([${b.fields.map(([k, v]) => `[${s(k)}, ${s(v)}]`).join(', ')}])`;
    else if (b?.kind === 'file') body = k6 ? opened(b.path) : `readFileSync(${s(b.path)})`;
    else if (b?.kind === 'multipart') {
      if (k6 && !b.fields.some((f) => f.file)) {
        body = `parts([${b.fields.map((f) => `[${s(f.key)}, ${s(f.value)}]`).join(', ')}])`;
        headers.push("    'Content-Type': `multipart/form-data; boundary=${boundary}`,");
      } else if (k6) {
        const name = (p: string) => p.split(/[\\/]/).pop() ?? p;
        body = `{ ${b.fields.map((f) => `${js(f.key)}: ${f.file ? `http.file(${opened(f.value)}, ${js(name(f.value))})` : s(f.value)}`).join(', ')} }`;
        if (new Set(b.fields.map((f) => f.key)).size < b.fields.length) lines.push('// not in this test: fields that repeat a name (k6 sends the last one)');
      } else {
        multipart = true;
        lines.push('const form = new FormData();', ...b.fields.map((f) => `form.append(${s(f.key)}, ${f.file ? `new File([readFileSync(${s(f.value)})], basename(${s(f.value)}))` : s(f.value)});`));
      }
    }
    if (k6) {
      const params = [...(headers.length ? ['  headers: {', ...headers, '  },'] : []), ...(r.noRedirect ? ['  redirects: 0,'] : [])];
      lines.push(`const res = http.request(${js(r.method)}, ${url}, ${body ?? 'null'}${params.length ? ', {' : ');'}`);
      if (params.length) lines.push(...params, '});');
      lines.push(
        'check(res, {',
        ...unique(
          checksOf(r).map((c) => c.label),
          (n, x) => `${n} (${x})`,
        ).map((label, x) => `  ${js(label)}: () => ${k6Check(checksOf(r)[x]!, s)},`),
        '});',
      );
      return [`  group(${js(names[i])}, () => {`, ...indent(lines, '    '), '  });'];
    }
    if (checksOf(r).some((c) => c.kind === 'latency')) lines.push('const started = Date.now();');
    lines.push(`const res = await request.fetch(${url}, {`, `  method: ${js(r.method)},`);
    if (headers.length) lines.push('  headers: {', ...headers, '  },');
    // a buffer is sent as it is; a text would be read as JSON first
    if (body) lines.push(`  data: ${b?.kind === 'file' ? body : `Buffer.from(${body})`},`);
    if (multipart) lines.push('  multipart: form,');
    if (r.noRedirect) lines.push('  maxRedirects: 0,');
    lines.push('});');
    if (checksOf(r).some((c) => c.kind === 'latency')) lines.push('const took = Date.now() - started;');
    if (r.checks.some((c) => c.kind === 'exists' || c.kind === 'equals')) lines.push('const body = await res.json();');
    for (const c of checksOf(r)) lines.push(playwrightCheck(c, s));
    return [`test(${js(names[i])}, async ({ request }) => {`, ...indent(lines, '  '), '});'];
  });
  if (files.size) out.push('', ...[...files].map(([path, name]) => `const ${name} = open(${s(path)}, 'b');`));
  if (k6) out.push('', 'export default function () {', ...tests.flat(), '}');
  else for (const x of tests) out.push('', ...x);
  return out.join('\n') + '\n';
}

function k6Check(c: CodeCheck, s: (t: string) => string): string {
  switch (c.kind) {
    case 'status':
      return c.code !== undefined ? `res.status === ${c.code}` : `/${c.pattern}/.test(String(res.status))`;
    case 'latency':
      return `res.timings.duration <= ${c.max}`;
    case 'exists':
      return `pick(res, ${js(c.path)}) !== undefined`;
    case 'equals':
      return typeof c.expected === 'string' && dynamic(c.expected) ? `String(pick(res, ${js(c.path)})) === ${s(c.expected)}` : `pick(res, ${js(c.path)}) === ${js(c.expected)}`;
    case 'contains':
      return `String(res.body).includes(${s(c.text)})`;
    case 'header': {
      // k6 gives header names in their canonical form (Content-Type)
      const name = js(c.name.toLowerCase().replace(/(^|-)([a-z])/g, (_all, dash: string, l: string) => dash + l.toUpperCase()));
      return c.text === undefined ? `res.headers[${name}] !== undefined` : `String(res.headers[${name}]).includes(${s(c.text)})`;
    }
  }
}

function playwrightCheck(c: CodeCheck, s: (t: string) => string): string {
  const label = js(c.label);
  switch (c.kind) {
    case 'status':
      return c.code !== undefined ? `expect(res.status(), ${label}).toBe(${c.code});` : `expect(String(res.status()), ${label}).toMatch(/${c.pattern}/);`;
    case 'latency':
      return `expect(took, ${label}).toBeLessThanOrEqual(${c.max});`;
    case 'exists':
      return `expect(pick(body, ${js(c.path)}), ${label}).toBeDefined();`;
    case 'equals':
      return typeof c.expected === 'string' && dynamic(c.expected)
        ? `expect(String(pick(body, ${js(c.path)})), ${label}).toBe(${s(c.expected)});`
        : `expect(pick(body, ${js(c.path)}), ${label}).toBe(${js(c.expected)});`;
    case 'contains':
      return `expect(await res.text(), ${label}).toContain(${s(c.text)});`;
    case 'header':
      return c.text === undefined
        ? `expect(res.headers()[${js(c.name.toLowerCase())}], ${label}).toBeDefined();`
        : `expect(res.headers()[${js(c.name.toLowerCase())}], ${label}).toContain(${s(c.text)});`;
  }
}

/* ------------------------------------------------------------------ Python: pytest with requests */

function pytestFile(file: CodeFile): string {
  const all = file.requests;
  const texts = JSON.stringify(all) + JSON.stringify(file.variables);
  const fills = dynamic(texts);
  const s = (text: string) => (dynamic(text) ? `fill(${py(text)})` : py(text));
  const made = DYNAMIC.filter((d) => texts.includes(d));
  const picks = all.some((r) => r.checks.some((c) => c.kind === 'exists' || c.kind === 'equals'));
  const patterns = all.some((r) => checksOf(r).some((c) => c.kind === 'status' && c.pattern));
  const makers: Record<string, string> = {
    $guid: 'str(uuid.uuid4())',
    $randomUUID: 'str(uuid.uuid4())',
    $timestamp: 'str(int(time.time()))',
    $isoTimestamp: 'datetime.now(timezone.utc).isoformat()',
    $randomInt: 'str(random.randint(0, 1000))',
  };
  const imports = [
    fills ? 'import os' : '',
    made.includes('$randomInt') ? 'import random' : '',
    fills || patterns ? 'import re' : '',
    made.includes('$timestamp') ? 'import time' : '',
    made.some((m) => m === '$guid' || m === '$randomUUID') ? 'import uuid' : '',
    made.includes('$isoTimestamp') ? 'from datetime import datetime, timezone' : '',
  ].filter(Boolean);
  const out: string[] = [
    `# ${comment(file.title)}: written by TestPion. Run it with: pytest <this file> (needs: pip install pytest requests)`,
    ...imports,
    ...(imports.length ? [''] : []),
    'import requests',
  ];
  if (fills) {
    out.push(
      '',
      '# Change a value with an environment variable.',
      'VARS = {',
      ...file.variables.map((v) => `    ${py(v.name)}: os.environ.get(${py(envName(v.name))}${v.value !== undefined ? `, ${py(v.value)}` : ''}),`),
      '}',
    );
    if (made.length) out.push('MADE = {', ...made.map((d) => `    ${py(d)}: lambda: ${makers[d]},`), '}');
    out.push(
      '',
      '',
      'def fill(text):',
      '    def value(match):',
      '        name = match.group(1)',
      ...(made.length ? ['        if name in MADE:', '            return MADE[name]()'] : []),
      '        if VARS.get(name) is None:',
      '            raise AssertionError("Set the environment variable TP_" + re.sub(r"\\W", "_", name))',
      '        return fill(VARS[name])',
      '',
      '    return re.sub(r"\\{\\{\\s*([\\w.$-]+)\\s*\\}\\}", value, text)',
    );
  }
  if (picks)
    out.push(
      '',
      '',
      'MISSING = object()',
      '',
      '',
      'def pick(res, *path):',
      '    """The value at a path of the JSON answer; MISSING when it is not there."""',
      '    at = res.json()',
      '    for step in path:',
      '        try:',
      '            at = at[step]',
      '        except (KeyError, IndexError, TypeError):',
      '            return MISSING',
      '    return at',
    );
  const names = unique(
    all.map(
      (r) =>
        `test_${
          r.name
            .normalize('NFKD')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_|_$/g, '') || 'request'
        }`,
    ),
    (n, i) => `${n}_${i}`,
  );
  all.forEach((r, i) => {
    const pairs = (list: Array<[string, string]>) => `[${list.map(([k, v]) => `(${s(k)}, ${s(v)})`).join(', ')}]`;
    const lines: string[] = r.left.map((l) => `# not in this test: ${comment(l)}`);
    lines.push('res = requests.request(', `    ${py(r.method)},`, `    ${s(r.url)},`);
    if (r.params.length) lines.push(`    params=${pairs(r.params)},`);
    if (r.headers.length) lines.push('    headers={', ...r.headers.map(([k, v]) => `        ${py(k)}: ${s(v)},`), '    },');
    if (r.basic) lines.push(`    auth=(${s(r.basic[0])}, ${s(r.basic[1])}),`);
    const b = r.body;
    // (as bytes: a text that is not Latin-1 would be refused)
    if (b?.kind === 'text') lines.push(`    data=${s(b.text)}.encode("utf-8"),`);
    else if (b?.kind === 'form') lines.push(`    data=${pairs(b.fields)},`);
    else if (b?.kind === 'file') lines.push(`    data=open(${s(b.path)}, "rb"),`);
    else if (b?.kind === 'multipart') lines.push('    files=[', ...b.fields.map((f) => `        (${s(f.key)}, ${f.file ? `open(${s(f.value)}, "rb")` : `(None, ${s(f.value)})`}),`), '    ],');
    if (r.noRedirect) lines.push('    allow_redirects=False,');
    lines.push('    timeout=30,', ')');
    for (const c of checksOf(r)) lines.push(pytestCheck(c, s));
    out.push('', '', `def ${names[i]}():`, ...indent(lines, '    '));
  });
  return out.join('\n') + '\n';
}

function pytestCheck(c: CodeCheck, s: (t: string) => string): string {
  const label = py(c.label);
  switch (c.kind) {
    case 'status':
      return c.code !== undefined ? `assert res.status_code == ${c.code}, ${label}` : `assert re.match(${py(c.pattern)}, str(res.status_code)), ${label}`;
    case 'latency':
      return `assert res.elapsed.total_seconds() * 1000 <= ${c.max}, ${label}`;
    case 'exists':
      return `assert pick(res, ${c.path.map(py).join(', ')}) is not MISSING, ${label}`;
    case 'equals': {
      const at = `pick(res, ${c.path.map(py).join(', ')})`;
      if (c.expected === null || typeof c.expected === 'boolean') return `assert ${at} is ${py(c.expected)}, ${label}`;
      return typeof c.expected === 'string' && dynamic(c.expected) ? `assert str(${at}) == ${s(c.expected)}, ${label}` : `assert ${at} == ${py(c.expected)}, ${label}`;
    }
    case 'contains':
      return `assert ${s(c.text)} in res.text, ${label}`;
    case 'header':
      return c.text === undefined ? `assert ${py(c.name)} in res.headers, ${label}` : `assert ${s(c.text)} in res.headers.get(${py(c.name)}, ""), ${label}`;
  }
}
