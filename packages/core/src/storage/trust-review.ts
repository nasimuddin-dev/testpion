/**
 * What a workspace will ask for on this computer, read from its files before any of it runs: the programs its MCP servers, command
 * steps and secret references start, the hosts its scripts send to, and whether they read secrets. So a person who opens a workspace
 * from git can decide once, with the whole list in front of them, instead of prompt by prompt.
 *
 * It reads text and runs nothing. A script can build a host's name or run code this does not see: what is not listed is still asked
 * for (and refused) when it happens.
 */
import { join } from 'node:path';
import type { CollectionNode, McpServerConfig } from '../model/types.js';
import { loadTestsFromFile } from '../runner/loader.js';
import { isSuiteFile, walkTestFiles } from '../runner/suite-file.js';
import { environmentSecretRefs, secretRefCommand } from '../vars/external-secrets.js';
import { areSecretReadsTrusted, trustFile, commandLine, hostOfUrl, isCommandTrusted, isHostTrusted, trustCommand, trustHost, trustSecretReads, type CommandSetting } from './trust.js';
import { readJson, atomicWrite } from './fsutil.js';
import type { WorkspaceStore } from './workspace.js';

export interface AskedProgram extends CommandSetting {
  /** Names this program with its arguments, folder and variables: what an answer refers to. */
  id: string;
  command: string;
  args: string[];
  /** The line a person reads. */
  line: string;
  /** What starts it: `MCP server "Files"`, `tests/seed.yaml`, `environment Staging`. */
  from: string[];
  allowed: boolean;
}
export interface TrustReview {
  programs: AskedProgram[];
  hosts: Array<{ host: string; from: string[]; allowed: boolean }>;
  /** Scripts that read stored secrets; absent when none does. */
  secretReads?: { from: string[]; allowed: boolean };
  /** How many of them are not allowed yet. */
  waiting: number;
  /** When the person was shown this list for the workspace (so it is offered once). */
  reviewedAt?: string;
}

const MAX_FROM = 5;
const SENDS = /\b(?:tp|pm)\s*\.\s*sendRequest\s*\(\s*(?:\{[^}]{0,400}?\burl\s*:\s*)?(["'`])(https?:\/\/[^"'`\s]+)\1/g;
const READS_VAULT = /\b(?:tp|pm)\s*\.\s*vault\s*\.\s*get\s*\(/;
const READS_ENV = /\b(?:tp|pm)\s*\.\s*(?:environment|variables|collectionVariables|globals)\s*\.\s*get\s*\(\s*["'`]([^"'`]+)["'`]/g;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

/** Reads the workspace's servers, environments, collections and test files (at most `maxFiles`). */
export async function reviewTrust(store: WorkspaceStore, o: { maxFiles?: number } = {}): Promise<TrustReview> {
  const programs = new Map<string, AskedProgram>();
  const hosts = new Map<string, string[]>();
  const secretsFrom: string[] = [];
  const note = (list: string[], from: string) => void (list.length < MAX_FROM && !list.includes(from) && list.push(from));
  const program = (command: string, args: string[], from: string, setting: CommandSetting = {}) => {
    const key = JSON.stringify([command, args, setting.cwd, setting.env]);
    let p = programs.get(key);
    if (!p) programs.set(key, (p = { id: key, command, args, ...setting, line: commandLine(command, args), from: [], allowed: isCommandTrusted(store, command, args, setting) }));
    note(p.from, from);
  };
  const environments = store.listEnvironments().filter((e) => !e.problem);
  const secretNames = new Set(environments.flatMap((e) => e.variables.filter((v) => v.secret).map((v) => v.key)));
  const script = (code: string | undefined, from: string) => {
    if (!code) return;
    for (const m of code.matchAll(SENDS)) {
      const host = hostOfUrl(m[2]!.replace(/\$?\{\{?[^}]*\}\}?/g, ''));
      if (!host || LOOPBACK.has(host) || m[2]!.slice(m[2]!.indexOf('//') + 2).split('/')[0]!.includes('{')) continue; // (a host with a variable in it is asked for when it is known)
      note(hosts.get(host) ?? hosts.set(host, []).get(host)!, from);
    }
    if (READS_VAULT.test(code) || [...code.matchAll(READS_ENV)].some((m) => secretNames.has(m[1]!))) note(secretsFrom, from);
  };
  const server = (s: McpServerConfig) => {
    // one with a variable in its command line is asked for when it starts: only then is the line known
    if (s.transport === 'stdio' && s.command && !/\{\{/.test(commandLine(s.command, s.args))) program(s.command, s.args ?? [], `MCP server "${s.name}"`);
  };
  for (const s of store.getMcpServers()) server(s);
  for (const e of environments)
    for (const ref of environmentSecretRefs(e)) {
      try {
        const c = secretRefCommand(ref);
        program(c.command, c.args, `environment ${e.name}`);
      } catch {
        /* a reference that cannot be read is said where it is used */
      }
    }
  for (const c of store.listCollections()) {
    if (c.problem) continue;
    script(c.preRequestScript, `collection ${c.name}`);
    script(c.testScript, `collection ${c.name}`);
    const walk = (nodes: CollectionNode[], path: string) => {
      for (const n of nodes) {
        const at = `${path} / ${n.name}`;
        const holder = (n.kind === 'folder' ? n : n.request) as { preRequestScript?: string; testScript?: string };
        for (const x of [holder, n as { preRequestScript?: string; testScript?: string }]) {
          script(x.preRequestScript, at);
          script(x.testScript, at);
        }
        if (n.kind === 'folder') walk(n.items, at);
      }
    };
    walk(c.items, c.name);
  }
  let left = o.maxFiles ?? 2000;
  const tests = store.path('tests');
  for (const f of walkTestFiles(tests)) {
    if (isSuiteFile(f)) continue;
    if (left-- <= 0) break;
    const from = `tests/${f.slice(tests.length + 1).replace(/\\/g, '/')}`;
    try {
      for await (const t of loadTestsFromFile(f, undefined, { templates: true })) {
        if (t.type === ('command' as string)) {
          const s = t as unknown as { command: string; args?: string[] } & CommandSetting;
          program(s.command, s.args ?? [], from, { ...(s.cwd ? { cwd: s.cwd } : {}), ...(s.env && Object.keys(s.env).length ? { env: s.env } : {}) });
        }
        script(t.preRequestScript, from);
        script(t.testScript, from);
        script((t as { script?: string }).script, from);
      }
    } catch {
      /* a file that does not read runs nothing */
    }
  }
  const hostList = [...hosts].map(([host, from]) => ({ host, from, allowed: isHostTrusted(store, '*') || isHostTrusted(store, host) }));
  const secretReads = secretsFrom.length ? { from: secretsFrom, allowed: areSecretReadsTrusted(store) } : undefined;
  const list = [...programs.values()];
  const reviewedAt = readJson<{ reviewedAt?: string }>(trustFile(store), {}).reviewedAt;
  return {
    programs: list,
    hosts: hostList,
    ...(secretReads ? { secretReads } : {}),
    waiting: list.filter((p) => !p.allowed).length + hostList.filter((h) => !h.allowed).length + (secretReads && !secretReads.allowed ? 1 : 0),
    ...(reviewedAt ? { reviewedAt } : {}),
  };
}

/** Remember that the person was offered the list of this workspace. */
export function markTrustReviewed(store: Pick<WorkspaceStore, 'root'>): void {
  const file = trustFile(store);
  atomicWrite(file, JSON.stringify({ commands: [], ...readJson<object>(file, {}), reviewedAt: new Date().toISOString() }, null, 2) + '\n');
}

/** The person's answer to the list they were shown: allows what they picked of what the workspace asks for, and nothing that came into it since. */
export async function allowReviewed(store: WorkspaceStore, picked: { programs?: string[]; hosts?: string[]; secrets?: boolean }): Promise<TrustReview> {
  const now = await reviewTrust(store);
  for (const p of now.programs) if (picked.programs?.includes(p.id)) trustCommand(store, p.command, p.args, { ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.env ? { env: p.env } : {}) });
  for (const h of now.hosts) if (picked.hosts?.includes(h.host)) trustHost(store, h.host);
  if (picked.secrets && now.secretReads) trustSecretReads(store);
  return reviewTrust(store);
}
