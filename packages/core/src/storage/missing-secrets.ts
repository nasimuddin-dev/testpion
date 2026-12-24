/**
 * The secrets this computer still has to fill in: a variable marked secret keeps its value in the OS secret store, never in the
 * workspace files, so after a clone (or on a new computer or in CI) every one of them is empty until its person enters it. This lists
 * them: environment variables and workspace (global) variables that are secret, enabled, and have no value in the secret store.
 * Values are never read out: only whether one exists.
 */
import type { SecretReader } from '../vars/variables.js';
import { envNameForSecret, secretKeys, workspaceSecretReader, WorkspaceSecretStore } from './secrets.js';
import type { WorkspaceStore } from './workspace.js';

export interface MissingSecret {
  scope: 'environment' | 'globals';
  /** The environment's name (environments only). */
  environment?: string;
  key: string;
  /** The environment variable that gives the value to the CLI and CI. */
  envVar: string;
}

export interface MissingSecrets {
  count: number;
  items: MissingSecret[];
  /** "3 secrets have no value on this computer: Staging: apiKey, token; globals: signingKey." or "Every secret has a value." */
  text: string;
  /** The team shares some of these (team-secrets.json), and its key is not on this computer or is an old one: what to do. */
  teamKey?: string;
}

export function missingSecrets(store: Pick<WorkspaceStore, 'id' | 'listEnvironments' | 'workspace'>, given: SecretReader): MissingSecrets {
  const secrets = workspaceSecretReader(given, store); // this workspace's own, not another's of the same names
  const items: Array<MissingSecret & { name: string }> = [];
  for (const env of store.listEnvironments()) {
    for (const v of env.variables) if (v.secret && v.enabled !== false && !secrets.get(secretKeys.envVar(env.id, v.key))) items.push({ name: secretKeys.envVar(env.id, v.key), scope: 'environment', environment: env.name, key: v.key, envVar: envNameForSecret(secretKeys.envVar(env.id, v.key)) });
  }
  for (const v of store.workspace.variables) {
    if ((v as { secret?: boolean }).secret && v.enabled !== false && !secrets.get(secretKeys.workspaceVar(store.id, v.key))) items.push({ name: secretKeys.workspaceVar(store.id, v.key), scope: 'globals', key: v.key, envVar: envNameForSecret(secretKeys.workspaceVar(store.id, v.key)) });
  }
  const groups = new Map<string, string[]>();
  for (const i of items) groups.set(i.environment ?? 'globals', [...(groups.get(i.environment ?? 'globals') ?? []), i.key]);
  const text = items.length ? `${items.length} ${items.length === 1 ? 'secret has' : 'secrets have'} no value on this computer: ${[...groups].map(([g, keys]) => `${g}: ${keys.join(', ')}`).join('; ')}.` : 'Every secret has a value.';
  const team = items.length && secrets instanceof WorkspaceSecretStore ? secrets.team.status() : undefined;
  const inFile = new Set(team?.names);
  const teamKey = team?.why && items.some((i) => inFile.has(i.name)) ? `The team shares ${items.filter((i) => inFile.has(i.name)).length} of them. ${team.why} (testpion secrets team unlock).` : undefined;
  return { count: items.length, items: items.map(({ name: _name, ...i }) => i), text: teamKey ? `${text} ${teamKey}` : text, ...(teamKey ? { teamKey } : {}) };
}
