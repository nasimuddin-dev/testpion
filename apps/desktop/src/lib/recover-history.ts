import { call } from '../api';
import { attempt, useApp } from '../store';
import { plural } from './format';

interface Recovery {
  files: Array<{ file: string; readable: boolean; damagedParts: boolean }>;
  history: number;
  traces: number;
  runs: number;
}

/** Bring back what a damaged history database that was set aside still holds, and say what came back (the message at the start, Settings ▸ Storage). */
export async function recoverHistory(): Promise<void> {
  await attempt(async () => {
    const r = await call<Recovery>('history.recover');
    const got = [r.history && plural(r.history, 'history entry', 'history entries'), r.runs && plural(r.runs, 'run'), r.traces && plural(r.traces, 'trace')].filter(Boolean).join(', ');
    const lost = r.files.some((f) => f.damagedParts) ? ' The damaged parts could not be read.' : '';
    useApp.getState().toast(got ? `Brought back ${got}.${lost}` : 'Nothing could be brought back: the old database cannot be read, and every run on disk is listed.', got ? 'success' : 'info');
  });
}
