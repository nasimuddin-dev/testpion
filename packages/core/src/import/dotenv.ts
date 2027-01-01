import type { Environment, EnvironmentVariable } from '../model/types.js';
import { Redactor } from '../util/redact.js';
import { slugify } from '../util/ids.js';

/**
 * `.env` files (KEY=value lines) as environments: import turns every line into a variable, and keys that
 * look like secrets (tokens, passwords, keys) into secret variables whose values go to the secret store,
 * never into workspace files. Export writes an environment back as `.env` (secret values left out).
 */

const LINE = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=(.*)$/;

/** A `.env` file: every non-empty, non-comment line is KEY=value (at least one). */
export function isDotenv(text: string): boolean {
  const { entries, other } = readEntries(text);
  return entries.length > 0 && !other;
}

/** The text of a value that starts with a quote, up to the quote that closes it; undefined when none does. */
function quotedText(raw: string): string | undefined {
  if (raw[0] === '"') {
    const inner = /^"((?:[^"\\]|\\[\s\S])*)"/.exec(raw)?.[1];
    return inner?.replace(/\\([nrt"\\])/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c);
  }
  return /^'([^']*)'/.exec(raw)?.[1];
}

/** The most lines one quoted value may have (a certificate has about forty). */
const MAX_VALUE_LINES = 500;

/** Every KEY=value, and whether the text holds lines that are something else. */
function readEntries(text: string): { entries: Array<[string, string]>; other: boolean } {
  const entries: Array<[string, string]> = [];
  let other = false;
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = LINE.exec(lines[i]!);
    if (!m) {
      other ||= !!lines[i]!.trim() && !lines[i]!.trim().startsWith('#');
      continue;
    }
    const raw = m[2]!.trim();
    let value: string | undefined;
    if (raw[0] === '"' || raw[0] === "'") {
      value = quotedText(raw);
      // a quoted value may span lines (a private key); one that is never closed is taken as it stands on its line
      if (value === undefined) {
        const end = lines.findIndex((l, n) => n > i && n < i + MAX_VALUE_LINES && l.includes(raw[0]!) && quotedText([raw, ...lines.slice(i + 1, n + 1)].join('\n')) !== undefined);
        if (end > 0) {
          value = quotedText([raw, ...lines.slice(i + 1, end + 1)].join('\n'));
          i = end;
        } else value = raw.slice(1);
      }
    }
    // unquoted: a " #" starts a comment
    entries.push([m[1]!, value ?? m[2]!.replace(/\s#.*$/, '').trim()]);
  }
  return { entries, other };
}

/** KEY=value pairs, in order; a later duplicate wins. Supports `export`, quotes, escapes and comments. */
export const parseDotenv = (text: string): Array<{ key: string; value: string }> => [...new Map(readEntries(text).entries)].map(([key, value]) => ({ key, value }));

/**
 * An environment from a `.env` file. Secret-looking keys become secret variables: their values are
 * returned separately (`secretValues`) for the secret store and are left out of the environment itself.
 */
export function importDotenv(text: string, name = 'Imported .env', redactor = new Redactor()): { environment: Environment; secretValues: Record<string, string> } {
  const secretValues: Record<string, string> = {};
  const variables: EnvironmentVariable[] = parseDotenv(text).map(({ key, value }) => {
    if (redactor.isSensitiveKey(key) && value) {
      secretValues[key] = value;
      return { key, value: '', secret: true, enabled: true };
    }
    return { key, value, enabled: true };
  });
  return { environment: { id: slugify(name) || 'env', name, variables }, secretValues };
}

/** An environment as `.env` text. Secret values are never written: those keys are left empty with a note. */
export function environmentToDotenv(env: Environment): string {
  const quote = (v: string) => (/^[\w./:@+-]*$/.test(v) ? v : `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`);
  const lines = [`# ${env.name} (exported from TestPion)`];
  for (const v of env.variables) {
    if (!v.key) continue;
    const key = /^[A-Za-z_][\w.-]*$/.test(v.key) ? v.key : v.key.replace(/[^\w.-]/g, '_');
    if (v.secret) lines.push(`# ${key} is a secret: set it here yourself`, `${key}=`);
    else lines.push(`${v.enabled === false ? '# ' : ''}${key}=${quote(v.value ?? '')}`);
  }
  return lines.join('\n') + '\n';
}
