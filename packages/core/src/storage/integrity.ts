import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isRecord, plural } from '@testpion/shared';
import { beginJournal } from '../git/journal.js';
import { shortId, slugify, uniqueId } from '../util/ids.js';
import { atomicWrite } from './fsutil.js';
import { keepSave, listSaves, readSave } from './local-saves.js';
import { canonicalText } from './stable-files.js';
import type { WorkspaceStore } from './workspace.js';

/**
 * Is a workspace whole? What a bad merge, a copied file, a crash or an edit by hand leaves in the files: a file that is
 * not readable, conflict marks, one id used twice, a call or server that points at a folder or collection that is not
 * there. `testpion doctor` lists it, `doctor --fix` (the app's Repair, an agent's `workspace_check`) repairs what has one
 * right answer; the rest says what to do. A repair is journaled, so `testpion git undo <id>` takes it back.
 */
export type IntegrityCode = 'unreadable' | 'conflict-marks' | 'duplicate-id' | 'missing-folder' | 'missing-collection';

export interface IntegrityFinding {
  code: IntegrityCode;
  severity: 'error' | 'warning';
  /** Workspace-relative path with `/`. */
  file: string;
  /** What is wrong, for people. */
  message: string;
  /** What a repair does; none: a person decides, and `todo` says how. */
  fix?: string;
  todo?: string;
}

export interface IntegrityReport {
  ok: boolean;
  /** Files looked at. */
  files: number;
  findings: IntegrityFinding[];
}

export interface IntegrityRepair extends IntegrityReport {
  /** What was repaired (with `dryRun`: what would be). */
  repaired: IntegrityFinding[];
  dryRun?: boolean;
  /** Takes the repair back: `testpion git undo <id>`. */
  undoId?: string;
}

type Rec = Record<string, unknown>;
interface Look {
  files: number;
  findings: IntegrityFinding[];
  /** The new text of the files a repair changes. */
  writes: Map<string, string>;
}

const CONFLICT = /^<{7} .*$[\s\S]*^={7}\r?$[\s\S]*^>{7} /m;
const LISTS: Record<string, string> = { 'mcp-servers.json': 'servers', 'providers.json': 'providers' };

const parse = (text: string): Rec | undefined => {
  try {
    const v = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    return isRecord(v) ? v : undefined;
  } catch {
    return undefined;
  }
};

function look(store: Pick<WorkspaceStore, 'root' | 'path'>): Look {
  const out: Look = { files: 0, findings: [], writes: new Map() };
  const docs = new Map<string, Rec>();
  const changed = new Set<string>();
  const inDir = (dir: string) => {
    try {
      return readdirSync(store.path(dir)).filter((f) => f.endsWith('.json')).sort().map((f) => `${dir}/${f}`);
    } catch {
      return [];
    }
  };
  const files = [...['workspace.json', 'mcp-servers.json', 'providers.json'].filter((f) => existsSync(store.path(f))), ...inDir('collections'), ...inDir('environments'), ...inDir('library')];

  /* readable? */
  for (const file of files) {
    out.files++;
    let text: string;
    try {
      text = readFileSync(store.path(...file.split('/')), 'utf8');
    } catch (e) {
      out.findings.push({ code: 'unreadable', severity: 'error', file, message: `${file} cannot be read: ${(e as Error).message}`, todo: 'Check the rights of the file, or close the program that holds it.' });
      continue;
    }
    const doc = parse(text);
    if (doc) {
      docs.set(file, doc);
      continue;
    }
    if (CONFLICT.test(text)) {
      out.findings.push({ code: 'conflict-marks', severity: 'error', file, message: `${file} holds the marks of a merge conflict (<<<<<<<)`, todo: 'Settle it in the Git view (Resolve), or with testpion git resolve.' });
      continue;
    }
    // the newest earlier save that reads
    const save = listSaves(store.root, file).find((s) => parse(readSave(store.root, file, s.id) ?? ''));
    out.findings.push({
      code: 'unreadable',
      severity: 'error',
      file,
      message: `${file} is not valid JSON`,
      ...(save ? { fix: `put back the save of ${new Date(save.savedAt).toLocaleString()}` } : { todo: 'Correct the file in a text editor, or restore it from git (testpion git restore).' }),
    });
    if (save) out.writes.set(file, readSave(store.root, file, save.id)!);
  }

  const name = (x: Rec) => (typeof x.name === 'string' && x.name ? `"${x.name}"` : 'an item without a name');
  const id = (x: Rec) => (typeof x.id === 'string' ? x.id : '');

  /* one id in two files: the file named after the id keeps it, the copy gets one from its own name */
  for (const dir of ['collections', 'environments']) {
    const list = [...docs].filter(([f]) => f.startsWith(`${dir}/`));
    const ids = new Set(list.map(([, d]) => id(d)));
    const byId = new Map<string, Array<[string, Rec]>>();
    for (const e of list) if (id(e[1])) byId.set(id(e[1]), [...(byId.get(id(e[1])) ?? []), e]);
    for (const [dup, same] of byId) {
      if (same.length < 2) continue;
      const owner = same.find(([f]) => f === `${dir}/${slugify(dup)}.json`) ?? same[0]!;
      for (const [file, doc] of same) {
        if (file === owner[0]) continue;
        const next = uniqueId(ids, slugify(file.slice(dir.length + 1, -'.json'.length)));
        out.findings.push({ code: 'duplicate-id', severity: 'error', file, message: `${file} has the same id as ${owner[0]} (${dup})`, fix: `give the copy the id ${next}` });
        doc.id = next;
        changed.add(file);
      }
    }
  }

  /* one id twice inside a file, and folders that calls and servers point at */
  const folders = new Map<string, Set<string>>();
  for (const [file, doc] of docs) {
    if (!file.startsWith('collections/')) continue;
    const seen = new Set<string>();
    const dirs = new Set<string>();
    const walk = (nodes: unknown) => {
      if (!Array.isArray(nodes)) return;
      for (const n of nodes) {
        if (!isRecord(n)) continue;
        if (id(n) && seen.has(id(n))) {
          const old = id(n);
          n.id = shortId(n.kind === 'folder' ? 'fld-' : 'req-');
          out.findings.push({ code: 'duplicate-id', severity: 'error', file, message: `${name(n)} in ${name(doc)} has an id that another item has (${old})`, fix: 'give it an id of its own' });
          changed.add(file);
        }
        seen.add(id(n));
        if (n.kind === 'folder') dirs.add(id(n));
        walk(n.items);
      }
    };
    walk(doc.items);
    folders.set(id(doc) || file.slice('collections/'.length, -'.json'.length), dirs);
  }
  // a collection that cannot be read still holds its calls: nothing that points at it is judged
  const unread = new Set(out.findings.filter((f) => f.file.startsWith('collections/') && !docs.has(f.file)).map((f) => f.file.slice('collections/'.length, -'.json'.length)));
  for (const [file, doc] of docs) {
    const key = LISTS[file] ?? (file.startsWith('library/') ? 'items' : undefined);
    const list = key ? doc[key] : undefined;
    if (!Array.isArray(list)) continue;
    const seen = new Set<string>();
    for (const x of list) {
      if (!isRecord(x)) continue;
      if (id(x) && seen.has(id(x))) {
        const next = uniqueId(new Set([...seen, ...list.filter(isRecord).map(id)]), id(x));
        out.findings.push({ code: 'duplicate-id', severity: 'error', file, message: `${name(x)} in ${file} has an id that another item has (${id(x)})`, fix: `give it the id ${next}` });
        x.id = next;
        changed.add(file);
      }
      seen.add(id(x));
      const c = typeof x.collectionId === 'string' ? x.collectionId : undefined;
      if (!c || unread.has(slugify(c))) continue;
      const dirs = folders.get(c);
      if (!dirs) out.findings.push({ code: 'missing-collection', severity: 'warning', file, message: `${name(x)} in ${file} belongs to a collection that is not there (${c})`, todo: 'Restore the collection (Recently deleted, or git), or delete the item.' });
      else if (typeof x.folderId === 'string' && x.folderId && !dirs.has(x.folderId)) {
        out.findings.push({ code: 'missing-folder', severity: 'warning', file, message: `${name(x)} in ${file} is in a folder that is not there (${x.folderId})`, fix: 'move it to the top of its collection' });
        delete x.folderId;
        delete x.after;
        changed.add(file);
      }
    }
  }
  for (const f of changed) out.writes.set(f, canonicalText(f, JSON.stringify(docs.get(f))) ?? JSON.stringify(docs.get(f), null, 2));
  return out;
}

/** What is wrong in the workspace's files. Reads only. */
export function checkIntegrity(store: Pick<WorkspaceStore, 'root' | 'path'>): IntegrityReport {
  const { files, findings } = look(store);
  return { ok: !findings.length, files, findings };
}

/** Repair what has one right answer; what is left is in `findings`. With `dryRun`, only what would be repaired. */
export function repairIntegrity(store: Pick<WorkspaceStore, 'root' | 'path'>, o: { dryRun?: boolean } = {}): IntegrityRepair {
  const l = look(store);
  const repaired = l.findings.filter((f) => f.fix);
  if (o.dryRun || !repaired.length) return { ok: !l.findings.length, files: l.files, findings: l.findings, repaired, ...(o.dryRun ? { dryRun: true } : {}) };
  const entry = beginJournal(store.root, 'repair', `Repair ${plural(repaired.length, 'problem')} of the workspace files`, [...l.writes.keys()]);
  for (const [file, text] of l.writes) {
    keepSave(store.root, file, { force: true });
    atomicWrite(store.path(...file.split('/')), text);
  }
  const after = checkIntegrity(store);
  return { ...after, repaired, undoId: entry.id };
}
