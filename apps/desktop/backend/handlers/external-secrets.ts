/**
 * RPC handlers: secrets kept in a secret manager (1Password, HashiCorp Vault, AWS Secrets Manager, Azure Key Vault,
 * Google Secret Manager), referenced by an environment variable's value (op://…, vault://…). Reading one runs the
 * manager's command-line tool, so a workspace's references run only once the person allows them on this computer
 * (the trust list, like a stdio MCP server); then they are read before any request or run with that environment.
 */
import { ApsError, allowReviewed, markTrustReviewed, reviewTrust, areSecretReadsTrusted, forgetHost, forgetSecretReads, trustSummary, forgetTrustedCommands, trustHost, trustSecretReads, trustedHosts, environmentSecretRefs, externalSecrets, isCommandTrusted, prefetchEnvironmentSecrets, secretRefCommand, commandLine, trustCommand } from '@testpion/core';
import type { Backend, Handlers } from '../backend.js';
import { teamSecretsHandlers } from './team-secrets.js';

/** References already reported as not allowed in each session (one message each, not one per request; the next user is told too). */
const toldBySession = new WeakMap<Backend, Set<string>>();
const toldOf = (be: Backend) => toldBySession.get(be) ?? toldBySession.set(be, new Set()).get(be)!;

/** Before an RPC call with an environment: read its trusted references; say once which ones wait to be allowed. */
export async function prefetchSecretsFor(be: Backend, params: unknown): Promise<void> {
  const env = (params as { environment?: unknown } | undefined)?.environment;
  if (typeof env !== 'string' || !env) return;
  let store;
  try {
    store = be.ws;
  } catch {
    return;
  }
  const r = await prefetchEnvironmentSecrets(store, env);
  const told = toldOf(be);
  const fresh = r.blocked.filter((b) => !told.has(b.ref));
  for (const b of fresh) told.add(b.ref);
  if (fresh.length) be.host.emit('secrets.blocked', { environment: env, refs: fresh });
  for (const f of r.failed) be.logger.warn(`Secret reference ${f.ref}: ${f.error}`);
}

export function externalSecretsHandlers(be: Backend): Handlers {
  const envOf = (environment: string) => {
    const e = be.ws.getEnvironment(environment);
    if (!e) throw new ApsError('ValidationError', `No environment "${environment}"`);
    return e;
  };
  return {
    // values the team shares in git, encrypted (their own module)
    ...teamSecretsHandlers(be),
    /** An environment's references: the manager, the command that reads them, whether they're allowed and read. */
    /** Hide secrets on the screen: fingerprints of the secret values, to find them in what the window shows (never the values). */
    'secrets.prints': () => be.cover.prints(),
    'secrets.refs': ({ environment }: { environment: string }) =>
      envOf(environment)
        .variables.filter((v) => environmentSecretRefs({ variables: [v] }).length)
        .map((v) => {
          try {
            const c = secretRefCommand(v.value);
            return {
              key: v.key,
              ref: v.value.trim(),
              label: c.label,
              commandLine: commandLine(c.command, c.args),
              allowed: isCommandTrusted(be.ws, c.command, c.args),
              read: externalSecrets.get(v.value, be.ws.root) !== undefined,
            };
          } catch (e) {
            return { key: v.key, ref: v.value.trim(), label: '', commandLine: '', allowed: false, read: false, error: (e as Error).message };
          }
        }),
    /** Allow an environment's references on this computer (all, or the given ones) and read them now. */
    'secrets.allow': async ({ environment, refs }: { environment: string; refs?: string[] }) => {
      for (const ref of environmentSecretRefs(envOf(environment))) {
        if (refs && !refs.includes(ref)) continue;
        const c = secretRefCommand(ref);
        trustCommand(be.ws, c.command, c.args);
        toldOf(be).delete(ref);
      }
      return prefetchEnvironmentSecrets(be.ws, environment);
    },
    /** What this workspace's scripts were allowed on this computer: the hosts `tp.sendRequest` may reach, and reading secrets. */
    'scripts.trust': () => trustSummary(be.ws),
    /** Everything the workspace's files ask for (programs, hosts, secret reads), before any of it runs; `offered`: remember that the person was told. */
    'scripts.review': async ({ offered }: { offered?: boolean } = {}) => {
      const store = be.ws;
      const r = await reviewTrust(store);
      if (offered && r.waiting) markTrustReviewed(store);
      return r;
    },
    /** The person's answer to that list: the programs (by id) and hosts they picked, and whether scripts may read secrets. */
    'scripts.allowReviewed': ({ programs, hosts, secrets }: { programs?: string[]; hosts?: string[]; secrets?: boolean }) => allowReviewed(be.ws, { programs, hosts, secrets }),
    /** The person's answer to "a script was refused": allow a host (`*` = any host) or reading secrets for this workspace. */
    'scripts.allow': ({ host, secrets, command }: { host?: string; secrets?: boolean; command?: { command: string; args?: string[]; cwd?: string; env?: Record<string, string> } }) => {
      // a command step's program, with its arguments, folder and environment variables: exactly what `testpion trust command` allows
      if (command !== undefined) {
        const texts = (o: unknown) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.values(o).every((v) => typeof v === 'string');
        if (!command || typeof command.command !== 'string' || !command.command.trim() || (command.args !== undefined && !(Array.isArray(command.args) && command.args.every((a) => typeof a === 'string'))) || (command.cwd !== undefined && typeof command.cwd !== 'string') || (command.env !== undefined && !texts(command.env)))
          throw new ApsError('ValidationError', 'Name the program to allow: { command, args, cwd, env }');
        trustCommand(be.ws, command.command, command.args ?? [], { ...(command.cwd ? { cwd: command.cwd } : {}), ...(command.env && Object.keys(command.env).length ? { env: command.env } : {}) });
      }
      if (host !== undefined) {
        if (typeof host !== 'string' || !host.trim() || host.length > 253) throw new ApsError('ValidationError', 'Name the host to allow, for example api.example.com');
        trustHost(be.ws, host);
      }
      if (secrets) trustSecretReads(be.ws);
      return { hosts: trustedHosts(be.ws), secretReads: areSecretReadsTrusted(be.ws) };
    },
    /** Forget everything this workspace's scripts and programs were allowed on this computer. */
    'scripts.forget': ({ host, secrets, all }: { host?: string; secrets?: boolean; all?: boolean } = {}) => {
      if (all || (host === undefined && !secrets)) forgetTrustedCommands(be.ws);
      if (host !== undefined) forgetHost(be.ws, host);
      if (secrets) forgetSecretReads(be.ws);
      return trustSummary(be.ws);
    },
    /** Forget the values read (they are read again on the next request), e.g. after rotating a secret. */
    'secrets.refresh': async ({ environment }: { environment?: string }) => {
      externalSecrets.clear();
      return environment ? prefetchEnvironmentSecrets(be.ws, environment) : { fetched: [], blocked: [], failed: [] };
    },
  };
}
