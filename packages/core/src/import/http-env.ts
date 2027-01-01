import type { Environment, EnvironmentVariable, HttpSettings } from '../model/types.js';
import { DYNAMIC_VARIABLES } from '../vars/dynamic.js';
import { Redactor } from '../util/redact.js';
import { slugify } from '../util/ids.js';
import { askTemplate, questionsIn, templateRegex, parseAsk } from '@testpion/shared';
import { Findings, newDocument, type ImportDocument } from './model.js';
import type { Any } from './import-helpers.js';
import { takeParsed } from './parsed.js';

/**
 * What stands around the requests of an `.http` file: the environment files of the JetBrains HTTP Client and Visual
 * Studio (`http-client.env.json`, with its secrets in `http-client.private.env.json` or `http-client.env.json.user`), the
 * comments that change how a request is sent (`# @no-redirect`, `# @timeout 5`, `# @prompt code`) and the built-in
 * variables with arguments (`{{$randomInt 1 10}}`, `{{$random.uuid}}`).
 */

/* ------------------------------------------------------------------ environment files */

const ENV_FILE = /^http-client\.(?:private\.)?env\.json(?:\.user)?$/i;
const PRIVATE_FILE = /\.private\.env(?:\.json)?$|\.user$/i;

export const isHttpEnvFileName = (name: string): boolean => ENV_FILE.test(name);
export const isPrivateHttpEnvFileName = (name: string): boolean => PRIVATE_FILE.test(name);

/** The public and the private file of one folder, read together (inputs.ts makes it: the private one wins, and its values are secrets). */
interface HttpEnvFiles {
  httpClientEnvironments: 1;
  public?: Any;
  private?: Any;
}

const plain = (v: unknown): v is Any => !!v && typeof v === 'object' && !Array.isArray(v);
const scalar = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const isBundle = (d: Any): d is Any & HttpEnvFiles => d.httpClientEnvironments === 1;

/** What `joinHttpEnvFiles` made. */
export const isHttpEnvBundle = (d: unknown): boolean => plain(d) && isBundle(d);

/**
 * `{ "dev": { "host": "…" }, "prod": { … } }`: an object of environments, each with at least one plain value somewhere.
 * Much other JSON looks like that (an API's answer, the list in a Postman export), so a text counts as one only when its
 * file has the name these files have.
 */
export function isHttpEnv(text: string, name: string | undefined): boolean {
  if (!name || !isHttpEnvFileName(name)) return false;
  let d: unknown;
  try {
    d = JSON.parse(text);
  } catch {
    return false;
  }
  if (!plain(d)) return false;
  const environments = Object.values(d);
  return environments.length > 0 && environments.every(plain) && environments.some((e) => Object.values(e).some(scalar));
}

/** The environment files of one folder as one text for the importer; one that is no JSON object is an error the caller reports. */
export function joinHttpEnvFiles(files: Array<{ name: string; text: string }>): HttpEnvFiles {
  const out: HttpEnvFiles = { httpClientEnvironments: 1 };
  for (const f of files) {
    const d: unknown = JSON.parse(f.text);
    if (!plain(d)) throw new SyntaxError('not a JSON object');
    const side = isPrivateHttpEnvFileName(f.name) ? 'private' : 'public';
    // (a JetBrains private file and a Visual Studio user file in one folder: both count)
    const had: Any = out[side] ?? {};
    out[side] = Object.fromEntries([...new Set([...Object.keys(had), ...Object.keys(d)])].map((k) => [k, plain(had[k]) && plain(d[k]) ? { ...had[k], ...d[k] } : (d[k] ?? had[k])]));
  }
  return out;
}

export function parseHttpEnv(text: string, name = '', redactor = new Redactor()): ImportDocument {
  const d = takeParsed<Any>(text);
  const files: Pick<HttpEnvFiles, 'public' | 'private'> = isBundle(d) ? d : isPrivateHttpEnvFileName(name) ? { private: d } : { public: d };
  const findings = new Findings();
  const unknown: string[] = [];
  const secretValues: Record<string, Record<string, string>> = {};
  const environments: Environment[] = [];
  const ids = new Set<string>();

  const read = (env: string, source: unknown, isPrivate: boolean, into: Map<string, EnvironmentVariable>, secrets: Record<string, string>) => {
    for (const [key, v] of Object.entries(plain(source) ? source : {})) {
      if (key === 'Security' && plain(v)) {
        findings.add({ code: 'NOT_IMPORTED', severity: 'changed', where: [env], field: 'auth', message: `"${env}": its Security settings (the sign-ins of {{$auth.token(…)}}) were not imported: set OAuth 2 as the auth of the collection` });
        continue;
      }
      // a later place (the environment over $shared, the private file over the public one) replaces the value and whether it is a secret
      delete secrets[key];
      if (plain(v) && typeof v.provider === 'string') {
        // Visual Studio: the value is in the user secrets, a key vault or encrypted for this computer
        into.set(key, { key, value: '', secret: true, enabled: true });
        findings.add({ code: 'VALUE_NEEDED', severity: 'changed', where: [env], message: `Values needed: ${key} in the "${env}" environment (the file names where it is kept, ${v.provider}, not the value)` });
        continue;
      }
      const written = typeof v === 'string' ? v : v === null ? '' : scalar(v) ? String(v) : JSON.stringify(v);
      const converted = httpFileVariables(written);
      unknown.push(...converted.unknown);
      const secret = (isPrivate || redactor.isSensitiveKey(key)) && !!converted.text;
      if (secret) secrets[key] = converted.text;
      into.set(key, secret ? { key, value: '', secret: true, enabled: true } : { key, value: converted.text, enabled: true });
    }
  };

  const names = [...new Set([...Object.keys(files.public ?? {}), ...Object.keys(files.private ?? {})])];
  const own = names.filter((n) => n !== '$shared');
  for (const n of own.length ? own : names) {
    const label = n === '$shared' ? 'Shared' : n;
    const variables = new Map<string, EnvironmentVariable>();
    const secrets: Record<string, string> = {};
    for (const part of n === '$shared' ? ['$shared'] : ['$shared', n]) {
      read(label, files.public && Object.hasOwn(files.public, part) ? files.public[part] : undefined, false, variables, secrets);
      read(label, files.private && Object.hasOwn(files.private, part) ? files.private[part] : undefined, true, variables, secrets);
    }
    const base = slugify(label) || 'env';
    let id = base;
    for (let i = 2; ids.has(id); i++) id = `${base}-${i}`;
    ids.add(id);
    environments.push({ id, name: label, variables: [...variables.values()] });
    if (Object.keys(secrets).length) secretValues[id] = secrets;
  }
  const note = unknownVariables(unknown);
  if (note) findings.add({ code: 'TEMPLATE_TAG_UNSUPPORTED', severity: 'changed', where: [], message: note });
  return newDocument('http-env', text, { tool: '.http environments', environments, ...(Object.keys(secretValues).length ? { secretValues } : {}), findings: findings.list });
}

/* ------------------------------------------------------------------ built-in variables */

const KNOWN = new Set(DYNAMIC_VARIABLES.map((v) => v.name));
/** Names of the JetBrains HTTP Client, REST Client and Visual Studio that TestPion calls something else. */
const SAME: Record<string, string> = { '$random.uuid': '$guid', '$random.email': '$randomEmail', '$datetime iso8601': '$isoTimestamp', '$localDatetime iso8601': '$isoTimestamp' };

/** `{{$random.uuid}}`, `{{$randomInt 1 10}}`, `{{$shared host}}` … as TestPion writes them; what it has no variable for stays as text and is named. */
export function httpFileVariables(text: string): { text: string; unknown: string[] } {
  const unknown: string[] = [];
  const out = text.replace(/\{\{[ \t]*(\$[A-Za-z][^{}\r\n]{0,200})\}\}/g, (all, inner: string) => {
    const t = inner.trim().replace(/\s+/g, ' ');
    const shared = /^\$shared ([\w.-]+)$/.exec(t);
    if (shared) return `{{${shared[1]}}}`;
    const to = SAME[t] ?? (KNOWN.has(t) ? t : undefined);
    if (to) return `{{${to}}}`;
    // from, up to but without the last number (in both tools; here the last one is included)
    const range = /^\$(?:randomInt (-?\d+) (-?\d+)|random\.integer\( ?(-?\d+) ?, ?(-?\d+) ?\))$/.exec(t);
    const from = Number(range?.[1] ?? range?.[3]);
    const to1 = Number(range?.[2] ?? range?.[4]) - 1;
    if (range && from <= to1) return `{{$randomInt(${from},${to1})}}`;
    // ($dotenv has a note of its own; $randomInt(1,10) is already TestPion's)
    if (!/^\$dotenv /.test(t) && !/^\$randomInt\(-?\d+, ?-?\d+\)$/.test(t)) unknown.push(all);
    return all;
  });
  return { text: out, unknown };
}

/** The sentence for built-in variables that stay as text. */
export function unknownVariables(list: string[]): string | undefined {
  const all = [...new Set(list)];
  if (!all.length) return undefined;
  return `${all.slice(0, 4).join(', ')}${all.length > 4 ? ` and ${all.length - 4} more` : ''} ${all.length > 1 ? 'have' : 'has'} no TestPion variable and ${all.length > 1 ? 'stay' : 'stays'} as text: set a variable of your own, or compute the value in a pre-request script`;
}

/* ------------------------------------------------------------------ comments that change a request */

export interface HttpDirectives {
  settings: HttpSettings;
  /** `# @prompt name What to ask`: the variable, and the question in its place. */
  prompts: Map<string, string>;
}

/** Comments of other tools that change nothing here (`@name` is read by the importer itself). */
const SILENT = /^(?:name|no-log|note|lang|title|description)$/i;

/** One `# @…` line above a request; `note` is told what has no equivalent. */
export function readDirective(line: string, into: HttpDirectives, note: (what: string) => void): void {
  const m = /^(?:#+|\/\/)\s*@([\w-]+)[ \t]*(.*)$/.exec(line.trim());
  if (!m) return;
  const word = m[1]!.toLowerCase();
  const rest = m[2]!.trim();
  if (word === 'no-redirect') into.settings.followRedirects = false;
  else if (word === 'no-cookie-jar') into.settings.disableCookieJar = true;
  else if (word === 'no-auto-encoding') into.settings.encodeUrl = false;
  else if (word === 'timeout') {
    // seconds, unless a unit says otherwise
    const t = /^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/i.exec(rest);
    const ms = t ? Math.round(Number(t[1]) * { ms: 1, s: 1000, m: 60_000 }[(t[2] ?? 's').toLowerCase() as 's']) : 0;
    if (ms > 0) into.settings.timeoutMs = ms;
    else note(`# @timeout ${rest}: not a time, so it was left out`);
  } else if (word === 'prompt') {
    const p = /^([\w.-]+)\s*(.*)$/.exec(rest);
    if (p) into.prompts.set(p[1]!, askTemplate(p[2]!.trim() || p[1]!));
  } else if (!SILENT.test(word)) note(`# @${word} has no equivalent and was left out`);
}

/** The prompts of a request, put where its variables stand. */
export function askPrompts(lines: string[], prompts: Map<string, string>): string[] {
  if (!prompts.size) return lines;
  return lines.map((l) => l.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (all, name: string) => prompts.get(name) ?? all));
}

/** The other way: `{{?Label}}` in the lines of a request becomes `{{label}}` with a `# @prompt` comment (REST Client's; it has no defaults and no lists). */
export function writePrompts(lines: string[]): { comments: string[]; lines: string[] } {
  const questions = questionsIn(lines.join('\n'));
  if (!questions.length) return { comments: [], lines };
  const names = new Map<string, string>();
  const taken = new Set<string>();
  for (const q of questions) {
    const base = slugify(q.label).replace(/-/g, '_') || 'value';
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
    taken.add(name);
    names.set(q.label, name);
  }
  return {
    comments: questions.map((q) => `# @prompt ${names.get(q.label)} ${q.label}`),
    lines: lines.map((l) =>
      l.replace(templateRegex(), (all, inner: string) => {
        const q = parseAsk(inner);
        return q ? `{{${names.get(q.label)}}}` : all;
      }),
    ),
  };
}

/** The settings the comments below can carry. */
const WRITTEN = new Set<keyof HttpSettings>(['followRedirects', 'disableCookieJar', 'encodeUrl', 'timeoutMs']);
/** The settings of a request that an export has no comment for. */
export const unwrittenSettings = (s: HttpSettings | undefined): string[] => Object.entries(s ?? {}).filter(([k, v]) => v !== undefined && !WRITTEN.has(k as keyof HttpSettings)).map(([k]) => k);

/** The comments that carry a request's settings, for an export. */
export function writeDirectives(s: HttpSettings | undefined): string[] {
  if (!s) return [];
  return [
    ...(s.followRedirects === false ? ['# @no-redirect'] : []),
    ...(s.disableCookieJar ? ['# @no-cookie-jar'] : []),
    ...(s.encodeUrl === false ? ['# @no-auto-encoding'] : []),
    ...(s.timeoutMs ? [`# @timeout ${s.timeoutMs % 1000 ? `${s.timeoutMs} ms` : s.timeoutMs / 1000}`] : []),
  ];
}
