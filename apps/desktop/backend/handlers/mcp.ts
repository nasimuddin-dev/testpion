/** RPC handlers: MCP servers: connect, discover, call tools, read resources, prompts, tests and mocks. */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  ApsError,
  McpSession,
  appOfTool,
  readMcpApp,
  searchMcpRegistry,
  toolVisibility,
  Tracer,
  normalizeError,
  runChecks,
  shortId,
  dumpMcpMock,
  loadMcpMock,
  mcpResultBody,
  mockFromDiscovery,
  mockServeCommands,
  mockToolResult,
  type McpMockDefinition,
  type CheckConfig,
  type McpServerConfig,
  mcpToolUsage,
  atomicWriteAsync,
  saveTest,
  removeItem,
} from '@testpion/core';
import type { Backend, Handlers } from '../backend.js';
import { mcpSignIn, mcpSignInState, mcpSignOut, mcpTokenStore, placeLooseServers, type WorkspaceStore, approveMcpSnapshot, checkMcpServer, commandLine, isCommandTrusted, selectionCasesInfo, selectServerTools, trustCommand, trustedCommands, writeSelectionCases } from '@testpion/core';

/** Requests an inspected server sent to the client (elicitation, sampling) that wait for the user. */
interface PendingClientRequest {
  serverId: string;
  resolve(result: unknown): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Open workspaces whose servers were looked at once: the first look also places the ones whose collection is gone. */
const looked = new WeakSet<WorkspaceStore>();
/** Every server belongs to a collection: one that names none (an older version, a pull, a file edited by hand) is placed in "MCP servers". */
function placeServers(be: Backend): void {
  const gone = !looked.has(be.ws);
  looked.add(be.ws);
  try {
    const r = placeLooseServers(be.ws, { gone });
    if (r.moved) be.logger.info(`Placed ${r.moved} MCP server(s) in the collection ${r.collection!.name}`);
  } catch (e) {
    // a file that cannot be written: the servers are still listed, the next look tries again
    be.logger.warn(`MCP servers outside a collection could not be moved into one: ${(e as Error).message}`);
  }
}

export function mcpHandlers(be: Backend): Handlers {
  const pending = new Map<string, PendingClientRequest>();
  // ask the UI and wait (at most 10 minutes); the answer comes back with mcp.clientRespond
  const askUser = <T>(serverId: string, serverName: string, kind: 'elicitation' | 'sampling', params: unknown, onTimeout: T): Promise<T> =>
    new Promise<T>((resolve) => {
      const id = shortId('mcpreq-');
      const timer = setTimeout(() => {
        pending.delete(id);
        be.host.emit('mcp.clientRequestDone', { id });
        resolve(onTimeout);
      }, 10 * 60_000);
      pending.set(id, { serverId, resolve: resolve as (r: unknown) => void, timer });
      be.host.emit('mcp.clientRequest', { id, serverId, serverName, kind, params: be.mcpRedactors.get(serverId)?.redact(params) ?? params });
    });
  /** Sign-ins waiting for the browser, by server: Cancel and Disconnect end them. */
  const signingIn = new Map<string, AbortController>(); // bounded: an entry leaves when its sign-in ends
  const tokens = () => mcpTokenStore(be.secrets, be.ws);
  /** A server as it is connected to: the environment's variables filled in. */
  const resolvedServer = (serverId: string, environment?: string) => {
    const cfg = be.ws.getMcpServers().find((s) => s.id === serverId);
    if (!cfg) throw new ApsError('ConfigurationError', `Unknown MCP server ${serverId}`);
    const ctx = be.context({ environment });
    return { cfg, ctx, resolved: be.ws.resolveMcpServer(ctx.vars.resolveDeep(cfg)) };
  };
  const serverRef = (serverId: string) => {
    const cfg = be.ws.getMcpServers().find((x) => x.id === serverId);
    if (!cfg) throw new ApsError('ConfigurationError', `Unknown MCP server ${serverId}`);
    return { id: cfg.id, name: cfg.name };
  };
  const cancelPending = (serverId: string) => {
    for (const [id, p] of pending)
      if (p.serverId === serverId) {
        clearTimeout(p.timer);
        pending.delete(id);
        p.resolve({ action: 'cancel' });
        be.host.emit('mcp.clientRequestDone', { id });
      }
  };
  return {
    /** The user's answer to a server's elicitation or sampling request. */
    'mcp.clientRespond': ({ id, result }: { id: string; result: unknown }) => {
      const p = pending.get(id);
      if (!p) throw new ApsError('ValidationError', 'That request is no longer waiting (it timed out or the server disconnected)');
      clearTimeout(p.timer);
      pending.delete(id);
      p.resolve(result);
    },
    /** Draft a reply to a sampling request with the AI assistant's model (the user reviews it before it is sent). */
    'mcp.sampleDraft': async ({ params, environment }: { params: { systemPrompt?: string; maxTokens?: number; messages: Array<{ role: 'user' | 'assistant'; content: { type: string; text?: string } }> }; environment?: string }) =>
      be.sampleWithAssistant(params, environment),
    // calls, failures and times per tool of a server, from the history
    'mcp.toolUsage': ({ serverId }: { serverId?: string }) => mcpToolUsage(be.ws, { serverId }),
    'mcp.servers': () => {
      placeServers(be);
      return be.ws.getMcpServers().map((s) => ({ ...s, connected: !!be.mcpSessions.get(s.id)?.connected }));
    },
    'mcp.saveServers': async ({ servers }: { servers: McpServerConfig[] }) => {
      await be.ws.saveMcpServersAsync(servers);
      placeServers(be);
      return be.ws.getMcpServers();
    },
    /** Sign in to a remote server in the browser; what it gives is kept in the secret store for every later connection. */
    'mcp.signIn': async ({ serverId, environment }: { serverId: string; environment?: string }) => {
      const { ctx, resolved } = resolvedServer(serverId, environment);
      if (!be.host.openExternal) throw new ApsError('ConfigurationError', 'This window cannot open a browser to sign in');
      signingIn.get(serverId)?.abort();
      const ctrl = new AbortController();
      signingIn.set(serverId, ctrl);
      try {
        return await mcpSignIn(resolved, { store: tokens(), open: (url) => be.host.openExternal!(url), redactor: ctx.redactor, cookieJar: ctx.services.cookieJar, signal: ctrl.signal });
      } finally {
        if (signingIn.get(serverId) === ctrl) signingIn.delete(serverId);
      }
    },
    'mcp.signInCancel': ({ serverId }: { serverId: string }) => signingIn.get(serverId)?.abort(),
    'mcp.signInState': ({ serverId, environment }: { serverId: string; environment?: string }) => mcpSignInState(resolvedServer(serverId, environment).resolved, tokens()),
    'mcp.signOut': async ({ serverId, environment }: { serverId: string; environment?: string }) => {
      const { resolved } = resolvedServer(serverId, environment);
      await be.handlers['mcp.disconnect']!({ serverId });
      return { signedOut: await mcpSignOut(resolved, tokens()) };
    },
    /** Programs this workspace may start on this computer (stdio MCP servers the user allowed). */
    'mcp.trusted': () => trustedCommands(be.ws),
    'mcp.connect': async ({ serverId, environment, trust }: { serverId: string; environment?: string; trust?: 'once' | 'always' }) => {
      await be.mcpSessions.get(serverId)?.close();
      const { cfg, ctx, resolved } = resolvedServer(serverId, environment);
      // a stdio server is a program this workspace asks the computer to run: the user sees the command line first
      // (a workspace comes from git, an import or a teammate), and may allow it for good on this computer
      if (resolved.transport === 'stdio' && !isCommandTrusted(be.ws, resolved.command, resolved.args ?? [])) {
        if (!trust) {
          const line = commandLine(resolved.command, resolved.args ?? []);
          throw new ApsError('ConfigurationError', `"${cfg.name}" starts a program on this computer: ${line}`, {
            why: 'Programs a workspace starts run with your permissions. Check the command before you allow it.',
            suggestions: ['Allow it once, or always for this workspace on this computer.'],
            details: { needsTrust: true, command: resolved.command, args: resolved.args ?? [], line },
          });
        }
        if (trust === 'always') trustCommand(be.ws, resolved.command, resolved.args ?? []);
      }
      // the inspector offers roots (the workspace folder) and lets the user answer elicitation and sampling
      const session = new McpSession(resolved, ctx.redactor, {
        cookieJar: ctx.services.cookieJar,
        tokens: tokens(),
        features: ['roots', 'elicitation', 'sampling', 'apps'],
        handlers: {
          roots: () => [{ uri: pathToFileURL(be.ws.root).href, name: be.ws.workspace.name }],
          elicitation: (params) => askUser(serverId, cfg.name, 'elicitation', params, { action: 'cancel' as const }),
          sampling: async (params) => {
            const r = await askUser<{ text?: string; model?: string; action?: string }>(serverId, cfg.name, 'sampling', params, { action: 'cancel' });
            if (!r.text) throw new ApsError('ValidationError', 'The user declined the sampling request');
            return { role: 'assistant' as const, content: { type: 'text' as const, text: r.text }, model: r.model ?? 'user', stopReason: 'endTurn' };
          },
        },
      });
      const b = be.batched<unknown>('mcp.events');
      session.onEvent((e) => b.push({ serverId, event: e }));
      session.onResourceUpdated((uri) => be.host.emit('mcp.resourceUpdated', { serverId, uri }));
      be.mcpSessions.set(serverId, session);
      be.mcpRedactors.set(serverId, ctx.redactor);
      const started = Date.now();
      const target = `${cfg.name} › ${be.mcpTarget(resolved, ctx.redactor)}`;
      try {
        await session.connect();
        be.consoleProtocol('mcp', ctx.redactor, { name: cfg.name, method: 'CONNECT', url: target, status: 'ok', durationMs: Date.now() - started, logs: [`transport: ${cfg.transport}`] });
      } catch (e) {
        const err = normalizeError(e);
        be.consoleProtocol('mcp', ctx.redactor, { name: cfg.name, method: 'CONNECT', url: target, status: err.kind, durationMs: Date.now() - started, error: err.message });
        throw e;
      } finally {
        b.flush();
      }
      return { discovery: await session.discover(), events: session.events };
    },
    /**
     * Record the connected server as a mock: its tools, resources and prompts, plus the tool calls made
     * in this session (as seen in the protocol trace, already redacted), saved as mocks/<name>.mcp-mock.yaml.
     * With `addServer`, a server entry that runs the mock in-process is added too.
     */
    'mcp.mock.save': async ({ serverId, addServer }: { serverId: string; addServer?: boolean }) => {
      const s = be.session(serverId);
      const discovery = await s.discover();
      const requests = new Map<unknown, { tool: string; args: Record<string, unknown> }>();
      const calls: Array<{ tool: string; args: Record<string, unknown>; result: { content?: unknown[]; isError?: boolean } }> = [];
      for (const e of s.events) {
        const msg = (e.request ?? {}) as { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
        if (e.kind === 'request' && e.method === 'tools/call') {
          const params = msg.params ?? (e.request as { name?: string; arguments?: Record<string, unknown> });
          if (params?.name) requests.set(e.rpcId, { tool: params.name, args: params.arguments ?? {} });
        } else if (e.kind === 'response' && requests.has(e.rpcId)) {
          const res = (e.response ?? {}) as { result?: { content?: unknown[]; isError?: boolean }; content?: unknown[]; isError?: boolean };
          calls.push({ ...requests.get(e.rpcId)!, result: res.result ?? res });
          requests.delete(e.rpcId);
        }
      }
      const texts: Record<string, string> = {};
      for (const r of discovery.resources.slice(0, 20)) {
        try {
          const c = (await s.readResource(r.uri)).contents as Array<{ text?: string }>;
          if (typeof c[0]?.text === 'string') texts[r.uri] = be.logger.redactor.redactString(c[0].text.slice(0, 100_000));
        } catch {
          /* unreadable resource: listed without text */
        }
      }
      const name = `${s.config.name}-mock`;
      const def = mockFromDiscovery(name, discovery, calls, texts);
      const rel = `mocks/${s.config.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.mcp-mock.yaml`;
      mkdirSync(be.ws.path('mocks'), { recursive: true });
      await atomicWriteAsync(be.ws.path(rel), dumpMcpMock(def));
      if (addServer) {
        const all = be.ws.getMcpServers();
        const servers = all.filter((x) => !(x.transport === 'mock' && x.mockFile === rel));
        // beside the server it was recorded from
        const from = all.find((x) => x.id === serverId);
        const place = from?.collectionId ? { collectionId: from.collectionId, ...(from.folderId ? { folderId: from.folderId } : {}), after: from.id } : {};
        await be.ws.saveMcpServersAsync([...servers, { id: shortId('mcp-'), name: `${s.config.name} (mock)`, transport: 'mock', mockFile: rel, ...place }]);
      }
      return { path: rel, tools: def.tools?.length ?? 0, calls: calls.length, resources: Object.keys(texts).length };
    },
    /**
     * A mock definition file as the Tools tab edits it (a toolset): the parsed definition and the raw text. A file that
     * does not exist yet answers `exists: false` with a starter definition, so the tab can create it on Save.
     */
    'mcp.mock.read': ({ file, name }: { file: string; name?: string }) => {
      const abs = be.ws.safePath(file);
      if (!existsSync(abs)) {
        const def: McpMockDefinition = { name: name ?? file.replace(/^.*[\\/]/, '').replace(/\.mcp-mock\.(ya?ml|json)$/, ''), tools: [] };
        return { exists: false, definition: def, text: dumpMcpMock(def), serve: mockServeCommands(file) };
      }
      const text = readFileSync(abs, 'utf8');
      return { exists: true, definition: loadMcpMock(text), text, serve: mockServeCommands(file) };
    },
    /** Parse a definition typed or generated as YAML (the YAML editor, Generate with AI) without saving it. */
    'mcp.mock.parse': ({ text }: { text: string }) => loadMcpMock(text),
    /** Save a toolset: the definition (from the form) or the raw text (from the YAML editor, checked first). */
    'mcp.mock.write': async ({ file, definition, text }: { file: string; definition?: McpMockDefinition; text?: string }) => {
      const abs = be.ws.safePath(file);
      const out = text !== undefined ? (loadMcpMock(text), text) : dumpMcpMock(loadMcpMock(dumpMcpMock(definition!)));
      await atomicWriteAsync(abs, out);
      return { text: out, definition: loadMcpMock(out) };
    },
    /** Try a tool of a toolset as edited (unsaved): the mock's answer in-process, shaped like mcp.call's result. */
    'mcp.mock.call': async ({ definition, tool, args }: { definition: McpMockDefinition; tool: string; args: Record<string, unknown> }) => {
      const started = performance.now();
      const r = await mockToolResult(definition, tool, args ?? {});
      const { body } = mcpResultBody(r);
      return { ...r, isError: !!r.isError, durationMs: Math.round(performance.now() - started), body, checks: [] };
    },
    'mcp.disconnect': async ({ serverId }: { serverId: string }) => {
      cancelPending(serverId);
      signingIn.get(serverId)?.abort();
      await be.mcpSessions.get(serverId)?.close();
      be.mcpSessions.delete(serverId);
      be.mcpRedactors.delete(serverId);
    },
    /**
     * EX-G6: delete a server to Recently deleted (its config and place in the list), disconnecting it first. The answer
     * has the trash entry (`trash.restore` brings it back: the Undo) and whether it was connected (Undo reconnects it).
     */
    'mcp.deleteServer': async ({ serverId }: { serverId: string }) => {
      const connected = !!be.mcpSessions.get(serverId)?.connected;
      const { trashId, id, name } = removeItem(be.ws, { kind: 'mcp-server', serverId });
      await be.handlers['mcp.disconnect']!({ serverId });
      await tokens().delete(serverId);
      return { trashId, id, name, connected };
    },
    'mcp.events': ({ serverId }: { serverId: string }) => be.mcpSessions.get(serverId)?.events ?? [],
    /** Stops a tool call that is running (`id` as given to mcp.call): the server is told it was cancelled. */
    'mcp.cancel': ({ id }: { id?: string }) => (id ? be.controllers.get(id)?.abort() : undefined),
    'mcp.call': async ({ serverId, tool, args, assertions, id = shortId('mcp-') }: { serverId: string; tool: string; args: Record<string, unknown>; assertions?: CheckConfig[]; id?: string }) => {
      const s = be.session(serverId);
      const ctrl = new AbortController();
      be.controllers.set(id, ctrl);
      const tracer = new Tracer(`tools/call ${tool}`, be.logger.redactor);
      const span = tracer.start(`tools/call ${tool}`, 'mcp', { attributes: { server: s.config.name, tool }, input: args });
      try {
        const r = await s.callTool(tool, args, { signal: ctrl.signal });
        span.end({ status: r.isError ? 'error' : 'ok', output: r.raw });
        const { mcpResultBody } = await import('@testpion/core');
        const { body, text } = mcpResultBody(r);
        const checks = await runChecks(assertions, { testType: 'mcp', body, text, isError: r.isError, latencyMs: r.durationMs });
        const trace = tracer.finish();
        be.record('trace', () => be.ws.saveTrace(trace, 'mcp'));
        const historyId = shortId('h-');
        be.consoleProtocol('mcp', be.mcpRedactor(serverId), {
          name: `${s.config.name} · ${tool}`,
          method: 'CALL',
          url: `${s.config.name} › tools/call ${tool}`,
          status: r.isError ? 'error' : 'ok',
          durationMs: r.durationMs,
          request: args,
          response: r.raw,
          failedChecks: checks.filter((c) => !c.passed).length,
          refs: [
            { kind: 'history', historyId },
            { kind: 'trace', traceId: trace.traceId },
          ],
        });
        be.record('history entry', () => be.ws.meta.addHistory({ id: historyId, timestamp: new Date().toISOString(), kind: 'mcp', name: `${s.config.name} · ${tool}`, status: r.isError ? 'error' : 'ok', durationMs: r.durationMs, request: { serverId, tool, args }, traceId: trace.traceId }));
        return { ...r, body, checks, traceId: trace.traceId };
      } catch (err0) {
        const e = ctrl.signal.aborted ? new ApsError('CancelledError', `The call of ${tool} was stopped`) : err0;
        span.fail(e);
        be.record('trace', () => be.ws.saveTrace(tracer.finish('error'), 'mcp'));
        const err = normalizeError(e);
        be.consoleProtocol('mcp', be.mcpRedactor(serverId), { name: `${s.config.name} · ${tool}`, method: 'CALL', url: `${s.config.name} › tools/call ${tool}`, status: err.kind, request: args, error: err.message });
        throw e;
      } finally {
        be.controllers.delete(id);
      }
    },
    /** Servers of the public MCP Registry whose name holds the text; what is sent is the text. */
    'mcp.registry': ({ search, cursor }: { search: string; cursor?: string }) => searchMcpRegistry({ search, cursor }),
    /** The page of a tool (an MCP App), kept on the isolated origin under the policy its server declared. `tools`: the ones the page may call. */
    'mcp.app': async ({ serverId, tool }: { serverId: string; tool: string }) => {
      const s = be.session(serverId);
      const tools = await s.listTools();
      const t = tools.find((x) => x.name === tool);
      const uri = t && appOfTool(t);
      if (!t || !uri) throw new ApsError('ValidationError', `The tool "${tool}" has no page`);
      const { html, csp, ...page } = await be.mcpLogged(serverId, 'READ', `resources/read ${uri}`, undefined, () => readMcpApp(s, uri));
      return { ...page, id: be.vizPages.publishApp(html, csp), tool: t, tools: tools.filter((x) => toolVisibility(x).app).map((x) => ({ name: x.name, destructive: x.annotations?.destructiveHint === true })) };
    },
    'mcp.read': ({ serverId, uri }: { serverId: string; uri: string }) =>
      be.mcpLogged(serverId, 'READ', `resources/read ${uri}`, undefined, () => be.session(serverId).readResource(uri)),
    'mcp.prompt': ({ serverId, name, args }: { serverId: string; name: string; args: Record<string, string> }) =>
      be.mcpLogged(serverId, 'PROMPT', `prompts/get ${name}`, args, () => be.session(serverId).getPrompt(name, args)),
    'mcp.ping': async ({ serverId }: { serverId: string }) => be.session(serverId).ping(),
    /** The check of a connected server: the protocol where a client can see it, and what changed since its snapshot (mcp-snapshots/) was approved. */
    'mcp.check': async ({ serverId }: { serverId: string }) => {
      const cfg = be.ws.getMcpServers().find((s) => s.id === serverId);
      if (!cfg) throw new ApsError('ConfigurationError', `Unknown MCP server ${serverId}`);
      const { snapshot, lint: _lint, ...c } = await checkMcpServer(be.session(serverId), { root: be.ws.root, server: { id: cfg.id, name: cfg.name } });
      return { ...c, tools: snapshot.tools.length };
    },
    /** Keeps what the server offers now as approved (a file of the workspace, so the approval travels with git). */
    'mcp.approve': async ({ serverId }: { serverId: string }) => {
      const cfg = be.ws.getMcpServers().find((s) => s.id === serverId);
      if (!cfg) throw new ApsError('ConfigurationError', `Unknown MCP server ${serverId}`);
      const c = await checkMcpServer(be.session(serverId), { root: be.ws.root, server: { id: cfg.id, name: cfg.name } });
      return { file: approveMcpSnapshot(be.ws.root, { id: cfg.id, name: cfg.name }, c.snapshot), tools: c.snapshot.tools.length };
    },
    /** Tool selection: where the cases of this server are and how many (datasets/mcp-selection-<server>.jsonl). */
    'mcp.selectionInfo': ({ serverId }: { serverId: string }) => selectionCasesInfo(be.ws.root, serverRef(serverId)),
    /** Has the AI assistant write the cases (a request a user would type and the tool it needs); a file that exists is kept unless force. */
    'mcp.selectionCases': async ({ serverId, perTool, force }: { serverId: string; perTool?: number; force?: boolean }) => {
      const offered = await be.session(serverId).discover();
      return be.withAiDeps({}, (deps) => writeSelectionCases(deps, { root: be.ws.root, server: serverRef(serverId), offered, perTool, force }));
    },
    /** Offers the server's tools to each model and asks every case; no tool is called. */
    'mcp.selection': async ({ serverId, models }: { serverId: string; models: string[] }) => {
      const offered = await be.session(serverId).discover();
      return selectServerTools({ root: be.ws.root, server: serverRef(serverId), offered, ctx: be.context({}), models, store: be.ws, surface: 'app' });
    },
    /** Suggestions for a prompt argument or resource-template parameter (completion/complete). */
    'mcp.complete': ({ serverId, ref, argument, context }: { serverId: string; ref: { type: 'ref/prompt'; name: string } | { type: 'ref/resource'; uri: string }; argument: { name: string; value: string }; context?: Record<string, string> }) =>
      be.session(serverId).complete(ref, argument, context),
    'mcp.subscribe': ({ serverId, uri }: { serverId: string; uri: string }) => be.session(serverId).subscribeResource(uri),
    'mcp.unsubscribe': ({ serverId, uri }: { serverId: string; uri: string }) => be.session(serverId).unsubscribeResource(uri),
    /** An MCP tool call as a test file: the one Save as test (core saveTest), kept under this name for older windows. */
    'mcp.saveTest': ({ serverId, tool, args, assertions, name }: { serverId: string; tool: string; args: Record<string, unknown>; assertions: CheckConfig[]; name: string }) => {
      const cfg = be.ws.getMcpServers().find((s) => s.id === serverId);
      return saveTest(be.ws, { name, source: { kind: 'mcp', server: cfg?.name ?? serverId, tool, arguments: args }, assertions }).path;
    },
  };
}
