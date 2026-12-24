import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { ApsError } from '../errors.js';
import type { RawImportFile } from './inputs.js';
import { referredFile, refersToFiles, refsOf } from './spec-files.js';

/** A file, and with an OpenAPI description the files it points at: YAML and JSON files of its own folder and the folders in it, never above it. */
function withReferredFiles(path: string): RawImportFile[] {
  const name = basename(path);
  const files: RawImportFile[] = [{ path: name, data: readFileSync(path) }];
  if (!/\.(ya?ml|json)$/i.test(name)) return files;
  const seen = new Set([name]);
  for (let i = 0; i < files.length && files.length < 2000; i++) {
    const text = String(files[i]!.data);
    if (!refersToFiles(text) || (i === 0 && !/["']?(openapi|swagger)["']?\s*:/.test(text))) continue;
    for (const ref of refsOf(text)) {
      const at = referredFile(ref, files[i]!.path);
      if (!at || seen.has(at)) continue;
      seen.add(at);
      const file = join(dirname(path), ...at.split('/'));
      const st = lstatSync(file, { throwIfNoEntry: false });
      // (a link could lead out of the folder)
      if (st?.isFile() && st.size <= 50 * 1024 * 1024) files.push({ path: at, data: readFileSync(file) });
    }
  }
  return files;
}

/**
 * A file or a folder on disk as the files an import reads (inputs.ts turns them into what the importers take). A folder
 * is read to a depth of 12 with symbolic links, `node_modules`, `.git` and hidden folders left alone, at most 20,000
 * files and 200 MB, so pointing an import at the wrong folder stops with a message instead of reading a disk.
 */
export function readImportPath(path: string): { files: RawImportFile[]; folderName?: string } {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) throw new ApsError('ValidationError', `${path} is a symbolic link: import the file or folder it points at`, { suggestions: [] });
  if (st.isFile()) return { files: withReferredFiles(path) };
  if (!st.isDirectory()) throw new ApsError('ValidationError', `${path} is not a file or a folder`, { suggestions: [] });
  const files: RawImportFile[] = [];
  let total = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 12) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        // (.resources and .postman hold the definition files of a Postman Git collection)
        if (e.name === 'node_modules' || e.name === '.git' || (e.name.startsWith('.') && e.name !== '.' && e.name !== '.resources' && e.name !== '.postman')) continue;
        walk(p, depth + 1);
      } else if (e.isFile()) {
        // (only the collection's own .env at the top is read; a hidden file elsewhere is not a collection file)
        if (e.name.startsWith('.') && !(e.name === '.env' && dir === path)) continue;
        const size = lstatSync(p).size;
        total += size;
        if (files.length >= 20_000 || total > 200 * 1024 * 1024) throw new ApsError('ValidationError', `${path} holds more than 20,000 files or 200 MB`, { suggestions: ['Import the collection’s own folder, not its parent.'] });
        files.push({ path: relative(path, p).replace(/\\/g, '/'), data: size > 50 * 1024 * 1024 ? '' : readFileSync(p) });
      }
    }
  };
  walk(path, 0);
  return { files, folderName: basename(path) };
}
