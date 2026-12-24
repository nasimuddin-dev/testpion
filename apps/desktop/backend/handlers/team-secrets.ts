/**
 * RPC handlers: secret values shared with the team in the workspace's folder, encrypted (packages/core/src/storage/team-secrets.ts).
 * A value never goes to the window; the team key does, when the person asks for it to give to a teammate.
 */
import { replaceTeamKey, shareSecrets, startTeamSecrets, teamKeyHere, teamStatus, unlockTeamSecrets, unshareSecrets } from '@testpion/core';
import type { Backend, Handlers } from '../backend.js';

export function teamSecretsHandlers(be: Backend): Handlers {
  const status = () => teamStatus(be.ws, be.secrets);
  return {
    /** What is shared, what this computer has of its own, and whether the team key opens the file here. */
    'secrets.team': () => status(),
    /** Make the file and its key, and share the values this computer has in one environment. Answers with the key. */
    'secrets.teamStart': async ({ environment }: { environment?: string } = {}) => {
      const key = await startTeamSecrets(be.ws, be.secrets);
      if (environment) await shareSecrets(be.ws, be.secrets, { environment });
      return { key };
    },
    'secrets.teamUnlock': ({ key }: { key: string }) => unlockTeamSecrets(be.ws, be.secrets, key),
    /** `environment` left out: the workspace's own variables. */
    'secrets.teamShare': async (p: { environment?: string; keys?: string[] }) => ({ ...(await shareSecrets(be.ws, be.secrets, p)), status: status() }),
    'secrets.teamUnshare': async (p: { environment?: string; keys?: string[]; leftOver?: boolean }) => ({ ...(await unshareSecrets(be.ws, be.secrets, p)), status: status() }),
    /** The key of this computer, to copy for a teammate. */
    'secrets.teamKey': () => ({ key: teamKeyHere(be.ws, be.secrets) }),
    'secrets.teamRotate': () => replaceTeamKey(be.ws, be.secrets),
  };
}
