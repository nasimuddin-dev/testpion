/**
 * The MCP Registry (registry.modelcontextprotocol.io, API v0.1): find a public MCP server by name and turn its entry into
 * a server of the workspace. An entry names remote endpoints and packages (npm, PyPI, container images, NuGet) with the
 * arguments, environment variables and headers they take; each becomes one option. What the person has to fill in stays a
 * `{{variable}}`, so a key is never written into the workspace. Nothing is installed or started here: connecting to a
 * program asks first and shows its command line, as for every other server.
 */
import { ApsError } from '../../errors.js';
import type { McpServerConfig } from '../../model/types.js';
import { netFetch } from '../../net/proxy.js';

/** The public registry; another one with the same API (a company's own) by TESTPION_MCP_REGISTRY or `base`. */
export const MCP_REGISTRY = 'https://registry.modelcontextprotocol.io';
const MAX_ANSWER = 4 * 1024 * 1024;

interface Input {
  name?: string;
  value?: string;
  default?: string;
  description?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  choices?: string[];
  variables?: Record<string, Input>;
}
interface Argument extends Input {
  type?: string;
  valueHint?: string;
}
interface RegistryRemote {
  type?: string;
  url?: string;
  headers?: Input[];
  variables?: Record<string, Input>;
}
interface RegistryPackage {
  registryType?: string;
  identifier?: string;
  version?: string;
  runtimeHint?: string;
  transport?: { type?: string };
  runtimeArguments?: Argument[];
  packageArguments?: Argument[];
  environmentVariables?: Input[];
}
interface RegistryServer {
  name: string;
  title?: string;
  description?: string;
  version?: string;
  websiteUrl?: string;
  repository?: { url?: string };
  remotes?: RegistryRemote[];
  packages?: RegistryPackage[];
}

/** A value the server takes that the entry leaves to the person. */
export interface McpRegistryNeed {
  /** The variable that stands for it in the configuration ({{name}}). */
  variable: string;
  name: string;
  where: 'environment' | 'header' | 'url' | 'argument';
  description?: string;
  required: boolean;
  secret: boolean;
  choices?: string[];
}

type WithoutId<T> = T extends unknown ? Omit<T, 'id' | 'name'> : never;
/** One way to run or reach a server of the registry. */
export interface McpRegistryOption {
  /** `npm package`, `Remote (Streamable HTTP)` … */
  label: string;
  /** The command line or the URL. */
  target: string;
  config: WithoutId<McpServerConfig>;
  needs: McpRegistryNeed[];
}

export interface McpRegistryEntry {
  /** The registry's name: `io.github.owner/server`. */
  name: string;
  title: string;
  description?: string;
  version?: string;
  website?: string;
  repository?: string;
  status?: string;
  options: McpRegistryOption[];
  /** The ways the entry offers that TestPion cannot set up, in words. */
  unsupported: string[];
}

/** What a registry entry may start: an entry is written by anyone, so its `runtimeHint` is never taken as a command as is. */
const RUNTIMES = new Set(['npx', 'bunx', 'uvx', 'pipx', 'docker', 'podman', 'dnx']);
const variableName = (s: string) => s.replace(/^-+/, '').replace(/[^\w.-]+/g, '_') || 'value';
const web = (u: string | undefined) => (u && /^https?:\/\//i.test(u) ? u : undefined);

/** Collects what is still to be filled in while the values of an option are written. */
class Filler {
  readonly needs: McpRegistryNeed[] = [];

  private need(where: McpRegistryNeed['where'], name: string, i: Input): string {
    const variable = variableName(name);
    if (!this.needs.some((n) => n.variable === variable))
      this.needs.push({
        variable,
        name,
        where,
        ...(i.description ? { description: i.description } : {}),
        required: !!i.isRequired,
        secret: !!i.isSecret,
        ...(i.choices?.length ? { choices: i.choices } : {}),
      });
    return `{{${variable}}}`;
  }

  /** `{name}` in a value or a URL: its own value or default, else a variable to fill in. */
  template(text: string, where: McpRegistryNeed['where'], variables: Record<string, Input> = {}): string {
    return text.replace(/\{([\w.-]+)\}/g, (_, name: string) => {
      const v = variables[name] ?? { isRequired: true };
      return v.value ?? (v.isSecret ? undefined : v.default) ?? this.need(where, name, v);
    });
  }

  /** The value of an input; undefined: optional and without one, so it is left out. */
  value(i: Input, where: McpRegistryNeed['where'], name: string): string | undefined {
    if (i.value !== undefined) return this.template(i.value, where, i.variables);
    if (i.default !== undefined && !i.isSecret) return i.default;
    if (!i.isRequired && !i.isSecret) return undefined;
    return this.need(where, name, i);
  }

  args(list: Argument[] | undefined): string[] {
    const out: string[] = [];
    for (const a of list ?? []) {
      if (a.type === 'named') {
        if (!a.name) continue;
        const v = this.value(a, 'argument', a.name);
        // a flag without any value is a switch: given when it is required
        if (v !== undefined) out.push(a.name, v);
        else if (a.isRequired) out.push(a.name);
      } else {
        const v = this.value(a, 'argument', a.valueHint ?? a.name ?? 'argument');
        if (v !== undefined) out.push(v);
      }
    }
    return out;
  }

  rows(list: Input[] | undefined, where: McpRegistryNeed['where']): Array<{ key: string; value: string }> {
    return (list ?? []).flatMap((i) => {
      const v = i.name ? this.value(i, where, i.name) : undefined;
      return v === undefined ? [] : [{ key: i.name!, value: v }];
    });
  }
}

const quoted = (s: string) => (/[\s"]/.test(s) ? JSON.stringify(s) : s);

function remoteOption(r: RegistryRemote): McpRegistryOption | string {
  const transport = r.type === 'streamable-http' || r.type === 'sse' ? r.type : undefined;
  if (!transport || !web(r.url)) return `a remote of the type "${r.type ?? 'unknown'}"`;
  const f = new Filler();
  const url = f.template(r.url!, 'url', r.variables);
  const headers = f.rows(r.headers, 'header').map((h) => ({ ...h, enabled: true }));
  return { label: transport === 'sse' ? 'Remote (SSE, legacy)' : 'Remote (Streamable HTTP)', target: url, config: { transport, url, ...(headers.length ? { headers } : {}) }, needs: f.needs };
}

function packageOption(p: RegistryPackage): McpRegistryOption | string {
  const type = p.registryType ?? 'unknown';
  const id = p.identifier ?? '';
  // a name that starts with a dash would be read as an option of the program that runs it
  if (!id || id.startsWith('-') || /\s/.test(id)) return `a ${type} package without a usable name`;
  if (p.transport?.type && p.transport.type !== 'stdio') return `the ${type} package ${id}, which is started by hand and then reached over HTTP`;
  if (p.runtimeHint && !RUNTIMES.has(p.runtimeHint)) return `the ${type} package ${id}, which runs with "${p.runtimeHint}"`;
  const f = new Filler();
  const runtime = f.args(p.runtimeArguments);
  const env = Object.fromEntries(f.rows(p.environmentVariables, 'environment').map((r) => [r.key, r.value]));
  const own = f.args(p.packageArguments);
  const at = (sep: string) => (p.version ? `${id}${sep}${p.version}` : id);
  let command: string;
  let args: string[];
  let label: string;
  if (type === 'npm') {
    command = p.runtimeHint ?? 'npx';
    args = [...(command === 'npx' && !runtime.includes('-y') && !runtime.includes('--yes') ? ['-y'] : []), ...runtime, at('@'), ...own];
    label = 'npm package';
  } else if (type === 'pypi') {
    command = p.runtimeHint ?? 'uvx';
    args = [...(command === 'pipx' && runtime[0] !== 'run' ? ['run'] : []), ...runtime, at(command === 'pipx' ? '==' : '@'), ...own];
    label = 'Python package';
  } else if (type === 'oci') {
    command = p.runtimeHint ?? 'docker';
    const start = runtime[0] === 'run' ? runtime.slice(1) : runtime;
    // the container gets a variable of the environment only when it is named on the command line
    const pass = Object.keys(env).filter((k) => !start.some((a) => a === k || a.startsWith(`${k}=`)));
    args = [
      'run',
      ...(start.includes('-i') ? [] : ['-i']),
      ...(start.includes('--rm') ? [] : ['--rm']),
      ...start,
      ...pass.flatMap((k) => ['-e', k]),
      p.version && !/[:@][^/]+$/.test(id) ? at(':') : id,
      ...own,
    ];
    label = 'Container image';
  } else if (type === 'nuget') {
    command = p.runtimeHint ?? 'dnx';
    args = [...runtime, at('@'), ...(runtime.includes('--yes') ? [] : ['--yes']), ...(own.length ? ['--', ...own] : [])];
    label = 'NuGet package';
  } else return `a package of the type "${type}" (${id})`;
  return { label, target: [command, ...args].map(quoted).join(' '), config: { transport: 'stdio', command, args, ...(Object.keys(env).length ? { env } : {}) }, needs: f.needs };
}

/** A registry entry as TestPion offers it: every way to use the server, ready to save. */
export function mcpRegistryEntry(s: RegistryServer, status?: string): McpRegistryEntry {
  const all = [...(s.remotes ?? []).map(remoteOption), ...(s.packages ?? []).map(packageOption)];
  return {
    name: s.name,
    title: s.title?.trim() || s.name.replace(/^.*\//, ''),
    ...(s.description ? { description: s.description } : {}),
    ...(s.version ? { version: s.version } : {}),
    ...(web(s.websiteUrl) ? { website: s.websiteUrl } : {}),
    ...(web(s.repository?.url) ? { repository: s.repository!.url } : {}),
    ...(status && status !== 'active' ? { status } : {}),
    options: all.filter((o): o is McpRegistryOption => typeof o !== 'string'),
    unsupported: all.filter((o): o is string => typeof o === 'string'),
  };
}

export interface McpRegistryPage {
  registry: string;
  servers: McpRegistryEntry[];
  nextCursor?: string;
}

/** Search the registry by a part of the server's name (the newest version of each). Sends the search text and nothing else. */
export async function searchMcpRegistry(o: { search?: string; limit?: number; cursor?: string; base?: string; signal?: AbortSignal } = {}): Promise<McpRegistryPage> {
  const registry = (o.base || process.env.TESTPION_MCP_REGISTRY || MCP_REGISTRY).replace(/\/+$/, '');
  if (!web(registry)) throw new ApsError('ConfigurationError', `The MCP registry's address is not a web address: ${registry}`);
  const search = o.search?.trim() ?? '';
  if (search && search.length < 3) throw new ApsError('ValidationError', 'Search the registry with at least 3 characters');
  const q = new URLSearchParams({
    version: 'latest',
    limit: String(Math.min(Math.max(Math.trunc(o.limit ?? 30) || 30, 1), 100)),
    ...(search ? { search } : {}),
    ...(o.cursor ? { cursor: o.cursor } : {}),
  });
  const timeout = AbortSignal.timeout(20_000);
  let text: string;
  let status: number;
  try {
    const r = await netFetch(`${registry}/v0.1/servers?${q}`, { headers: { accept: 'application/json' }, signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout });
    status = r.status;
    text = await r.text();
  } catch (e) {
    if (o.signal?.aborted) throw new ApsError('CancelledError', 'The search was stopped');
    throw new ApsError('NetworkError', `The MCP registry could not be reached: ${(e as Error).message}`, {
      suggestions: ['Check the connection, and the proxy in Settings.', 'A server can also be added by hand: its command or its URL.'],
      cause: e,
    });
  }
  let body: { servers?: Array<{ server?: RegistryServer; _meta?: Record<string, { status?: string } | undefined> }>; metadata?: { nextCursor?: string | null } } | undefined;
  try {
    if (text.length <= MAX_ANSWER) body = JSON.parse(text) as typeof body;
  } catch {
    body = undefined;
  }
  if (status !== 200 || !Array.isArray(body?.servers))
    throw new ApsError('ProtocolError', `The MCP registry answered ${status} without a list of servers (${registry})`, { suggestions: ['Try again later, or add the server by hand.'] });
  const servers = body.servers.flatMap((x) => {
    const state = x._meta?.['io.modelcontextprotocol.registry/official']?.status;
    return x.server?.name && state !== 'deleted' ? [mcpRegistryEntry(x.server, state)] : [];
  });
  return { registry, servers, ...(body.metadata?.nextCursor ? { nextCursor: body.metadata.nextCursor } : {}) };
}
