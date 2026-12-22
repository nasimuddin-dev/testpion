import { environmentRef } from '@testpion/shared';
import { call } from '../api';
import { promptText, toastError, useApp } from '../store';
import type { Environment } from '../types';
import { activeRef, isActiveEnvironment } from './active-environment';
import { refreshEnvironments } from './environments-store';
import { uid } from './format';
import type { NodeMenuCtx } from './node-menu';
import { deleteWithUndo, restoreDeleted } from './undo-delete';

/**
 * What an environment's row does, the same in every list of environments (the Environments view and the Environments pane
 * beside the other views): one menu, and the actions behind it. A list says how it opens one and how it renames in place.
 */
export interface EnvironmentMenuHost {
  /** Every environment, in order (not the filtered list: names, first and last are judged by all of them). */
  envs: Environment[];
  /** The active environment, as the store keeps it. */
  active?: string;
  /** The workspace is a git repository (History …). */
  repo?: boolean;
  open(e: Environment): void;
  /** Start renaming the row in place. */
  rename(e: Environment): void;
  duplicate(e: Environment): void;
  delete(e: Environment): void;
  move(e: Environment, to: number): void;
}

/** An environment's menu (lib/node-menu.ts builds it): open, make active, rename, duplicate, move, history, delete with Undo. */
export function environmentMenu(e: Environment, h: EnvironmentMenuHost): NodeMenuCtx {
  const { envs } = h;
  const at = envs.findIndex((x) => x.id === e.id);
  return {
    ref: { kind: 'environment', environmentId: e.id },
    name: e.name,
    repo: h.repo,
    on: {
      open: () => h.open(e),
      makeActive: () => void useApp.getState().setEnvironment(environmentRef(envs, e)),
      rename: () => h.rename(e),
      duplicate: () => h.duplicate(e),
      delete: () => h.delete(e),
      // the order every environment picker uses: the menu does what dragging a row does
      moveUp: () => h.move(e, at - 1),
      moveDown: () => h.move(e, at + 1),
    },
    disabled: {
      ...(isActiveEnvironment(envs, e, h.active) ? { makeActive: 'It is the active environment' } : e.problem ? { makeActive: 'Its file cannot be read' } : {}),
      ...(at === 0 ? { moveUp: 'It is first already' } : {}),
      ...(at === envs.length - 1 ? { moveDown: 'It is last already' } : {}),
      // from another workspace's folder (workspace.json `shared`): changed there; Duplicate makes a copy of this workspace's own
      ...(e.shared ? Object.fromEntries(['rename', 'delete', 'moveUp', 'moveDown'].map((k) => [k, sharedReason(e)])) : {}),
    },
  };
}

/** Why a shared environment is not renamed, moved or deleted here. */
export const sharedReason = (e: Environment): string => `Shared from ${e.shared}: change it there`;

/** Why an environment cannot take this name; undefined when it can. */
export const nameProblem = (envs: Environment[], e: Environment, name: string): string | undefined =>
  envs.some((x) => x.id !== e.id && x.name.toLowerCase() === name.toLowerCase()) ? 'Another environment has this name' : undefined;

const refresh = async () => {
  await refreshEnvironments();
  await useApp.getState().refreshWorkspace();
};

/** Ask for a name and create an environment with a `baseUrl` row; undefined when cancelled. */
export async function createEnvironment(): Promise<Environment | undefined> {
  const name = (await promptText('New environment', { message: 'Environment name', placeholder: 'Staging', okLabel: 'Create' }))?.trim();
  if (!name) return undefined;
  const env: Environment = { id: uid('env-'), name, variables: [{ key: 'baseUrl', value: '', enabled: true }] };
  await call('env.save', { env });
  await refresh();
  return env;
}

/** Rename: the active environment (chosen by name) stays active. Resolves to whether it was saved. */
export async function renameEnvironment(envs: Environment[], env: Environment, name: string): Promise<boolean> {
  try {
    await call('env.save', { env: { ...env, name } });
    await refreshEnvironments();
    if (isActiveEnvironment(envs, env, useApp.getState().environment)) useApp.getState().setEnvironment(activeRef(envs.map((e) => (e.id === env.id ? { ...e, name } : e)), { ...env, name }));
    await useApp.getState().refreshWorkspace();
    return true;
  } catch (e) {
    toastError(e);
    return false;
  }
}

/** A copy of an environment (secret values are not copied). */
export async function duplicateEnvironment(from: Environment): Promise<Environment> {
  const { shared: _shared, ...own } = from;
  const env: Environment = { ...own, id: uid('env-'), name: `${from.name} copy`, isProduction: false, variables: from.variables.map((v) => (v.secret ? { ...v, value: '' } : v)) };
  await call('env.save', { env });
  await refresh();
  return env;
}

/** At once, with Undo in the message (the environment and its secret values come back from Recently deleted). `row`: the list's row, for the keyboard. */
export const deleteEnvironment = (env: Environment, row: string): Promise<boolean> =>
  deleteWithUndo({
    kind: 'environment',
    name: env.name,
    trash: true,
    focus: row,
    run: async () => {
      await call('env.delete', { id: env.id });
      for (const gone of deleted) gone(env.id);
      await refresh();
    },
    undo: async () => {
      await restoreDeleted('environment', env.id);
      await refresh();
    },
  });

const deleted = new Set<(id: string) => void>();
/** Told when an environment was deleted from any list (the Environments view closes its tabs). */
export function onEnvironmentDeleted(f: (id: string) => void): () => void {
  deleted.add(f);
  return () => void deleted.delete(f);
}

/** Move an environment to position `to` of the whole list; the order is saved and used by every environment picker. Resolves to whether it moved. */
export async function moveEnvironment(envs: Environment[], id: string, to: number): Promise<boolean> {
  const from = envs.findIndex((e) => e.id === id);
  if (from < 0 || to < 0 || to >= envs.length || to === from) return false;
  const next = [...envs];
  const [m] = next.splice(from, 1);
  next.splice(to, 0, m!);
  try {
    await call('env.reorder', { ids: next.map((e) => e.id) });
    await refresh();
    return true;
  } catch (e) {
    toastError(e);
    return false;
  }
}
