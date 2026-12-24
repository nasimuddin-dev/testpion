import { useEffect, useSyncExternalStore } from 'react';
import { startAi } from '../components/ai/AiAction';
import type { ItemRef } from '@testpion/shared';
import { openRef } from './open-ref';
import { call, on } from '../api';
import { attempt, confirmAction, useApp } from '../store';
import { plural } from './format';
import { toastWithUndo } from './git-items';
import { touchesFiles, type DataChangedEvent, type FileKind } from './data-changed';

/**
 * WF-03 Problems: one list of what is failing in the workspace — files that can't be read, monitors, the latest run
 * (failures and errors told apart), requests whose latest response failed, certificates, flaky tests — from the backend's
 * `stats.attention` (core workspaceAttention, cached by what it reads; `what_needs_attention` and `testpion problems`
 * answer the same). The bottom panel's Problems tab, the status bar's count, Home's "Needs attention" and F8 use it.
 *
 * One read for all of them: the list is module state with one subscription (the status bar is always mounted, so it is
 * always this workspace's), read again once a burst of events settled, and kept as the same array while the answer is
 * the same (a component renders only when the list changed).
 */
export interface Problem {
  kind: 'monitor' | 'certificate' | 'flaky' | 'request' | 'run' | 'file' | 'token' | 'deprecation' | 'convention';
  severity: 'high' | 'medium' | 'low';
  /** What it is about (its kind and item): the handle to snooze it. */
  key: string;
  /** Set aside, for a while (`until`) or until the problem changes. */
  snoozed?: { until?: string; hash: string; at: string };
  /** The owners of what it is about (CODEOWNERS), when the repository names them: the team the problem is for. */
  owners?: string[];
  /** The tenant (environment group) it is about, when it names one. */
  tenant?: string;
  group: string;
  type: 'failure' | 'error' | 'warning';
  /** Repair… can put it right (a problem of the workspace files). */
  repair?: boolean;
  at?: string;
  message: string;
  ref: ItemRef & { monitorId?: string; runId?: string };
}

const NONE: Problem[] = [];
/** The file kinds the list depends on (the rest of a `data.changed` — a run's results, a connection — changes nothing in it). */
const KINDS: FileKind[] = ['collections', 'environments', 'library', 'workspace'];
/** How long after the last event the list is read (a run or an import saves many files in a row). */
const SETTLE_MS = 500;

let current: Problem[] = NONE;
let signature = '';
const listeners = new Set<() => void>();
let users = 0;
let offs: Array<() => void> = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let running = false;
let again = false;

async function read(): Promise<void> {
  if (running) return void (again = true);
  running = true;
  try {
    do {
      again = false;
      if (!useApp.getState().workspace?.path) {
        if (current !== NONE) ((current = NONE), (signature = ''), listeners.forEach((l) => l()));
        continue;
      }
      const list = await call<Problem[]>('stats.attention').catch(() => NONE);
      const sig = JSON.stringify(list);
      if (sig === signature) continue;
      signature = sig;
      current = list;
      listeners.forEach((l) => l());
    } while (again);
  } finally {
    running = false;
  }
}

const soon = () => {
  clearTimeout(timer);
  timer = setTimeout(() => ((timer = undefined), void read()), SETTLE_MS);
};

/** Read the list again now (after a snooze: the row goes at once). */
export const refreshProblems = (): void => void read();

/** Start keeping the list read (the first user starts the subscriptions); returns the stop (the last one ends them). Exported for the tests. */
export function startProblemsLive(): () => void {
  if (users++ === 0) {
    void read();
    offs = [
      on('run.finished', soon),
      on('monitor.result', soon),
      on<DataChangedEvent>('data.changed', (e) => touchesFiles(e, KINDS) && soon()),
      // another workspace opened: its own list (the status bar outlives a workspace switch)
      useApp.subscribe((s, prev) => {
        if (s.workspace?.path !== prev.workspace?.path) ((signature = ''), void read());
      }),
    ];
  }
  return () => {
    if (--users === 0) {
      offs.forEach((o) => o());
      offs = [];
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));

export function useProblems(): Problem[] {
  useEffect(() => startProblemsLive(), []);
  const list = useSyncExternalStore(subscribe, () => current);
  // F8 steps through what is shown (the status bar's count is always mounted, so the list is always this workspace's)
  useEffect(() => noteProblems(list), [list]);
  return list;
}

/** The latest list read by any user of useProblems, for F8 (no extra call per key press). */
let last: Problem[] = [];
let at = -1;
export function noteProblems(list: Problem[]): void {
  if (list !== last) ((last = list), (at = -1));
}

/** F8 / Shift+F8: open the next (or previous) problem, wrapping around; the list is read when nothing has read it yet. */
export async function stepProblem(dir: 1 | -1): Promise<void> {
  if (!last.length) last = await call<Problem[]>('stats.attention').catch(() => []);
  if (!last.length) return useApp.getState().toast('No problems', 'success');
  at = (at + dir + last.length) % last.length;
  const p = last[at]!;
  useApp.getState().toast(`${at + 1}/${last.length} · ${p.message}`, p.severity === 'high' ? 'error' : 'warning');
  void openRef(p.ref);
}

/** Ask the assistant about one problem: its message, kind and what it names (never values). */
export function askAboutProblem(p: Problem): void {
  startAi({ task: 'triage-attention', title: 'What to do about this', context: { items: [{ severity: p.severity, kind: p.kind, type: p.type, message: p.message, ref: p.ref }] }, preflight: true });
}

/** Test hook: the list as a fresh start (the store is module state). */
export function resetProblemsForTest(): void {
  current = NONE;
  signature = '';
  clearTimeout(timer);
  timer = undefined;
  users = 0;
  offs.forEach((o) => o());
  offs = [];
  running = false;
  again = false;
}

/** Repair the workspace files where there is one right answer: what it would do first, then the write, with Undo. */
export async function repairFiles(): Promise<void> {
  type Finding = { message: string; fix?: string };
  await attempt(async () => {
    const plan = await call<{ repaired: Finding[] }>('workspace.check', { dryRun: true });
    if (!plan.repaired.length) return useApp.getState().toast('Nothing to repair in the workspace files', 'info');
    const lines = plan.repaired.slice(0, 8).map((f) => `${f.message}: ${f.fix}`);
    const more = plan.repaired.length - lines.length;
    if (!(await confirmAction({ title: 'Repair workspace files', message: `Repair ${plural(plan.repaired.length, 'problem')}?`, detail: [...lines, ...(more ? [`… and ${more} more`] : [])].join('\n'), confirmLabel: 'Repair' }))) return;
    const done = await call<{ repaired: Finding[]; undoId?: string }>('workspace.check', { fix: true });
    toastWithUndo(`Repaired ${plural(done.repaired.length, 'problem')} in the workspace files`, done.undoId);
  });
}
