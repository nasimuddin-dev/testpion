import { closeSync, mkdirSync, openSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

/** A lock older than this was left by a process that died: the work under it takes milliseconds. */
const STALE_MS = 5_000;
/** How long a caller waits for the others; then it goes on without the lock (a secret that is not saved is worse than a race). */
const WAIT_MS = 6_000;

/** One try to take `<file>.lock`: made only if it is not there, so one process has it. */
function take(lock: string, dirMode?: number): 'taken' | 'busy' | 'impossible' {
  for (let i = 0; i < 2; i++) {
    try {
      closeSync(openSync(lock, 'wx', 0o600));
      return 'taken';
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && i === 0) {
        mkdirSync(dirname(lock), { recursive: true, mode: dirMode });
        continue;
      }
      // (Windows says EPERM for a file that is being deleted)
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY') return 'impossible';
      const st = statSync(lock, { throwIfNoEntry: false });
      if (!st || Date.now() - st.mtimeMs < STALE_MS) return 'busy';
      rmSync(lock, { force: true });
    }
  }
  return 'busy';
}

/**
 * Read, change and write `file` while no other process does (the app, its MCP server and the command line share
 * secrets.json): two that read the same version and write one after the other would lose what the first one added. `work` is
 * synchronous and short. With nobody else at it, it runs before this function first waits. `dirMode`: the mode of the folder when
 * the lock is the first thing in it (a private file's folder must be private from the start).
 */
export async function withFileLock<T>(file: string, work: () => T, dirMode?: number): Promise<T> {
  const lock = `${file}.lock`;
  const until = Date.now() + WAIT_MS;
  let got = take(lock, dirMode);
  while (got === 'busy' && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 10 + Math.random() * 30));
    got = take(lock, dirMode);
  }
  try {
    return work();
  } finally {
    if (got === 'taken') rmSync(lock, { force: true });
  }
}
