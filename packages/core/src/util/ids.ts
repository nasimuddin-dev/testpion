import { randomFillSync, randomUUID } from 'node:crypto';

/**
 * Random hex for ids that name things (runs, spans, messages, files), not for secrets: the bytes come from a pool refilled
 * by the system in one call per 4,096 bytes, instead of a call per id (a run makes about ten ids per step).
 */
const POOL = Buffer.allocUnsafe(4096);
let poolAt = POOL.length;
function randomHex(bytes: number): string {
  if (poolAt + bytes > POOL.length) {
    randomFillSync(POOL);
    poolAt = 0;
  }
  const hex = POOL.toString('hex', poolAt, poolAt + bytes);
  poolAt += bytes;
  return hex;
}

export function uuid(): string {
  return randomUUID();
}

/** Short, URL-safe, sortable-ish id: time prefix + random suffix. */
export function shortId(prefix = ''): string {
  const t = Date.now().toString(36);
  return `${prefix}${t}${randomHex(5)}`;
}

/** 16-hex-char span id / 32-hex-char trace id (OpenTelemetry-compatible sizes). */
export function spanId(): string {
  return randomHex(8);
}

export function traceId(): string {
  return randomHex(16);
}

/** `base`, or `base-2`, `base-3` … when `used` has it already; the id is added to `used`. */
export function uniqueId(used: Set<string>, base: string): string {
  let id = base;
  for (let i = 2; used.has(id); i++) id = `${id.replace(/-\d+$/, '')}-${i}`;
  used.add(id);
  return id;
}

/** Names Windows resolves to a device whatever the extension (con.json is the console): never a file name as they are. */
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Whether a file name (with or without an extension) is a Windows device name (CON, nul.txt, COM1 …). */
export function isDeviceFileName(name: string): boolean {
  return DEVICE_NAME.test(name.split('.')[0]!.replace(/[ .]+$/, ''));
}

/**
 * Lower-case words joined by `-`: at most `max` characters (64), `fallback` ('item') when nothing is left. The answer is safe as a file
 * name on every system: a Windows device name (con, nul, com1 …) gets `-item` after it (`con.json` would open the console), and there are
 * no trailing dots or spaces.
 */
export function slugify(name: string, o: { max?: number; fallback?: string } = {}): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, o.max ?? 64) || (o.fallback ?? 'item');
  return isDeviceFileName(slug) ? `${slug}-item` : slug;
}

/**
 * Whether an id can name a file or a folder as it is, on every system: one name (no `/` or `\`, not `.` or `..`), no
 * character Windows refuses (`<>:"|?*`, control characters), no dot or space at either end, not a device name (con,
 * nul …), at most 100 characters. Ids the app makes (`ws-…`, slugs) and ordinary names with spaces or letters of any
 * language pass.
 */
export function isSafeFileId(id: unknown): id is string {
  if (typeof id !== 'string' || !id || id.length > 100) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\\/<>:"|?*\u0000-\u001f\u007f]/.test(id)) return false;
  if (/^[. ]|[. ]$/.test(id)) return false;
  return !isDeviceFileName(id);
}

/** A short hash of text for names (FNV-1a, twice with different seeds: 16 hex characters), the same on every run. */
function nameHash(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b) + 0x9e3779b9;
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/**
 * A file name for an id: the id itself when it is safe (`isSafeFileId`), else its slug with a hash of the exact id
 * (`secrets-1a2b3c4d5e6f7a8b` for `../secrets`) — always the same name for the same id, and never a path. For files and folders named after an id that comes from a file someone else wrote (a workspace id).
 */
export function safeFileName(id: unknown, o: { fallback?: string } = {}): string {
  if (isSafeFileId(id)) return id;
  const text = typeof id === 'string' ? id : '';
  return `${slugify(text, { max: 40, fallback: o.fallback ?? 'id' })}-${nameHash(text)}`;
}
