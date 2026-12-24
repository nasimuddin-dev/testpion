/** Sharing the secret values of a workspace with its team (storage/team-secrets.ts): what the app and `testpion secrets team` both do. */
import { ApsError } from '../errors.js';
import { secretKeys, workspaceSecrets, type SecretStore, type WorkspaceSecretStore } from './secrets.js';
import { newTeamKey, TEAM_KEY_ENV, teamKeyName, teamName, type TeamSecretsStatus } from './team-secrets.js';
import type { WorkspaceStore } from './workspace.js';

export interface TeamSecretRow {
  /** The environment's name; undefined: a workspace (global) variable. */
  environment?: string;
  environmentId?: string;
  key: string;
  /** In the team's file. */
  shared: boolean;
  /** This computer has a value of its own (it wins over the team's). */
  local: boolean;
}
export interface TeamStatus extends TeamSecretsStatus {
  /** The team key comes from the environment variable, not from this computer's secret store. */
  keyFromEnv: boolean;
  secrets: TeamSecretRow[];
  /** Names in the file that no secret variable has any more (it was renamed or deleted). */
  leftOver: string[];
}
/** Which secret variables: of one environment (its id or name), or the workspace's own; `keys`: only these. */
export interface TeamScope {
  environment?: string;
  keys?: string[];
}

type Row = { name: string; environmentId?: string; environment?: string; key: string };
function secretRows(store: WorkspaceStore): Row[] {
  const rows: Row[] = [];
  for (const e of store.listEnvironments())
    for (const v of e.variables) if (v.secret && v.key) rows.push({ name: secretKeys.envVar(e.id, v.key), environmentId: e.id, environment: e.name, key: v.key });
  for (const v of store.workspace.variables) if ((v as { secret?: boolean }).secret && v.key) rows.push({ name: secretKeys.workspaceVar(store.id, v.key), key: v.key });
  return rows;
}

function picked(store: WorkspaceStore, o: TeamScope): Row[] {
  const env = o.environment === undefined ? undefined : store.getEnvironment(o.environment);
  if (o.environment !== undefined && !env) throw new ApsError('ConfigurationError', `No environment "${o.environment}"`);
  const rows = secretRows(store).filter((r) => r.environmentId === env?.id);
  const missing = o.keys?.filter((k) => !rows.some((r) => r.key === k)) ?? [];
  if (missing.length) throw new ApsError('ValidationError', `No secret variable ${missing.join(', ')} in ${env ? `the environment ${env.name}` : "the workspace's variables"}`);
  return o.keys ? rows.filter((r) => o.keys!.includes(r.key)) : rows;
}

export function teamStatus(store: WorkspaceStore, given: SecretStore): TeamStatus {
  const secrets = workspaceSecrets(given, store);
  const s = secrets.team.status();
  const inFile = new Set(s.names);
  const rows = secretRows(store);
  const known = new Set(rows.map((r) => r.name));
  return {
    ...s,
    keyFromEnv: !!process.env[TEAM_KEY_ENV]?.trim(),
    secrets: rows.map((r) => ({
      ...(r.environment ? { environment: r.environment, environmentId: r.environmentId } : {}),
      key: r.key,
      shared: inFile.has(r.name),
      local: secrets.here(r.name) !== undefined,
    })),
    leftOver: s.names.filter((n) => !known.has(n)).map((n) => teamName(store.id, n) ?? n),
  };
}

/** Keep a team key on this computer and read it back: a store that cannot keep it says so before anything depends on it. */
async function keep(secrets: WorkspaceSecretStore, workspaceId: string, key: string): Promise<void> {
  await secrets.set(teamKeyName(workspaceId), key);
  if (secrets.here(teamKeyName(workspaceId)) !== key) throw new ApsError('ConfigurationError', 'The team key could not be kept on this computer');
}
const notFromEnv = () => {
  if (process.env[TEAM_KEY_ENV]?.trim())
    throw new ApsError('ConfigurationError', `${TEAM_KEY_ENV} is set, and is the team key of this process`, {
      suggestions: [`Unset ${TEAM_KEY_ENV} first: the key is then kept in this computer's secret store.`],
    });
};

/** Make the team's file with a new key, kept on this computer. Answers with the key, to hand to the team outside git. */
export async function startTeamSecrets(store: WorkspaceStore, given: SecretStore): Promise<string> {
  notFromEnv();
  const secrets = workspaceSecrets(given, store);
  const s = secrets.team.status();
  if (s.exists)
    throw new ApsError('ValidationError', 'This workspace has team secrets already', {
      suggestions: s.key === 'ok' ? ['They open here: share values with `testpion secrets team share`.'] : ['Enter the team key a teammate has: `testpion secrets team unlock`.'],
    });
  const key = newTeamKey();
  await keep(secrets, store.id, key);
  await secrets.team.create(key);
  return key;
}

/** Enter the team key on this computer; refused when it does not open the file. */
export async function unlockTeamSecrets(store: WorkspaceStore, given: SecretStore, key: string): Promise<TeamStatus> {
  notFromEnv();
  const secrets = workspaceSecrets(given, store);
  const s = secrets.team.status();
  if (!s.exists) throw new ApsError('ConfigurationError', 'This workspace has no team secrets yet', { suggestions: ['Pull the latest commits, or make them: `testpion secrets team init`.'] });
  if (!secrets.team.accepts(key.trim()))
    throw new ApsError('ValidationError', 'This key does not open the team secrets of this workspace', { suggestions: ['Ask for the current key: it may have been replaced.'] });
  await keep(secrets, store.id, key.trim());
  return teamStatus(store, given);
}

/** Put this computer's values into the team's file. `skipped`: secret variables with no value of their own here. */
export async function shareSecrets(store: WorkspaceStore, given: SecretStore, o: TeamScope): Promise<{ shared: string[]; skipped: string[] }> {
  const secrets = workspaceSecrets(given, store);
  const shared: string[] = [];
  const skipped: string[] = [];
  for (const r of picked(store, o)) {
    const value = secrets.here(r.name);
    if (value) await secrets.team.set(r.name, value);
    (value ? shared : skipped).push(r.key);
  }
  return { shared, skipped };
}

/** Take values out of the team's file. This computer keeps the value it could read, so nothing stops working here. `leftOver`: also the names no variable has any more. */
export async function unshareSecrets(store: WorkspaceStore, given: SecretStore, o: TeamScope & { leftOver?: boolean }): Promise<{ removed: string[] }> {
  const secrets = workspaceSecrets(given, store);
  const removed: string[] = [];
  if (o.leftOver) {
    const known = new Set(secretRows(store).map((r) => r.name));
    for (const n of secrets.team.names()) if (!known.has(n) && (await secrets.team.delete(n))) removed.push(teamName(store.id, n) ?? n);
    return { removed };
  }
  for (const r of picked(store, o)) {
    const value = secrets.here(r.name) === undefined ? secrets.team.get(r.name) : undefined;
    if (value !== undefined) await secrets.set(r.name, value);
    if (await secrets.team.delete(r.name)) removed.push(r.key);
  }
  return { removed };
}

/** A new team key, with every value encrypted again under it. Whoever has only the old key reads no later version of the file. */
export async function replaceTeamKey(store: WorkspaceStore, given: SecretStore): Promise<{ key: string; secrets: number }> {
  notFromEnv();
  const secrets = workspaceSecrets(given, store);
  const key = newTeamKey();
  return { key, secrets: await secrets.team.rotate(key, (k) => keep(secrets, store.id, k)) };
}

/** The team key as this computer has it, to give to a teammate. */
export function teamKeyHere(store: WorkspaceStore, given: SecretStore): string {
  const secrets = workspaceSecrets(given, store);
  const s = secrets.team.status();
  const key = process.env[TEAM_KEY_ENV]?.trim() || secrets.here(teamKeyName(store.id));
  if (!s.exists || s.key !== 'ok' || !key) throw new ApsError('ConfigurationError', s.why ?? 'This workspace has no team secrets yet');
  return key;
}
