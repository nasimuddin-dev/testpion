import { PM_ALIASES } from './lib/pm-aliases';
import type * as Monaco from 'monaco-editor';
import { call } from './api';
import { isTemplateBlock, parseAsk, withoutJsonComments } from '@testpion/shared';
import { useApp } from './store';
import { inspectVariables, type VarInfo } from './lib/vars-cache';

/**
 * Editor intelligence for every code editor (Monaco): {{variable}} completion, hover and highlighting in
 * all languages, tp script snippets, and JSON Schema completion + validation for JSON editors
 * (MCP tool arguments, gRPC messages …). Installed once, when Monaco loads.
 */

export type { VarInfo };

const DYNAMIC_FALLBACK: VarInfo[] = [
  { name: '$guid', scope: 'dynamic', value: 'A random UUID' },
  { name: '$timestamp', scope: 'dynamic', value: 'Unix time in seconds' },
  { name: '$isoTimestamp', scope: 'dynamic', value: 'The current time, ISO-8601' },
  { name: '$randomInt', scope: 'dynamic', value: 'A whole number from 0 to 1000' },
];
let DYNAMIC: VarInfo[] = DYNAMIC_FALLBACK;
let dynamicLoaded: Promise<void> | undefined;
/** The engine's list of dynamic variables ($guid, $randomFirstName …), fetched once. */
export function dynamicVariables(): Promise<VarInfo[]> {
  return loadDynamic().then(() => DYNAMIC);
}
function loadDynamic(): Promise<void> {
  dynamicLoaded ??= call<Array<{ name: string; description: string }>>('vars.dynamic')
    .then((list) => void (DYNAMIC = list.map((d) => ({ name: d.name, scope: 'dynamic', value: d.description }))))
    .catch(() => undefined);
  return dynamicLoaded;
}

/* ------------------------------------------------------------------ variables (shared cache, lib/vars-cache) */

/** Variables of the active environment (plus collection, workspace and global ones) and the dynamic ones. */
export function editorVariables(): Promise<VarInfo[]> {
  const env = useApp.getState().environment;
  return Promise.all([inspectVariables({ environment: env || undefined }), loadDynamic()])
    .then(([list]) => [...list.filter((v) => v.name !== 'workspaceDir'), ...DYNAMIC])
    .catch(() => DYNAMIC);
}

/** Defined somewhere, or resolved at run time (dynamic values, {{$env.NAME}}, secret references). */
export function isKnownVariable(name: string, known: Set<string>): boolean {
  return known.has(name) || /^\$(env\.|secret|randomInt\()/.test(name);
}

/** The variable reference around a position: `{{name}}` or an unfinished `{{nam`. */
function varAt(line: string, column: number): { name: string; start: number; end: number; open: boolean } | undefined {
  const before = line.slice(0, column - 1);
  const open = /\{\{\s*([\w.$-]*)$/.exec(before);
  if (open) {
    const rest = /^([\w.$-]*)\s*(\}\})?/.exec(line.slice(column - 1))!;
    // the typed part of the name ends at the cursor: the replaced range starts there (not at the braces)
    return { name: open[1]! + rest[1]!, start: column - open[1]!.length, end: column + rest[1]!.length, open: !rest[2] };
  }
  return undefined;
}

const LANGUAGES = ['json', 'jsonl', 'csv', 'javascript', 'typescript', 'plaintext', 'yaml', 'xml', 'html', 'graphql', 'markdown', 'proto', 'shell'];

/* ------------------------------------------------------------------ tp.* snippets */

const SNIPPETS: Array<{ label: string; detail: string; body: string }> = [
  { label: 'tp.test', detail: 'Test with an assertion', body: "tp.test('${1:status is 200}', () => {\n\ttp.response.to.have.status(${2:200});\n});" },
  { label: 'tp.test status code', detail: 'Status code is …', body: "tp.test('Status code is ${1:200}', () => {\n\ttp.response.to.have.status(${1:200});\n});" },
  { label: 'tp.test response time', detail: 'Response time below …', body: "tp.test('Response time is below ${1:500} ms', () => {\n\ttp.expect(tp.response.responseTime).to.be.below(${1:500});\n});" },
  { label: 'tp.test json field', detail: 'JSON field equals …', body: "tp.test('${1:field} is ${2:value}', () => {\n\tconst json = tp.response.json();\n\ttp.expect(json.${1:field}).to.eql(${3:'${2:value}'});\n});" },
  { label: 'tp.test json type', detail: 'JSON field has type …', body: "tp.test('${1:id} is a ${2:number}', () => {\n\ttp.expect(tp.response.json().${1:id}).to.be.a('${2:number}');\n});" },
  { label: 'tp.test header', detail: 'Header is present', body: "tp.test('Has ${1:Content-Type}', () => {\n\ttp.response.to.have.header('${1:Content-Type}');\n});" },
  { label: 'tp.test body contains', detail: 'Body contains text', body: "tp.test('Body contains ${1:text}', () => {\n\ttp.expect(tp.response.text()).to.include('${1:text}');\n});" },
  { label: 'tp.test json schema', detail: 'Response matches a JSON Schema', body: "const schema = {\n\ttype: 'object',\n\trequired: [${1:'id'}],\n};\ntp.test('Matches the schema', () => {\n\ttp.response.to.have.jsonSchema(schema);\n});" },
  { label: 'tp.environment.set', detail: 'Save a value for the next requests', body: "tp.environment.set('${1:token}', tp.response.json().${2:access_token});" },
  { label: 'tp.collectionVariables.set', detail: 'Save a collection variable', body: "tp.collectionVariables.set('${1:name}', ${2:value});" },
  { label: 'tp.environment.get', detail: 'Read an environment variable', body: "const ${1:value} = tp.environment.get('${2:name}');" },
  { label: 'tp.sendRequest', detail: 'Send another request from a script', body: "tp.sendRequest('${1:https://example.com}', (err, res) => {\n\tif (err) return console.log(err);\n\t${2:console.log(res.json());}\n});" },
  { label: 'tp.execution.setNextRequest', detail: 'Choose the next request of a run', body: "tp.execution.setNextRequest('${1:Request name}');" },
  { label: 'tp.visualizer.set', detail: 'Show the response as HTML', body: "tp.visualizer.set(`\n\t<table>{{#each items}}<tr><td>{{name}}</td></tr>{{/each}}</table>\n`, { items: tp.response.json()${1:} });" },
  { label: 'tp.variables.set date (moment)', detail: 'A date for the request, e.g. a week from now', body: "tp.variables.set('${1:dueDate}', moment().add(${2:7}, '${3:days}').format('${4:YYYY-MM-DD}'));" },
  { label: 'tp.variables.set fake value', detail: 'A made-up value (dynamic variable)', body: "tp.variables.set('${1:name}', tp.variables.replaceIn('{{\\$${2:randomFullName}}}'));" },
  { label: 'tp.test lodash', detail: 'Check a list with lodash', body: "tp.test('${1:Every item has an id}', () => {\n\tconst items = tp.response.json()${2:.items};\n\ttp.expect(_.every(items, '${3:id}')).to.be.true;\n});" },
  { label: 'tp.request.headers.upsert', detail: 'Set a request header (pre-request)', body: "tp.request.headers.upsert({ key: '${1:X-Request-Id}', value: ${2:tp.variables.replaceIn('{{\\$uuid}}')} });" },
];

/* ------------------------------------------------------------------ JSON schemas per editor model */

const schemas = new Map<string, unknown>();
/** Codes of the JSON checks for a comment (521) and a comma at the end of a list (519). */
const COMMENT_MARKERS = new Set(['521', '519']);

let monacoRef: typeof Monaco | undefined;

/** Give the JSON editor with this `path` (see CodeEditor) a JSON Schema: completion, hover and validation. */
export function setEditorJsonSchema(path: string, schema: unknown | undefined): void {
  if (schema) schemas.set(path, schema);
  else schemas.delete(path);
  if (!monacoRef) return;
  monacoRef.json.jsonDefaults.setDiagnosticsOptions({
    validate: true,
    allowComments: false,
    enableSchemaRequest: false,
    schemas: [...schemas].map(([p, s]) => ({ uri: `inmemory://schema/${encodeURIComponent(p)}`, fileMatch: [p, `*${p}`], schema: s as never })),
  });
}

/* ------------------------------------------------------------------ variables of one editor */

const locals = new Map<string, string[]>();

/** Names that are defined for the editor with this `path` only, e.g. a prompt's input variables. */
export function setEditorLocalVariables(path: string, names: string[] | undefined): void {
  if (names?.length) locals.set(path, names);
  else locals.delete(path);
}

function localVariablesOf(model: Monaco.editor.ITextModel): VarInfo[] {
  const uri = model.uri.toString();
  for (const [path, names] of locals) if (uri === path || uri.endsWith(`/${path}`) || model.uri.path.replace(/^\//, '') === path) return names.map((name) => ({ name, scope: 'input' }));
  return [];
}

/* ------------------------------------------------------------------ install */

/* ------------------------------------------------------------------ test files (YAML) */

interface TestKeyDoc {
  key: string;
  description: string;
  values?: string[];
  shape?: 'text' | 'list' | 'map' | 'boolean' | 'number';
}
interface TestGuide {
  file: TestKeyDoc[];
  suite: TestKeyDoc[];
  common: TestKeyDoc[];
  byType: Record<string, TestKeyDoc[]>;
  assertion: TestKeyDoc[];
  checkTypes: string[];
  httpMethods: string[];
}
let guide: Promise<TestGuide> | undefined;
const testGuide = () => (guide ??= call<TestGuide>('tests.guide'));

const isTestModel = (model: Monaco.editor.ITextModel) => model.getLanguageId() === 'yaml' && /\/tests\//.test(model.uri.path);
const isSuiteModel = (model: Monaco.editor.ITextModel) => /\.suite\.ya?ml$/.test(model.uri.path);

/**
 * Where the cursor is in a test file, from indentation alone (good enough for YAML written by hand): the parent keys
 * above it, whether it is inside a list item, and the test's type when it is inside a test.
 */
function yamlContext(model: Monaco.editor.ITextModel, lineNumber: number): { path: string[]; type?: string; indent: number; inItem: boolean } {
  const indentOf = (l: string) => l.match(/^\s*/)![0].length;
  const current = model.getLineContent(lineNumber);
  const indent = indentOf(current) + (/^\s*-\s/.test(current) ? 2 : 0);
  const path: string[] = [];
  let want = indent;
  let typeAt: string | undefined;
  for (let n = lineNumber - 1; n >= 1; n--) {
    const l = model.getLineContent(n);
    if (!l.trim() || /^\s*#/.test(l)) continue;
    const i = indentOf(l);
    const item = /^\s*-\s/.test(l);
    // "- id: x" is a list item: its key sits two columns in, level with the item's other keys
    const ki = item ? i + 2 : i;
    const m = /^\s*(?:-\s+)?([\w-]+):\s*(.*)$/.exec(l);
    if (ki < want) {
      if (m) path.unshift(m[1]!);
      want = item ? i : ki;
      if (want === 0) break;
    } else if (item && ki === want) {
      // the first key of the item the cursor is in: a sibling, not a parent; the list's key is further up
      want = i;
    } else if (ki === indent && m && m[1] === 'type' && !typeAt && path.length === 0) typeAt = m[2]!.trim().replace(/^['"]|['"]$/g, '');
  }
  if (!typeAt) {
    // the type written in this item (above or below the cursor), or in the file's defaults
    for (let n = lineNumber - 1; n >= 1; n--) {
      const l = model.getLineContent(n);
      const i = indentOf(l);
      if (!l.trim()) continue;
      if (i < indent - (/^\s*-\s/.test(l) ? 2 : 0)) break;
      const m = /^\s*(?:-\s+)?type:\s*(.*)$/.exec(l);
      if (m && i <= indent) {
        typeAt = m[1]!.trim().replace(/^['"]|['"]$/g, '');
        break;
      }
      if (/^\s*-\s/.test(l) && i < indent) break;
    }
  }
  if (!typeAt) {
    const all = model.getValue();
    const d = /^defaults:\s*\n(?:[ \t]+.*\n)*?[ \t]+type:\s*(\S+)/m.exec(all);
    if (d) typeAt = d[1]!.replace(/^['"]|['"]$/g, '');
  }
  return { path, type: typeAt, indent, inItem: /^\s*-\s/.test(current) };
}

function installTestFileIntel(monaco: typeof Monaco): void {
  const kindOf = (shape?: TestKeyDoc['shape']) => (shape === 'list' ? monaco.languages.CompletionItemKind.Enum : shape === 'map' ? monaco.languages.CompletionItemKind.Struct : monaco.languages.CompletionItemKind.Property);
  monaco.languages.registerCompletionItemProvider('yaml', {
    triggerCharacters: [' ', ':', '-'],
    provideCompletionItems: async (model, position) => {
      if (!isTestModel(model)) return { suggestions: [] };
      const g = await testGuide();
      const line = model.getLineContent(position.lineNumber);
      const before = line.slice(0, position.column - 1);
      const ctx = yamlContext(model, position.lineNumber);
      const word = model.getWordUntilPosition(position);
      const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
      // a value after "key:"
      const kv = /^\s*(?:-\s+)?([\w-]+):\s*(\S*)$/.exec(before);
      if (kv) {
        const key = kv[1]!;
        let values: string[] | undefined;
        const last = ctx.path[ctx.path.length - 1];
        if (key === 'type' && last === 'assertions') values = g.checkTypes;
        else if (key === 'type') values = g.common.find((k) => k.key === 'type')?.values;
        else if (key === 'method' && (ctx.type === 'http' || !ctx.type)) values = g.httpMethods;
        else if (key === 'mode') values = g.byType.websocket?.find((k) => k.key === 'mode')?.values;
        else if (key === 'dependsOn') values = [...model.getValue().matchAll(/^\s*(?:-\s+)?id:\s*['"]?([\w.:-]+)['"]?\s*$/gm)].map((m) => m[1]!);
        if (!values) return { suggestions: [] };
        return { suggestions: values.map((v, i) => ({ label: v, kind: monaco.languages.CompletionItemKind.EnumMember, insertText: v, range, sortText: String(i).padStart(3, '0') })) };
      }
      // a key
      if (!/^\s*(?:-\s+)?[\w-]*$/.test(before)) return { suggestions: [] };
      const last = ctx.path[ctx.path.length - 1];
      let keys: TestKeyDoc[];
      if (isSuiteModel(model)) keys = g.suite;
      else if (last === 'assertions' || last === 'evaluators') keys = g.assertion;
      else if (last === 'tests' || last === 'defaults' || (ctx.path.length === 0 && !/^tests:/m.test(model.getValue()))) keys = [...g.common, ...(ctx.type && g.byType[ctx.type] ? g.byType[ctx.type]! : Object.values(g.byType).flat().filter((k, i, all) => all.findIndex((x) => x.key === k.key) === i))];
      else if (ctx.path.length === 0) keys = g.file;
      else return { suggestions: [] };
      const used = new Set<string>();
      for (let n = position.lineNumber - 1; n >= 1; n--) {
        const l = model.getLineContent(n);
        const i = l.match(/^\s*/)![0].length;
        if (l.trim() && i < ctx.indent - (ctx.inItem ? 2 : 0)) break;
        const m = /^\s*(?:-\s+)?([\w-]+):/.exec(l);
        if (m && i === ctx.indent - (ctx.inItem ? 2 : 0)) used.add(m[1]!);
      }
      return {
        suggestions: keys
          .filter((k) => !used.has(k.key))
          .map((k, i) => ({
            label: k.key,
            kind: kindOf(k.shape),
            detail: k.values ? k.values.slice(0, 6).join(' | ') + (k.values.length > 6 ? ' …' : '') : k.shape,
            documentation: { value: k.description },
            insertText: k.shape === 'list' ? `${k.key}:\n${' '.repeat(ctx.indent)}  - ` : k.shape === 'map' ? `${k.key}:\n${' '.repeat(ctx.indent)}  ` : `${k.key}: `,
            range,
            sortText: String(i).padStart(3, '0'),
          })),
      };
    },
  });

  // hover: what a key means
  monaco.languages.registerHoverProvider('yaml', {
    provideHover: async (model, position) => {
      if (!isTestModel(model)) return null;
      const g = await testGuide();
      const line = model.getLineContent(position.lineNumber);
      const m = /^(\s*(?:-\s+)?)([\w-]+):/.exec(line);
      if (!m) return null;
      const start = m[1]!.length + 1;
      const end = start + m[2]!.length;
      if (position.column < start || position.column > end) return null;
      const ctx = yamlContext(model, position.lineNumber);
      const last = ctx.path[ctx.path.length - 1];
      const pool = isSuiteModel(model) ? g.suite : last === 'assertions' || last === 'evaluators' ? g.assertion : ctx.path.length === 0 && /^tests:/m.test(model.getValue()) ? g.file : [...g.common, ...Object.values(g.byType).flat()];
      const doc = pool.find((k) => k.key === m[2]);
      if (!doc) return null;
      return { range: new monaco.Range(position.lineNumber, start, position.lineNumber, end), contents: [{ value: `**${doc.key}** · ${doc.description}${doc.values ? `\n\nOne of: ${doc.values.join(', ')}` : ''}` }] };
    },
  });

  // problems, from the same lint the CLI and the agents use (tests.lint), a moment after typing stops
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const lint = async (model: Monaco.editor.ITextModel) => {
    if (model.isDisposed()) return;
    // the text these problems are of: when it changed before they arrive, the next lint (already asked for) marks it
    const version = model.getVersionId();
    try {
      const problems = await call<Array<{ severity: 'error' | 'warning' | 'info'; message: string; line: number; column: number; endLine: number; endColumn: number }>>('tests.lint', { content: model.getValue(), path: model.uri.path.replace(/^.*\/tests\//, '') });
      if (model.isDisposed() || model.getVersionId() !== version) return;
      monaco.editor.setModelMarkers(
        model,
        'testpion',
        problems.map((p) => ({
          severity: p.severity === 'error' ? monaco.MarkerSeverity.Error : p.severity === 'warning' ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Info,
          message: p.message,
          startLineNumber: p.line,
          startColumn: p.column,
          endLineNumber: p.endLine,
          endColumn: Math.max(p.endColumn, p.column + 1),
        })),
      );
    } catch {
      /* the backend is away: no markers */
    }
  };
  const watch = (model: Monaco.editor.ITextModel) => {
    if (!isTestModel(model)) return;
    const schedule = () => {
      clearTimeout(timers.get(model.id));
      timers.set(model.id, setTimeout(() => void lint(model), 500));
    };
    model.onDidChangeContent(schedule);
    void lint(model);
  };
  monaco.editor.getModels().forEach(watch);
  monaco.editor.onDidCreateModel(watch);
  // a request body may hold comments (they are not sent): the JSON checks do not mark them there
  monaco.editor.onDidChangeMarkers((uris) => {
    for (const uri of uris) {
      const model = /(^|\/)body\//.test(uri.path) ? monaco.editor.getModel(uri) : null;
      if (!model) continue;
      const markers = monaco.editor.getModelMarkers({ resource: uri, owner: 'json' });
      const kept = markers.filter((m) => !COMMENT_MARKERS.has(String(typeof m.code === 'object' ? m.code.value : m.code)));
      if (kept.length < markers.length && withoutJsonComments(model.getValue()) !== model.getValue()) monaco.editor.setModelMarkers(model, 'json', kept);
    }
  });
}

export function installEditorIntel(monaco: typeof Monaco): void {
  monacoRef = monaco;
  installTestFileIntel(monaco);
  setEditorJsonSchema('__none__', undefined);

  // {{variable}} completion in every language
  for (const lang of LANGUAGES)
    monaco.languages.registerCompletionItemProvider(lang, {
      triggerCharacters: ['{'],
      provideCompletionItems: async (model, position) => {
        const line = model.getLineContent(position.lineNumber);
        const at = varAt(line, position.column);
        if (!at) return { suggestions: [] };
        const vars = [...localVariablesOf(model), ...(await editorVariables())];
        const range = new monaco.Range(position.lineNumber, at.start, position.lineNumber, position.column);
        return {
          suggestions: vars.map((v, i) => ({
            label: { label: v.name, description: v.scope },
            kind: v.scope === 'dynamic' ? monaco.languages.CompletionItemKind.Function : monaco.languages.CompletionItemKind.Variable,
            detail: v.secret ? '•••••• (secret)' : v.value,
            documentation: { value: `**{{${v.name}}}** · ${v.scope ?? 'unknown scope'}${v.secret ? '\n\nSecret: the value is never shown.' : v.value ? `\n\n\`${v.value.slice(0, 200)}\`` : ''}` },
            insertText: at.open ? `${v.name}}}` : v.name,
            range,
            sortText: String(i).padStart(4, '0'),
          })),
        };
      },
    });

  // hover: what a {{variable}} resolves to, and where it comes from
  for (const lang of LANGUAGES)
    monaco.languages.registerHoverProvider(lang, {
      provideHover: async (model, position) => {
        const line = model.getLineContent(position.lineNumber);
        for (const m of line.matchAll(/\{\{\s*([\w.$-]+)\s*\}\}/g)) {
          if (isTemplateBlock(m[1]!)) continue;
          const start = m.index! + 1;
          const end = start + m[0].length;
          if (position.column < start || position.column > end) continue;
          const v = (await editorVariables()).find((x) => x.name === m[1]) ?? (isKnownVariable(m[1]!, new Set()) ? { name: m[1]!, scope: 'resolved at run time', value: m[1]!.startsWith('$env.') ? `environment variable ${m[1]!.slice(5)}` : 'secret' } : undefined);
          return {
            range: new monaco.Range(position.lineNumber, start, position.lineNumber, end),
            contents: [
              v
                ? { value: `**{{${v.name}}}** · ${v.scope ?? ''}\n\n${v.secret ? '•••••• (secret)' : `\`${(v.value ?? '').slice(0, 300)}\``}` }
                : { value: `**{{${m[1]}}}** is not defined in the active environment, collection, workspace or globals.` },
            ],
          };
        }
        return null;
      },
    });

  // highlight {{variables}}: blue when defined, red when not
  monaco.editor.onDidCreateEditor((ed) => {
    const editor = ed as Monaco.editor.ICodeEditor;
    let ids: string[] = [];
    let t: ReturnType<typeof setTimeout> | undefined;
    const paint = async () => {
      const model = editor.getModel();
      if (!model) return;
      const text = model.getValue();
      if (!text.includes('{{')) {
        ids = editor.deltaDecorations(ids, []);
        return;
      }
      const known = new Set([...localVariablesOf(model), ...(await editorVariables())].map((v) => v.name));
      // a script is not a template: {{x}} in it is resolved only where the script asks (tp.variables.replaceIn), and a
      // visualizer's Handlebars template uses the same braces for its own fields, so an unknown name is not an error there
      const script = model.getLanguageId() === 'javascript';
      const decos: Monaco.editor.IModelDeltaDecoration[] = [];
      for (const m of text.matchAll(/\{\{\s*([\w.$-]+)\s*\}\}/g)) {
        if (isTemplateBlock(m[1]!)) continue; // {{else}}: Handlebars, not a variable
        const ok = isKnownVariable(m[1]!, known);
        if (!ok && script) continue;
        const s = model.getPositionAt(m.index!);
        const e = model.getPositionAt(m.index! + m[0].length);
        decos.push({ range: new monaco.Range(s.lineNumber, s.column, e.lineNumber, e.column), options: { inlineClassName: ok ? 'editor-var' : 'editor-var-missing', hoverMessage: ok ? undefined : { value: `**{{${m[1]}}}** is not defined` } } });
        if (decos.length > 2000) break;
      }
      // {{?One-time code|…}}: asked for when the request is sent
      if (!script)
        for (const m of text.matchAll(/\{\{\s*(\?[^{}]+?)\s*\}\}/g)) {
          const q = parseAsk(m[1]!);
          if (!q || decos.length > 2000) continue;
          const s = model.getPositionAt(m.index!);
          const e = model.getPositionAt(m.index! + m[0].length);
          decos.push({ range: new monaco.Range(s.lineNumber, s.column, e.lineNumber, e.column), options: { inlineClassName: 'editor-var', hoverMessage: { value: 'Asked for when the request is sent' } } });
        }
      ids = editor.deltaDecorations(ids, decos);
    };
    const schedule = () => {
      clearTimeout(t);
      t = setTimeout(() => void paint(), 200);
    };
    editor.onDidChangeModelContent(schedule);
    editor.onDidChangeModel(schedule);
    schedule();
  });

  // variable names inside tp.environment.get('…') / tp.variables.set("…") / tp.globals.has(`…`) … (pm.* too)
  const SCOPE_OF: Record<string, string | undefined> = { environment: 'environment', globals: 'global', collectionVariables: 'collection', variables: undefined, iterationData: undefined };
  monaco.languages.registerCompletionItemProvider('javascript', {
    triggerCharacters: ["'", '"', '`'],
    provideCompletionItems: async (model, position) => {
      const lineBefore = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
      const m = /(?:pm|tp)\.(environment|globals|collectionVariables|variables|iterationData)\.(?:get|set|has|unset)\(\s*(['"`])([\w.$-]*)$/.exec(lineBefore);
      if (!m) return { suggestions: [] };
      const scope = SCOPE_OF[m[1]!];
      const vars = (await editorVariables()).filter((v) => v.scope !== 'dynamic' && (!scope || v.scope === scope));
      const range = new monaco.Range(position.lineNumber, position.column - m[3]!.length, position.lineNumber, position.column);
      return {
        suggestions: vars.map((v, i) => ({
          label: { label: v.name, description: v.scope },
          kind: monaco.languages.CompletionItemKind.Variable,
          detail: v.secret ? '•••••• (secret)' : v.value,
          insertText: v.name,
          range,
          sortText: String(i).padStart(4, '0'),
        })),
      };
    },
  });

  // tp snippets in scripts (also offered after pm.)
  monaco.languages.registerCompletionItemProvider('javascript', {
    // after "tp." only providers registered for '.' are asked
    triggerCharacters: ['.'],
    provideCompletionItems: (model, position) => {
      const lineBefore = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
      // "tp.te" / "tp.environment.s" (or pm.…): the snippet replaces the whole expression typed so far
      const expr = /(?:^|[^\w.$])((?:pm|tp)(?:\.\w*)*)$/.exec(lineBefore);
      if (!expr && /\.\s*\w*$/.test(lineBefore)) return { suggestions: [] }; // other member access: the type information handles it
      const word = model.getWordUntilPosition(position);
      const startColumn = expr ? position.column - expr[1]!.length : word.startColumn;
      const range = new monaco.Range(position.lineNumber, startColumn, position.lineNumber, position.column);
      // Postman habits: the pm.* names are listed (only once pm was typed), each labelled as a Postman name and inserting the tp.* one
      const aliases = expr?.[1]?.startsWith('pm')
        ? PM_ALIASES.map((a) => ({
            label: { label: a.pm, description: 'Postman name' },
            kind: monaco.languages.CompletionItemKind.Function,
            detail: `Postman compatibility: inserts ${a.tp}`,
            documentation: { value: `\`${a.pm}\` still runs, but TestPion's own name is \`${a.tp}\`; this inserts that.` },
            insertText: a.tp,
            filterText: a.pm,
            sortText: `~~${a.pm}`,
            range,
          }))
        : [];
      return {
        // tp.* is the app's name for the API. Someone typing pm. (Postman habits) is offered the same tp.* snippets:
        // they match what was typed and replace it with tp.*, so pm never ends up in inserted code.
        suggestions: [...aliases, ...SNIPPETS.map((s) => ({
          label: s.label,
          kind: monaco.languages.CompletionItemKind.Snippet,
          detail: s.detail,
          documentation: { value: '```js\n' + s.body.replace(/\$\{\d+:([^}]*)\}/g, '$1').replace(/\$\{\d+\}/g, '') + '\n```' },
          insertText: s.body,
          insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
          filterText: expr?.[1]?.startsWith('pm') ? s.label.replace(/^tp\./, 'pm.') : s.label,
          sortText: `~${s.label}`,
          range,
        }))],
      };
    },
  });
}
