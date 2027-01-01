import { readFileSync } from 'node:fs';
import { externalSecrets, isSecretRef } from './vars/external-secrets.js';
import type { ProviderConfig, AppSettings, AuthConfig, Collection, CollectionNode, Environment, McpServerConfig } from './model/types.js';
import { defaultSettings } from './model/types.js';
import { VariableScope } from './vars/variables.js';
import { savedRequestSpec } from './runner/saved-request.js';
import { Redactor } from './util/redact.js';
import { Logger } from './log/logger.js';
import { ProviderRegistry, type BatchOptions } from './ai/index.js';
import { setAiTimeouts } from './ai/http.js';
import { McpManager, type McpTraceEvent } from './protocols/mcp/client.js';
import { mcpTokenStore } from './protocols/mcp/oauth.js';
import { WebhookHub } from './samplers/webhook.js';
import { BrowserSessions } from './samplers/browser.js';
import type { ExecServices } from './runner/execute.js';
import type { WorkspaceStore } from './storage/workspace.js';
import { recordCertificate } from './storage/certificates.js';
import { recordDeprecation } from './storage/deprecations.js';
import { sharedSpecFile } from './storage/shared-sources.js';
import { deprecationOf, environmentLabel } from '@testpion/shared';
import { secretKeys, workspaceSecrets, type SecretStore } from './storage/secrets.js';
import { CookieJar } from './cookies/cookie-jar.js';
import { productionAllowed } from './net/production-guard.js';
import { syncCustomMetrics } from './eval/rag/custom/compile.js';
import { buildRagJudgeHost, type RagJudgeHost } from './eval/rag/judge.js';
import { prepareAiTask, runAiTask } from './ai/tasks/run.js';
import type { AiSurface } from './storage/ai-usage.js';
import { scriptTrustFor, TRUST_SCRIPTS_ENV, type ScriptTrust } from './scripts/script-trust.js';
import { isCommandTrusted } from './storage/trust.js';
import { SqlPools } from './samplers/sql.js';
import { TRUST_COMMANDS_ENV } from './samplers/command.js';
import { APP_CLAUDE_ID, APP_CLAUDE_SECRET, appClaudeProvider } from './ai/app-provider.js';
import type { NetConfig } from './net/proxy.js';
import type { DeviceCodeNotice } from './protocols/http/oauth-more.js';
import { TraceSink } from './trace/span-checks.js';
import type { ScriptRunner } from './scripts/script-runner.js';
import { ApsError } from './errors.js';

export interface ContextOptions {
  store: WorkspaceStore;
  /**
   * Directory that relative file paths in checks (OpenAPI documents) resolve against, and may not
   * leave. Defaults to the workspace root; the CLI passes the working directory when it runs without one.
   */
  fileRoot?: string;
  secrets: SecretStore;
  settings?: AppSettings;
  environment?: string;
  collectionId?: string;
  /**
   * Which OS environment variables `{{$env.NAME}}` may read: 'all' (only the CLI run commands, where the pipeline decides what
   * is in the environment) or a list of names (the app and the MCP server: Settings ▸ Privacy, empty unless the user adds some).
   */
  envAccess?: 'all' | string[];
  logger?: Logger;
  redactor?: Redactor;
  openExternal?: (url: string) => void | Promise<void>;
  /** Shows the code of an OAuth 2.0 device code grant (default: a line on stderr). */
  onDeviceCode?: (notice: DeviceCodeNotice) => void;
  onMcpEvent?: (serverId: string, e: McpTraceEvent) => void;
  /** Extra runtime variables (CLI `--var k=v`). */
  runtimeVars?: Record<string, unknown>;
  /** Cookie jar to use (desktop: the persistent jar of the workspace or the environment). Defaults to an empty jar for this context. */
  cookieJar?: CookieJar | false | ((environment: Environment | undefined) => CookieJar | undefined);
  /** Providers available besides the workspace's (the app's own Claude provider); a workspace provider with the same id wins. */
  extraProviders?: ProviderConfig[];
  /** Model calls go through the providers' batch APIs: half the price, answers within 24 hours (ai/batch.ts). */
  batch?: BatchOptions;
  /**
   * A production environment: whether data-changing steps may run (net/production-guard.ts). Unset: the consent of the
   * call this context is created in (`allowProductionFor`, the CLI's --allow-production), else none.
   */
  allowProduction?: boolean;
  /** Who is calling, for the AI usage ledger of the judged RAG metrics (default `cli`). */
  aiSurface?: AiSurface;
  /** TESTPION_AI_* variables the judge may read (the CLI and CI pass process.env; the app and the MCP server pass none). */
  aiEnv?: Record<string, string | undefined>;
  /** What the workspace's scripts may do (hosts, secrets). Unset: the workspace's trust list on this computer (scripts/script-trust.ts). */
  scriptTrust?: ScriptTrust;
  /** A command step was refused (its program is not allowed yet): the app offers to allow it. */
  onCommandBlocked?: (command: string, args: string[], setting?: { cwd?: string; env?: Record<string, string> }) => void;
  /** The session's network configuration (proxy, trusted certificates): the steps and sends of this context use it. */
  net?: NetConfig;
  /** Where the scripts of this context run (scripts/script-runner.ts). */
  scriptRunner?: ScriptRunner;
}

export interface EngineContext {
  services: ExecServices;
  vars: VariableScope;
  redactor: Redactor;
  environment?: Environment;
  collection?: Collection;
  dispose(): Promise<void>;
}

/** Load secret values for an environment's secret variables into a plain list (never persisted). */
function environmentVariables(env: Environment | undefined, secrets: SecretStore, scope = ''): Array<{ key: string; value: string; enabled?: boolean; secret?: boolean }> {
  if (!env) return [];
  return env.variables.map((v) => {
    // a secret manager reference (op://…, vault://…): the value read for it (prefetchEnvironmentSecrets), always a secret
    // only a value read for this workspace (scope): another workspace's reads never apply here
    if (isSecretRef(v.value)) return { ...v, value: externalSecrets.get(v.value, scope) ?? '', secret: true };
    return v.secret ? { ...v, value: secrets.get(secretKeys.envVar(env.id, v.key)) ?? '' } : v;
  });
}

/** The judge host of an engine context: the RAG metrics ask the AI task service through it (they import none of ai/tasks). */
export function createRagJudgeHost(o: Omit<Parameters<typeof buildRagJudgeHost>[0], 'tasks'>): RagJudgeHost {
  return buildRagJudgeHost({ ...o, tasks: { prepare: prepareAiTask, run: runAiTask } });
}

/**
 * Build the execution services for a workspace, applying variable precedence:
 * Global → Workspace → Environment → Collection → Request → Runtime.
 * Used identically by the desktop app and the CLI (spec §38: one execution engine).
 */
export function createEngineContext(opts: ContextOptions): EngineContext {
  const settings = opts.settings ?? defaultSettings();
  const redactor = opts.redactor ?? new Redactor(settings.redactFields);
  // the caller's choice, else the user's list from Settings, else NO variable: an agent (MCP) or a shared collection must not read
  // the environment unless the person allowed it. The CLI run commands pass `'all'` themselves (cli/shared.ts).
  // the workspace's own secrets (its environments', its variables') are read in its scope on this computer (storage/secret-scopes.ts)
  const secrets = workspaceSecrets(opts.secrets, opts.store);
  const vars = new VariableScope(secrets, redactor, { allowEnv: true, envAccess: opts.envAccess ?? settings.envVariables ?? [] });
  const { store } = opts;
  // the workspace's own metrics (metrics/*.yaml) are registered before any run, try or estimate can name one
  try {
    syncCustomMetrics(store);
  } catch {
    /* a metric file that cannot be read never stops the engine; `testpion rag metric validate` says what is wrong */
  }

  vars.setScope('global', settings.globalVariables ?? []);
  vars.setScope('workspace', [
    // built-in: absolute path of the workspace (useful for stdio MCP commands and dataset paths)
    { key: 'workspaceDir', value: store.root.split('\\').join('/') },
    ...store.workspace.variables.map((v) => ((v as { secret?: boolean }).secret ? { ...v, value: secrets.get(secretKeys.workspaceVar(store.id, v.key)) ?? '', secret: true } : v)),
  ]);
  // read-only views (parsed once per change of the file): the context only looks at the environment and the collection
  const environment = opts.environment ? store.environmentView(opts.environment) : undefined;
  // an environment that was named and is not there (deleted, renamed, or a name two tenants share) is an error: going on
  // without one would send requests with unresolved variables and without the production guard
  if (opts.environment && !environment) throw new ApsError('ConfigurationError', `No environment "${opts.environment}"`, { why: store.listEnvironments().filter((e) => e.name.toLowerCase() === String(opts.environment).trim().toLowerCase()).length > 1 ? 'Several environments have this name: name one by its group ("Acme ▸ Staging").' : 'It was deleted or renamed, or its file cannot be read.', suggestions: ['Choose an environment that exists, or none.'] });
  // built-in: the environment's name and its group (a tenant), so one request or dataset path serves every tenant ({{$group}}/users.csv)
  vars.setScope('environment', environment ? [{ key: '$environment', value: environment.name }, { key: '$group', value: environment.group ?? '' }, ...environmentVariables(environment, secrets, store.root)] : []);
  let collection: Collection | undefined;
  if (opts.collectionId) {
    try {
      collection = store.collectionView(opts.collectionId);
      vars.setScope('collection', collection.variables);
    } catch {
      /* collection missing — ignore */
    }
  }
  if (opts.runtimeVars) vars.setScope('runtime', opts.runtimeVars);

  const mcpServers = store.getMcpServers().map((s) => store.resolveMcpServer(s));
  const resolveMcp = (ref: string | McpServerConfig): McpServerConfig | undefined => {
    if (typeof ref !== 'string') return vars.resolveDeep(ref);
    const r = ref.toLowerCase();
    const cfg = mcpServers.find((s) => s.id.toLowerCase() === r) ?? mcpServers.find((s) => s.name.toLowerCase() === r);
    return cfg ? vars.resolveDeep(cfg) : undefined;
  };
  const mcp = new McpManager(resolveMcp, redactor, opts.onMcpEvent, mcpTokenStore(opts.secrets, store));
  const own = store.getProviders();
  // the app's Claude provider whenever its key is in a secret store (the OS store in the app,
  // TESTPION_SECRET_APP_ANTHROPIC_APIKEY for the CLI and CI)
  const extra = [...(opts.extraProviders ?? [])];
  if (!extra.some((p) => p.id === APP_CLAUDE_ID) && opts.secrets.get(APP_CLAUDE_SECRET))
    extra.push(appClaudeProvider((settings.assistantProvider === APP_CLAUDE_ID && settings.assistantModel) || undefined));
  const providers = new ProviderRegistry([...own, ...extra.filter((p) => !own.some((o) => o.id === p.id))], vars, redactor, opts.batch);
  const logger = opts.logger ?? new Logger(settings.logLevel, redactor);
  setAiTimeouts({ requestMs: settings.ai?.requestTimeoutMs, idleMs: settings.ai?.idleTimeoutMs }); // how long a model may be silent (Settings ▸ AI)

  const sqlPools = new SqlPools();
  const webhooks = new WebhookHub();
  const browsers = new BrowserSessions();
  const traces = new TraceSink();
  const services: ExecServices = {
    vars,
    sqlPools,
    webhooks,
    browsers,
    traces,
    // a command step: this exact program and arguments were allowed for the workspace on this computer (or the run's own switch)
    commandAllowed: (command, args, setting) => process.env[TRUST_COMMANDS_ENV] === '1' || isCommandTrusted(store, command, args, setting),
    onCommandBlocked: (command, args, setting) => (opts.onCommandBlocked?.(command, args, setting), logger.warn(`A command step tried to run "${command}", which is not allowed for this workspace on this computer (testpion trust command, or ${TRUST_COMMANDS_ENV}=1)`)),
    providers,
    mcp,
    mcpServers,
    redactor,
    pricing: settings.pricing,
    logger,
    defaultTimeoutMs: settings.defaultTimeoutMs,
    maxPreviewBytes: settings.maxPreviewBytes,
    inheritedAuth: collection?.auth,
    savedRequest: collection ? (ref) => savedRequestSpec(collection, ref, (name) => vars.describe(name)?.scope === 'runtime') : undefined,
    openExternal: opts.openExternal,
    onDeviceCode: opts.onDeviceCode,
    cookieJar: opts.cookieJar === false ? undefined : ((typeof opts.cookieJar === 'function' ? opts.cookieJar(environment) : opts.cookieJar) ?? new CookieJar()),
    environmentName: environment?.name,
    production: environment?.isProduction ? { environment: environment.name, allowed: opts.allowProduction ?? productionAllowed() } : undefined,
    // an `openapi` check may name an API definition a shared folder gives (../platform-shared/specs/x.yaml): read-only, nothing else outside
    readFile: (path: string) => readFileSync((!opts.fileRoot && sharedSpecFile(store, path)) || store.safePath(path, opts.fileRoot ?? store.root), 'utf8'),
    workspaceRoot: opts.fileRoot ?? store.root,
    scriptPackage: (name: string) => store.readScriptPackage(name),
    net: opts.net,
    scriptRunner: opts.scriptRunner,
    scriptTrust:
      opts.scriptTrust ??
      scriptTrustFor(store, {
        onBlocked: (b) =>
          logger.warn(
            b.kind === 'host'
              ? `A script tried to send a request to ${b.host}, which this workspace is not allowed to reach from scripts on this computer (allow it in the app, or pass --trust-scripts / ${TRUST_SCRIPTS_ENV}=1)`
              : `Scripts do not see the secret variables ${b.keys.join(', ')}: this workspace is not allowed to read secrets from scripts on this computer (allow it in the app, or pass --trust-scripts / ${TRUST_SCRIPTS_ENV}=1)`,
          ),
      }),
    onCertificate: (url, c) => recordCertificate(store, url, c),
    onDeprecation: (method, url, headers) => recordDeprecation(store, method, url, deprecationOf(headers)),
    // several tenants: the other environments' values (a `no-leak` check with otherEnvironments: true fails a response that holds one)
    otherEnvironmentValues: () => {
      const own = new Set((environment?.variables ?? []).map((v) => String(v.value ?? '')));
      const out: Array<{ environment: string; key: string; value: string }> = [];
      for (const e of store.listEnvironments())
        // (by id: another tenant's environment of the same name is another environment, the very one this check is for)
        if (!e.problem && e.id !== environment?.id)
          for (const v of e.variables) {
            if (v.enabled === false) continue;
            const value = v.secret ? (secrets.get(secretKeys.envVar(e.id, v.key)) ?? '') : String(v.value ?? '');
            if (value.length >= 6 && !own.has(value)) out.push({ environment: environmentLabel(e), key: v.key, value });
          }
      return out;
    },
    ragJudge: createRagJudgeHost({ store, providers, redactor, settings, surface: opts.aiSurface ?? 'cli', env: opts.aiEnv }),
  };
  return { services, vars, redactor, environment, collection, dispose: async () => void (await Promise.all([mcp.close(), sqlPools.closeAll(), webhooks.close(), browsers.close(), traces.close()])) };
}

/** Resolve inherited auth for a request inside a collection (nearest folder wins, then the collection). */
export function inheritedAuthFor(collection: Collection, requestId: string): AuthConfig | undefined {
  const walk = (nodes: CollectionNode[], auth: AuthConfig | undefined): AuthConfig | undefined | null => {
    for (const n of nodes) {
      if (n.kind === 'folder') {
        const a = n.auth && n.auth.type !== 'inherit' ? n.auth : auth;
        const r = walk(n.items, a);
        if (r !== null) return r;
      } else if (n.id === requestId) return auth;
    }
    return null;
  };
  const r = walk(collection.items, collection.auth);
  return r === null ? collection.auth : r;
}
