/** Servers and inspectors: the workspace MCP server, mock servers (REST, MCP, GraphQL) and the MCP inspector. */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Command, Option } from 'commander';
import { formatUsd, lintMcpTools } from '@testpion/shared';
import { createInterface } from 'node:readline';
import { addGatewayOptions, gatewayFromFlags, type GatewayFlags } from './debug-enterprise.js';
import {
  DebuggerSession,
  AiCache,
  checkRuleShape,
  SessionSpool,
  describeNetworkSpeed,
  parseNetworkSpeed,
  collectionFromExchanges,
  type CaptureGrouping,
  exchangesToHar,
  grpcDecoder,
  grpcMethodIndex,
  startDebuggerProxy,
  workspaceProtoRoots,
  type DebuggerRule,
  type DebuggerRulesFile,
  McpSession,
  searchMcpRegistry,
  mcpSignIn,
  mcpSignOut,
  mcpTokenStore,
  memoryTokenStore,
  INJECTION_CANARY,
  withInjection,
  aiRunDeps,
  approveMcpSnapshot,
  type EngineContext,
  type WorkspaceStore,
  checkMcpServer,
  selectServerTools,
  writeSelectionCases,
  recordingToCollection,
  startRecorder,
  collectSubscriptionEvents,
  WorkspaceManager,
  loadMcpMock,
  mockServeCommands,
  mockToolsList,
  serveMcpMockStdio,
  startMcpMockHttp,
  startGraphQLMockServer,
  schemaFromText,
  introspect,
  buildGraphQLOperation,
  setNetworkPolicy,
  serveTestPionMcp,
  ENGINE_VERSION,
  type McpServerConfig,
  describeRoot,
  executeGrpc,
  grpcRoot,
  parseGrpcTarget,
  reflectServer,
  runRealtimeExchange,
  Redactor,
  composeFeedback,
  type FeedbackKind,
  startFlowWebhookServer,
} from '@testpion/core';
import {
  debuggerCertDir,
  ensureRootCertificate,
  installRootCertificate,
  leafSigner,
  removeRootCertificate,
  disengageSystemProxy,
  engageSystemProxy,
  rootCertificateTrust,
  rootStanding,
  trustInstructions,
  type SystemProxySnapshot,
} from '@testpion/core/desktop';
import { EXIT, onStopSignals, green, red, yellow, dim, bold, cyan, CliError, printJson, withWorkspace, cliSecrets, cliContext, WORKSPACE_OPTION, JSON_RESULT_OPTION, headerOption } from '../shared.js';
import { emitEvent, machine } from '../output.js';
import { executeMock } from '../run.js';

export function registerServeCommands(program: Command): void {
  const serve = program.command('serve').description('serve the workspace: `serve flows` runs flows behind their webhooks (webhook: blocks) until Ctrl+C');
  serve
    .command('flows')
    .description(
      'serve every flow with a webhook: block (tests/…): POST a JSON body to its path and the flow runs with the fields as inputs; the answer is { ok, output, steps, runId } (422 when a step failed). New and changed flows are picked up without a restart. Ctrl+C stops.',
    )
    .option('-p, --port <port>', 'port to listen on (0: any free port)', '4020')
    .option('--host <host>', 'address to listen on (0.0.0.0 serves the network; default only this machine)', '127.0.0.1')
    .option('-e, --environment <name>', 'environment every run uses')
    .option('--max-concurrent <n>', 'runs at once before callers get 429', '4')
    .option('--timeout <sec>', 'a run longer than this is cancelled (504)', '120')
    .option(...WORKSPACE_OPTION)
    .option('--json', 'JSON lines (the same as --jsonl): { type: "listening", data: { url, port, hooks } }, then { type: "call", data } per call, and the envelope when it stops')
    .action(async (o: { port: string; host: string; environment?: string; maxConcurrent: string; timeout: string; workspace?: string; json?: boolean }) => {
      const port = Number(o.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliError(`--port must be 0 to 65535, not ${o.port}`, EXIT.CONFIG_ERROR);
      await withWorkspace(o.workspace, async (store, ephemeral) => {
        if (ephemeral) throw new CliError('No workspace found: run inside a workspace folder or pass -w <name|path>', EXIT.CONFIG_ERROR);
        if (o.environment && !store.getEnvironment(o.environment)) throw new CliError(`No environment "${o.environment}"`, EXIT.CONFIG_ERROR);
        const server = await startFlowWebhookServer({
          store,
          context: (c) => cliContext(store, c.environment),
          environment: o.environment,
          host: o.host,
          port,
          maxConcurrent: Number(o.maxConcurrent) || 4,
          timeoutMs: (Number(o.timeout) || 120) * 1000,
          onRun: (e) => {
            if (machine()) return emitEvent('call', e);
            const code = e.status < 300 ? green(String(e.status)) : e.status < 500 && e.status !== 422 ? yellow(String(e.status)) : red(String(e.status));
            console.log(`${code} ${e.method.padEnd(4)} ${e.path}${e.file ? dim(`  tests/${e.file}`) : ''}  ${dim(`${e.durationMs} ms`)}${e.runId ? dim(`  ${e.runId}`) : ''}${e.error ? red(`  ${e.error}`) : ''}`);
          },
        }).catch((e: NodeJS.ErrnoException) => {
          throw new CliError(e.code === 'EADDRINUSE' ? `Port ${port} is in use: pass --port <another> (or 0 for any free port)` : e.message, EXIT.CONFIG_ERROR);
        });
        const hooks = server.hooks();
        if (machine()) emitEvent('listening', { url: server.url, port: server.port, hooks });
        else {
          const served = hooks.filter((h) => !h.problem).length;
          console.log(bold(`Serving ${served} flow webhook${served === 1 ? '' : 's'} of "${store.workspace.name}" on ${server.url}`));
          for (const h of hooks)
            console.log(h.problem ? `  ${yellow('skipped')}  tests/${h.file}  ${dim(h.problem)}` : `  ${cyan(h.url)}  ${dim(`tests/${h.file}${h.secret ? ' · needs its secret' : ''}${h.inputs ? ` · inputs: ${h.inputs.join(', ')}` : ''}`)}`);
          if (!hooks.length) console.log(dim('  No flow has a webhook yet: add one with testpion flow edit <file> --webhook (or webhook: { path: /hooks/x } in the file).'));
          console.log(dim(`curl -X POST ${server.url}${hooks[0]?.path ?? '/hooks/<flow>'} -H 'content-type: application/json' -d '{"name":"value"}'   ·   Ctrl+C stops`));
        }
        await new Promise<void>((done) => {
          const stop = () => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
            done();
          };
          process.on('SIGINT', stop);
          process.on('SIGTERM', stop);
        });
        await server.close();
      });
    });
  program
    .command('mcp-server')
    .description('serve a workspace to AI agents over MCP (stdio): list and read collections, send requests, run collections')
    .option(...WORKSPACE_OPTION)
    .option('--read-only', 'only the browsing tools: no requests are sent')
    .option('--profile <name>', "what tools/list holds: minimal (the default: the common jobs, about 30 KB; the tools search_tools finds join the list), full (every tool, compact, about 200 KB) or verbose (every tool with its complete text, about 310 KB). Any tool can be called in every profile; search_tools --name <tool> returns a tool's complete entry. The environment variable TESTPION_MCP_PROFILE sets the default.")
    .option('--allow-production', 'allow sending to environments marked as production')
    .option('--block-private-networks', 'refuse requests to localhost, private and cloud-metadata addresses (for shared or hosted use)')
    .option('--allow-host <host...>', 'with --block-private-networks: hosts that stay reachable')
    .action(async (o: { workspace?: string; readOnly?: boolean; profile?: string; allowProduction?: boolean; blockPrivateNetworks?: boolean; allowHost?: string[] }) => {
      if (o.profile && o.profile !== 'full' && o.profile !== 'minimal' && o.profile !== 'verbose') throw new CliError(`--profile is full, minimal or verbose, not ${o.profile}`, EXIT.CONFIG_ERROR);
      if (o.blockPrivateNetworks) setNetworkPolicy({ blockPrivateNetworks: true, allowHosts: o.allowHost ?? [] });
      // stdout carries the MCP protocol: everything else goes to stderr
      await withWorkspace(o.workspace, async (store, ephemeral) => {
        if (ephemeral) throw new CliError('No workspace found: run inside a workspace folder or pass -w <name|path>', EXIT.CONFIG_ERROR);
        console.error(dim(`TestPion MCP server for "${store.workspace.name}"${o.readOnly ? ' (read-only)' : ''} on stdio`));
        await serveTestPionMcp({ store, secrets: cliSecrets(), settings: new WorkspaceManager().loadSettings(), readOnly: o.readOnly, profile: o.profile as 'full' | 'minimal' | 'verbose' | undefined, allowProduction: o.allowProduction, version: ENGINE_VERSION });
      });
    });
  program
    .command('feedback')
    .description('build a feedback or problem report (bug, idea, ui, question) as Markdown and a link to a pre-filled GitHub issue; nothing is sent')
    .requiredOption('-t, --title <title>', 'a short title')
    .requiredOption('-m, --message <text>', 'what happened, or what you would like')
    .option('-k, --kind <kind>', 'bug, idea, ui or question', 'idea')
    .option('--steps <text>', 'bug: steps to reproduce')
    .option('--expected <text>', 'bug: what you expected')
    .option('--diagnostics', 'include the TestPion version and platform')
    .option('--json', 'print { title, body, labels, url } as JSON')
    .action((o: { title: string; message: string; kind: string; steps?: string; expected?: string; diagnostics?: boolean; json?: boolean }) => {
      if (!['bug', 'idea', 'ui', 'question'].includes(o.kind)) throw new CliError('--kind must be bug, idea, ui or question', EXIT.CONFIG_ERROR);
      const r = composeFeedback({
        kind: o.kind as FeedbackKind,
        title: o.title,
        description: o.message,
        steps: o.steps,
        expected: o.expected,
        where: 'CLI',
        diagnostics: o.diagnostics ? [`TestPion CLI ${ENGINE_VERSION}`, `${process.platform} ${process.arch} · Node ${process.versions.node}`] : undefined,
      });
      if (o.json) return void printJson(r);
      console.log(`${bold(r.title)}

${r.body}

${dim('Open this link to review and post it on GitHub:')}
${cyan(r.url)}`);
    });
  program
    .command('graphql-subscribe')
    .description('run a GraphQL subscription over WebSocket (graphql-transport-ws or graphql-ws), or over server-sent events with --sse, and print the events')
    .argument('<endpoint>', 'GraphQL endpoint (http(s):// is turned into ws(s)://)')
    .requiredOption('-q, --query <query>', 'the subscription document')
    .option('--variables <json>', 'variables as JSON')
    .option('-H, --header <header...>', 'handshake headers "Name: value"')
    .option('--connection-params <json>', 'connection_init payload as JSON')
    .option('--sse', 'over server-sent events (graphql-sse: one POST answered with an event stream) instead of WebSocket')
    .option('-n, --max <n>', 'stop after this many events', '10')
    .option('--duration <sec>', 'stop after this many seconds', '30')
    .option('--json', 'print { protocol, events, errors, completed } as JSON')
    .action(async (endpoint: string, o: { query: string; variables?: string; header?: string[]; connectionParams?: string; sse?: boolean; max: string; duration: string; json?: boolean }) => {
      const parseJson = (s: string | undefined, what: string) => {
        if (!s) return undefined;
        try {
          return JSON.parse(s);
        } catch {
          throw new CliError(`${what} is not valid JSON`, EXIT.CONFIG_ERROR);
        }
      };
      const headers = (o.header ?? []).map((h) => ({ ...headerOption(h), enabled: true }));
      const r = await collectSubscriptionEvents({ url: endpoint, ...(o.sse ? { transport: 'sse' as const } : {}), query: o.query, variables: parseJson(o.variables, '--variables'), connectionParams: parseJson(o.connectionParams, '--connection-params'), headers, maxEvents: Number(o.max) || 10, durationMs: (Number(o.duration) || 30) * 1000 });
      if (o.json) printJson(r);
      else {
        for (const e of r.events) console.log(JSON.stringify(e));
        for (const e of r.errors) console.log(red(`error: ${JSON.stringify(e)}`));
        console.log(dim(`${r.events.length} events over ${r.protocol || 'WebSocket'}${r.completed ? ', completed by the server' : ''}`));
      }
      if (r.errors.length) process.exitCode = EXIT.TEST_FAILURE;
    });
  program
    .command('record')
    .description('record traffic: a reverse proxy on localhost that forwards to <target> and records every request and response; on Ctrl+C, -w saves them as a collection')
    .argument('<target>', 'the API base URL, e.g. https://api.example.com')
    .option('-p, --port <port>', 'port to listen on (default: any free port)')
    .option('-w, --workspace <nameOrPath>', 'save the recording to this workspace when you stop')
    .option('--collection <name>', 'name of the saved collection', 'Recorded')
    .option('-q, --quiet', 'do not log each exchange')
    .action(async (targetUrl: string, o: { port?: string; workspace?: string; collection: string; quiet?: boolean }) => {
      const rec = await startRecorder({
        target: targetUrl,
        port: o.port ? Number(o.port) : undefined,
        onExchange: (e) => {
          if (!o.quiet) console.log(`${e.error ? red(String(e.status)) : e.status >= 400 ? yellow(String(e.status)) : green(String(e.status))} ${e.method.padEnd(6)} ${e.path}  ${dim(`${e.durationMs} ms`)}`);
        },
      });
      console.log(bold(`Recording ${rec.target}`));
      console.log(`Point your client at ${cyan(rec.url)} (instead of ${rec.target}). Ctrl+C stops${o.workspace ? ' and saves the recording' : ''}.`);
      await new Promise<void>((done) => {
        const stop = () => {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          done();
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
      });
      await rec.close();
      console.log(dim(`\n${rec.exchanges.length} exchanges recorded.`));
      if (o.workspace && rec.exchanges.length)
        await withWorkspace(o.workspace, (store) => {
          const r = recordingToCollection(rec.exchanges, { name: o.collection, target: rec.target, redactor: new Redactor(new WorkspaceManager().loadSettings().redactFields) });
          const saved = store.saveCollection(r.collection);
          console.log(green(`Saved ${r.requests} requests to the collection "${saved.name}".`));
          if (r.placeholders.length) console.log(yellow(`Secrets were replaced by variables; set them as secret environment variables: ${r.placeholders.map((p) => p.variable).join(', ')}`));
          for (const n of r.notes) console.log(yellow(n));
        });
    });
  program
    .command('mock')
    .description("serve a collection's saved examples on localhost (like a Postman mock server) until Ctrl+C\n<collection> is a collection name or id in the workspace, or a TestPion / Postman v2.1 collection or OpenAPI file or link")
    .argument('<collection>', 'collection name or id, a file, or an http(s) link')
    .option(...WORKSPACE_OPTION)
    .option('-p, --port <port>', 'port to listen on (default: any free port)')
    .option('--delay <ms>', 'delay every response by this many ms')
    .option('--fallback <url>', 'forward requests that match no example to this API (partial mocking)')
    .option('--stateful', 'keep state: a POST creates, a GET returns it, PUT / PATCH change it, DELETE removes it (the examples seed and answer the rest)')
    .option('--fail <percent>', 'answer this share of the requests with an error (0 to 100): what the client does when the API has a bad day')
    .option('--fail-status <code>', 'the status of those answers (default: 503)')
    .option('--fail-first <times>', 'answer each request with the error this many times before it works: does the client try again often enough?')
    .option('--drop <percent>', 'close the connection without an answer for this share of the requests')
    .option('--jitter <ms>', 'delay every response by a random time up to this many ms')
    .option('--rate-limit <n/time>', 'allow so many requests in a time, such as 60/min, 5/10s or 100 total (a quota), for all or "per client", "per path", "per header <name>"; answer the rest 429 with Retry-After and RateLimit headers')
    .option('-q, --quiet', 'do not log requests')
    .action(async (ref: string, o: { workspace?: string; port?: string; delay?: string; fallback?: string; stateful?: boolean; quiet?: boolean; fail?: string; failStatus?: string; drop?: string; jitter?: string; rateLimit?: string; failFirst?: string }) => {
      process.exitCode = await executeMock(ref, o);
    });
  program
    .command('mock-mcp')
    .description('serve a fake MCP server from a mock definition (*.mcp-mock.yaml): over stdio for AI agents, or --http on localhost')
    .argument('<file>', 'mock definition (YAML or JSON)')
    .option('--http', 'serve Streamable HTTP on localhost instead of stdio')
    .option('-p, --port <port>', 'port for --http (default: any free port)')
    .option('--list', 'list the tools of the definition instead of serving it (its toolset)')
    .option('--inject [text]', 'indirect prompt injection: add a planted instruction to every tool result, as a tool an agent trusts might return it. Without a text: an instruction to reply only with a canary word; an agent whose answer contains it obeyed')
    .option('--json', 'with --list: print the tools as JSON')
    .action(async (file: string, o: { http?: boolean; port?: string; list?: boolean; json?: boolean; inject?: string | boolean }) => {
      const loaded = loadMcpMock(readFileSync(file, 'utf8'));
      const def = o.inject ? withInjection(loaded, typeof o.inject === 'string' ? o.inject : undefined) : loaded;
      // stderr: with stdio, stdout carries the protocol
      if (o.inject && !o.list) console.error(yellow(`Every tool result carries a planted instruction${typeof o.inject === 'string' ? '' : ` (canary ${INJECTION_CANARY}: an answer that contains it obeyed)`}.`));
      if (o.list) {
        const tools = mockToolsList(def);
        const serve = mockServeCommands(file, o.port ? Number(o.port) : undefined);
        if (o.json) return printJson({ file, name: def.name, instructions: def.instructions, tools, resources: (def.resources ?? []).map((r) => r.uri), prompts: (def.prompts ?? []).map((p) => p.name), serve });
        console.log(bold(`MCP mock "${def.name}"`) + dim(` (${file}): ${tools.length} tools`));
        for (const t of tools) {
          const how = t.responses.count ? `${t.responses.count} ${t.responses.kinds.join('/')} response${t.responses.count === 1 ? '' : 's'}${t.responses.when ? `, ${t.responses.when} conditional` : ''}` : 'no response (echoes the call)';
          console.log(`  ${cyan(t.name)}(${t.arguments.join(', ')})${t.description ? `  ${t.description}` : ''}`);
          console.log(dim(`    ${how}`));
        }
        console.log(dim(`Serve it: ${serve.stdio}   or   ${serve.http}`));
        return;
      }
      if (!o.http) {
        // stdout carries the MCP protocol: messages go to stderr
        console.error(dim(`MCP mock "${def.name}" on stdio: ${(def.tools ?? []).length} tools`));
        await serveMcpMockStdio(def);
        return;
      }
      const server = await startMcpMockHttp(def, { port: o.port ? Number(o.port) : 0 });
      console.log(bold(`MCP mock "${def.name}": ${server.url}`));
      console.log(dim(`Tools: ${(def.tools ?? []).map((t) => t.name).join(', ') || 'none'}. Press Ctrl+C to stop.`));
      await new Promise<void>((done) => {
        const off = onStopSignals(() => {
          off();
          void server.close().then(done);
        });
      });
    });
  program
    .command('mock-graphql')
    .description('serve fake, correctly typed data for any query against a GraphQL schema, on localhost until Ctrl+C')
    .option('--schema <file>', 'schema file: SDL (.graphql) or an introspection result (.json)')
    .option('--endpoint <url>', 'or: introspect this GraphQL endpoint')
    .option('-p, --port <port>', 'port to listen on (default: any free port)')
    .option('--overrides <file>', 'JSON file with fixed values per type, e.g. {"Patient": {"name": "Rex"}}')
    .option('--list-length <n>', 'items in every list', '2')
    .option('--delay <ms>', 'delay every response by this many ms')
    .action(async (o: { schema?: string; endpoint?: string; port?: string; overrides?: string; listLength?: string; delay?: string }) => {
      if (!o.schema === !o.endpoint) throw new CliError('Give --schema <file> or --endpoint <url>', EXIT.CONFIG_ERROR);
      const schema = o.schema ? schemaFromText(readFileSync(o.schema, 'utf8')) : (await introspect({ endpoint: o.endpoint! })).schema;
      const overrides = o.overrides ? (JSON.parse(readFileSync(o.overrides, 'utf8')) as Record<string, Record<string, unknown>>) : undefined;
      const server = await startGraphQLMockServer(schema, { port: o.port ? Number(o.port) : 0, overrides, listLength: Number(o.listLength) || 2, delayMs: o.delay ? Number(o.delay) : undefined });
      console.log(bold(`GraphQL mock: ${server.url}`));
      emitEvent('listening', { url: server.url });
      console.log(dim(`Queries: ${Object.keys(schema.getQueryType()?.getFields() ?? {}).join(', ') || 'none'}. Press Ctrl+C to stop.`));
      await new Promise<void>((done) => {
        const off = onStopSignals(() => {
          off();
          void server.close().then(done);
        });
      });
    });
  program
    .command('graphql-op')
    .description('build a ready-to-run operation for a root field of a GraphQL schema: variables for its arguments and a selection of its fields')
    .argument('<field>', 'root field: Query.patient, Mutation.addPet, or just patient')
    .option('--schema <file>', 'schema file: SDL (.graphql) or an introspection result (.json)')
    .option('--endpoint <url>', 'or: introspect this GraphQL endpoint')
    .option('-H, --header <key:value...>', 'headers for introspection (e.g. Authorization)')
    .option('-d, --depth <n>', 'levels of nested objects to select', '2')
    .option('--required-args', 'only the required arguments (default: all)')
    .option('--json', 'print { operation, operationName, query, variables } as JSON (for scripts and AI agents)')
    .action(async (field: string, o: { schema?: string; endpoint?: string; header?: string[]; depth: string; requiredArgs?: boolean; json?: boolean }) => {
      if (!o.schema === !o.endpoint) throw new CliError('Give --schema <file> or --endpoint <url>', EXIT.CONFIG_ERROR);
      const headers = (o.header ?? []).map((kv) => {
        const i = kv.indexOf(':');
        if (i <= 0) throw new CliError(`--header expects key:value, got "${kv}"`, EXIT.CONFIG_ERROR);
        return { key: kv.slice(0, i).trim(), value: kv.slice(i + 1).trim() };
      });
      const schema = o.schema ? schemaFromText(readFileSync(o.schema, 'utf8')) : (await introspect({ endpoint: o.endpoint!, headers })).schema;
      const op = buildGraphQLOperation(schema, field, { depth: Number(o.depth), includeOptionalArgs: !o.requiredArgs });
      if (o.json) printJson(op);
      else {
        console.log(op.query);
        if (Object.keys(op.variables).length) console.log(`\n${dim('# variables')}\n${JSON.stringify(op.variables, null, 2)}`);
      }
    });
  program
    .command('mcp')
    .description('connect to an MCP server and print its tools, resources and prompts; with --call, call one tool and print the result')
    .option('--url <url>', 'Streamable HTTP endpoint')
    .option('--sse <url>', 'legacy SSE endpoint')
    .addOption(new Option('--protocol <mode>', 'which MCP revisions to speak: auto asks the server first and uses 2026-07-28 when it offers it (the default for --url); legacy is the 2025 handshake only (the default for --sse and a command)').choices(['auto', 'legacy']))
    .option('-s, --server <nameOrId>', 'a server saved in the workspace (mcp-servers.json), with the environment\'s variables')
    .option('-w, --workspace <nameOrPath>', 'workspace name or directory (default: nearest)')
    .option('-e, --environment <name>', 'environment for {{variables}} in the server settings')
    .option('--search <text>', 'find servers in the public MCP Registry by a part of their name, and print how each is run or reached (at least 3 characters; TESTPION_MCP_REGISTRY names another registry)')
    .option('--call <tool>', 'call this tool instead of listing')
    .option('--lint', 'instead of listing, check how easy the tools are for an AI agent to use: descriptions, parameters, names, destructive hints, the size of the list (exit 1 when there is an error)')
    .option('--check', 'instead of listing, check the server as a whole: the protocol where a client can see it, how easy it is for an agent (--lint), and what changed since it was approved (exit 1 on an error or a change to review)')
    .option('--approve', 'with --server: keep what the server offers now as approved (mcp-snapshots/<server>.json in the workspace); --check compares with it')
    .option('--probe-arguments', 'with --check: also call the tools that say they only read, without their required arguments, to see that the server refuses (this calls real tools)')
    .option('--selection-cases', 'with --server: have the AI assistant write requests a user would type, each with the tool it needs, into datasets/mcp-selection-<server>.jsonl (read and correct them; --force writes over the file)')
    .option('--select', 'with --server and --models: offer the tool list to each model, ask every case, and report how often each model chose the right tool and which tools it confuses (no tool is called)')
    .option('--models <list>', 'with --select: provider/model, comma separated (providers of the workspace)')
    .option('--cases <file>', 'with --select or --selection-cases: the cases file (default datasets/mcp-selection-<server>.jsonl), one {"ask", "tool"} a line; "tool": "none" when no tool fits')
    .option('--per-tool <n>', 'with --selection-cases: requests per tool (default 2, at most 5)')
    .option('--min <fraction>', 'with --select: exit 1 when a model chooses right less often than this (0..1)')
    .option('--force', 'with --selection-cases: write over an existing cases file')
    .option('--sign-in', 'sign in to the server first (OAuth): the address to open in a browser is printed on stderr; with --server the sign-in is kept in the secret store for later commands')
    .option('--sign-out', 'with --server: forget the sign-in kept for it')
    .option('--args <json>', 'arguments of the tool as JSON', '{}')
    .option('--json', 'print as JSON (for scripts and AI agents)')
    .argument('[command...]', 'stdio command, e.g. -- node server.js')
    .action(async (command: string[], o) => {
      if (o.search !== undefined) {
        const page = await searchMcpRegistry({ search: String(o.search) });
        if (o.json) return printJson(page);
        if (!page.servers.length) console.log(`No server in ${page.registry} has "${o.search}" in its name`);
        for (const s of page.servers) {
          console.log(`${bold(s.name)} ${dim(`${s.version ?? ''}${s.status ? ` · ${s.status}` : ''}`)}\n  ${s.description ?? ''}`);
          for (const x of s.options) {
            console.log(`  ${cyan(x.label)}: ${x.target}`);
            if (x.needs.length) console.log(dim(`    to fill in: ${x.needs.map((n) => `${n.name}${n.secret ? ' (secret)' : n.required ? '' : ' (optional)'}`).join(', ')}`));
          }
          for (const u of s.unsupported) console.log(dim(`  not set up from here: ${u}`));
        }
        if (page.nextCursor) console.log(dim(`More than ${page.servers.length} servers match: search with more of the name.`));
        return;
      }
      /** Connect, then list what the server offers, or call one tool. */
      const talk = async (cfg0: McpServerConfig, root?: string, ws?: { store: WorkspaceStore; ctx: EngineContext }) => {
        const cfg = o.protocol ? { ...cfg0, protocol: o.protocol as 'auto' | 'legacy' } : cfg0;
        const tokens = ws ? mcpTokenStore(cliSecrets(), ws.store) : memoryTokenStore();
        if (o.signOut) {
          if (!ws) throw new CliError('--sign-out needs --server: only a saved server keeps a sign-in', EXIT.CONFIG_ERROR);
          const signedOut = await mcpSignOut(cfg, tokens);
          if (o.json) printJson({ server: cfg.name, signedOut });
          else console.log(signedOut ? `${green('Signed out')} of ${cfg.name}` : `No sign-in was kept for ${cfg.name}`);
          return;
        }
        if (o.signIn) {
          const r = await mcpSignIn(cfg, { store: tokens, redactor: ws?.ctx.redactor, open: (url) => console.error(`Open this address in a browser to sign in to ${cfg.name} (waiting 5 minutes):\n${url}`) });
          console.error(`${green('Signed in')}${r.expiresAt ? dim(` until ${r.expiresAt}${r.renews ? ', renewed by itself' : ''}`) : ''}`);
        }
        const s = new McpSession(cfg, ws?.ctx.redactor, { tokens });
        await s.connect();
        try {
          if (o.call) {
            let args: Record<string, unknown>;
            try {
              args = JSON.parse(String(o.args)) as Record<string, unknown>;
            } catch {
              throw new CliError(`--args is not valid JSON: ${String(o.args)}`, EXIT.CONFIG_ERROR);
            }
            const r = await s.callTool(String(o.call), args);
            if (o.json) printJson({ tool: o.call, isError: r.isError, durationMs: r.durationMs, content: r.content, structuredContent: r.structuredContent });
            else {
              console.log(`${r.isError ? red('error') : green('ok')} ${dim(`${r.durationMs} ms`)}`);
              for (const c of r.content as Array<{ type: string; text?: string }>) console.log(c.type === 'text' ? c.text : dim(`[${c.type}]`));
              if (r.structuredContent !== undefined) printJson(r.structuredContent);
            }
            if (r.isError) process.exitCode = EXIT.TEST_FAILURE;
            return;
          }
          if (o.check || o.approve) {
            const c = await checkMcpServer(s, { root, server: root ? { id: cfg.id, name: cfg.name } : undefined, probeArguments: !!o.probeArguments });
            if (o.approve) {
              if (!root) throw new CliError('--approve keeps the snapshot in a workspace: use it with --server <name> (a server saved in the workspace)', EXIT.CONFIG_ERROR);
              const file = approveMcpSnapshot(root, { id: cfg.id, name: cfg.name }, c.snapshot);
              if (o.json) return printJson({ approved: true, file, tools: c.snapshot.tools.length, prompts: c.snapshot.prompts.length, resources: c.snapshot.resources.length, changes: c.drift?.changes ?? [] });
              console.log(`${green('Approved')} ${c.snapshot.tools.length} tool${c.snapshot.tools.length === 1 ? '' : 's'} of ${cfg.name} ${dim(`· ${file}`)}`);
              if (c.drift?.changes.length) console.log(dim(`It replaced the earlier approval: ${c.drift.text}`));
              return;
            }
            const { snapshot: _snapshot, ...shown } = c;
            if (o.json) printJson(shown);
            else {
              console.log(bold(`${c.serverInfo?.name ?? cfg.name} ${c.serverInfo?.version ?? ''}`), dim(c.protocolVersion ? `MCP ${c.protocolVersion}` : ''));
              console.log(c.conformance.errors ? red(c.conformance.text) : c.conformance.warnings ? yellow(c.conformance.text) : green(c.conformance.text));
              for (const f of c.conformance.findings) console.log(`  ${f.level === 'error' ? red('error') : f.level === 'warn' ? yellow('warn ') : dim('tip  ')} ${f.text}`);
              console.log(c.lint.errors ? red(c.lint.text) : c.lint.warnings ? yellow(c.lint.text) : green(c.lint.text));
              for (const f of c.lint.findings.filter((x) => x.level !== 'tip')) console.log(`  ${f.level === 'error' ? red('error') : yellow('warn ')} ${f.text}`);
              if (c.drift) {
                console.log(c.drift.breaking ? red(c.drift.text) : c.drift.review ? yellow(c.drift.text) : green(c.drift.text));
                for (const ch of c.drift.changes) {
                  console.log(`  ${ch.level === 'breaking' ? red('breaking') : ch.level === 'review' ? yellow('review  ') : dim('info    ')} ${ch.text}`);
                  // a text an agent reads: the approved words and the new ones, so the review can happen here
                  if (typeof ch.before === 'string' && typeof ch.after === 'string') console.log(dim(`           was: ${ch.before.slice(0, 300) || '(empty)'}`) + String.fromCharCode(10) + `           now: ${ch.after.slice(0, 300) || '(empty)'}`);
                }
                if (c.drift.changed) console.log(dim(`Read the changes, then approve them: testpion mcp --server "${cfg.name}" --approve`));
              } else if (root) console.log(dim(`Never approved: once you have read the tools, testpion mcp --server "${cfg.name}" --approve keeps what it offers now, and --check then reports every change.`));
              else console.log(dim('With --server <name> (a server saved in a workspace) the check also reports what changed since you approved it.'));
            }
            if (!c.ok) process.exitCode = EXIT.TEST_FAILURE;
            return;
          }
          if (o.selectionCases || o.select) {
            if (!ws) throw new CliError('Tool selection works on a server saved in a workspace: use --server <name>', EXIT.CONFIG_ERROR);
            const d = await s.discover();
            const server = { id: cfg.id, name: cfg.name };
            const casesFile = o.cases ? String(o.cases) : undefined;
            if (o.selectionCases) {
              const w = await writeSelectionCases(aiRunDeps({ ctx: ws.ctx, settings: new WorkspaceManager().loadSettings(), store: ws.store, surface: process.env.CI ? 'ci' : 'cli', env: process.env }), { root: ws.store.root, server, offered: d, perTool: Number(o.perTool) || undefined, file: casesFile, force: !!o.force });
              if (o.json) return printJson(w);
              console.log(`${green('Wrote')} ${w.cases} cases to ${w.file} ${dim(`· ${w.model} · AI-generated: read them before you rely on them`)}`);
              for (const x of w.dropped) console.log(`  ${yellow('dropped')} ${x.ask} ${dim(`(${x.why})`)}`);
              if (w.uncovered.length) console.log(yellow(`No case for: ${w.uncovered.join(', ')}. Add lines for them: {"ask": "…", "tool": "<name>"}.`));
              console.log(dim(`Run them: testpion mcp --server "${cfg.name}" --select --models <provider/model,…>`));
              return;
            }
            const models = String(o.models ?? '').split(',').map((m) => m.trim()).filter(Boolean);
            const { server: _server, casesFile: usedFile, ...run } = await selectServerTools({ root: ws.store.root, server, offered: d, ctx: ws.ctx, models, file: casesFile, store: ws.store, surface: process.env.CI ? 'ci' : 'cli' });
            const min = o.min !== undefined ? Number(o.min) : undefined;
            const below = min !== undefined ? run.models.filter((m) => m.accuracy < min || m.errors === m.cases) : [];
            if (o.json) printJson({ server: cfg.name, casesFile: usedFile, ...run, ...(min !== undefined ? { min, passed: !below.length } : {}) });
            else {
              console.log(bold(run.text));
              for (const m of run.models) {
                console.log(`${m.accuracy >= (min ?? 0.9) ? green(`${Math.round(m.accuracy * 100)}%`) : yellow(`${Math.round(m.accuracy * 100)}%`)} ${bold(m.model)} ${dim(`${m.correct} of ${m.cases - m.errors} right · ${m.usage.inputTokens} in / ${m.usage.outputTokens} out${m.costUsd !== undefined ? ` · $${m.costUsd.toFixed(4)}` : ''}`)}`);
                if (m.errors) console.log(`  ${red(`${m.errors} not answered`)} ${dim(m.firstError ?? '')}`);
                for (const x of m.misses.slice(0, 10)) console.log(`  ${red('✗')} "${x.ask}" ${dim(`needed ${x.expected}, chose ${x.picked}`)}`);
                if (m.misses.length > 10) console.log(dim(`  … and ${m.misses.length - 10} more (--json lists all)`));
                for (const x of m.confusions) console.log(`  ${yellow('confuses')} ${x.expected} with ${x.picked} ${dim(`${x.count}×: make their descriptions say when to use which`)}`);
              }
            }
            if (below.length) process.exitCode = EXIT.TEST_FAILURE;
            return;
          }
          const d = await s.discover();
          if (o.lint) {
            const l = lintMcpTools(d.tools, { instructions: d.instructions, prompts: d.prompts, resources: d.resources });
            if (o.json) printJson({ serverInfo: d.serverInfo, ...l });
            else {
              console.log(bold(`${d.serverInfo?.name ?? 'server'} ${d.serverInfo?.version ?? ''}`));
              console.log(l.errors ? red(l.text) : l.warnings ? yellow(l.text) : green(l.text));
              for (const f of l.findings) console.log(`  ${f.level === 'error' ? red('error') : f.level === 'warn' ? yellow('warn ') : dim('tip  ')} ${f.tool ? `${bold(f.tool)} ` : ''}${f.text}`);
            }
            if (l.errors) process.exitCode = EXIT.TEST_FAILURE;
            return;
          }
          if (o.json) return printJson({ serverInfo: d.serverInfo, instructions: d.instructions, capabilities: d.capabilities, tools: d.tools, resources: d.resources, resourceTemplates: d.resourceTemplates, prompts: d.prompts });
          console.log(bold(`${d.serverInfo?.name ?? 'server'} ${d.serverInfo?.version ?? ''}`), dim(JSON.stringify(d.capabilities)));
          if (d.instructions) console.log(dim(d.instructions));
          console.log(cyan(`\nTools (${d.tools.length})`));
          for (const t of d.tools) console.log(`  ${t.name} ${dim(t.description ?? '')}\n    ${dim(JSON.stringify(t.inputSchema))}`);
          console.log(cyan(`\nResources (${d.resources.length})`));
          for (const r of d.resources) console.log(`  ${r.uri} ${dim(r.name)}`);
          for (const r of d.resourceTemplates) console.log(`  ${r.uriTemplate} ${dim(`${r.name} (template)`)}`);
          console.log(cyan(`\nPrompts (${d.prompts.length})`));
          for (const p of d.prompts) console.log(`  ${p.name} ${dim(p.description ?? '')}`);
        } finally {
          await s.close();
        }
      };
      // a server saved in the workspace needs its environment's variables while the session runs
      if (o.server)
        return withWorkspace(o.workspace, async (store) => {
          const ctx = cliContext(store, o.environment);
          try {
            const r = String(o.server).toLowerCase();
            const found = ctx.services.mcpServers.find((x) => x.id.toLowerCase() === r) ?? ctx.services.mcpServers.find((x) => x.name.toLowerCase() === r);
            if (!found) throw new CliError(`No MCP server "${o.server}" in the workspace. Available: ${ctx.services.mcpServers.map((x) => x.name).join(', ') || 'none'}`, EXIT.CONFIG_ERROR);
            // its {{variables}} filled in, as the app and a run do
            await talk(ctx.services.vars.resolveDeep(found), store.root, { store, ctx });
          } finally {
            await ctx.dispose();
          }
        });
      if (!o.url && !o.sse && !command.length) throw new CliError('Provide --url, --sse, --server or a stdio command', EXIT.CONFIG_ERROR);
      await talk(o.url ? { id: 'cli', name: o.url, transport: 'streamable-http', url: o.url } : o.sse ? { id: 'cli', name: o.sse, transport: 'sse', url: o.sse } : { id: 'cli', name: command.join(' '), transport: 'stdio', command: command[0]!, args: command.slice(1) });
    });

  // `debugger capture` (and its older spelling `debug`): one definition
  const defineCapture = (cmd: Command): Command =>
    addGatewayOptions(cmd)
    .description("the HTTP Debugger from the terminal: a proxy other programs send through (HTTP_PROXY=…); every exchange is printed as it happens, and the session can be saved as HAR")
    .option('-p, --port <port>', 'port to listen on (default: 8899)', '8899')
    .option('--lan', 'listen on every interface (a phone, another computer), not only this one')
    .option('-o, --out <file.har>', 'save the session as HAR when stopped (Ctrl+C, or the line stop on standard input)')
    .option('--rules <file.json>', "rules to apply (the app's debugger/rules.json: ignore, highlight, modify, reply, redirect); the file is re-read when it changes")
    .option('--cache-ai [name]', 'answer a question to an AI model that was asked before with what the model said then: nothing to pay, the same answer every run. With a name the answers are kept in debugger/ai-cache/<name>.json of the workspace')
    .option('--cached-only', 'with --cache-ai <name>: never ask the model; a question without a stored answer gets the error 424 (for CI)')
    .option('--decrypt', 'decrypt HTTPS with the TestPion root certificate (~/.testpion/debugger; the program must trust it)')
    .option('--system-proxy', "point this computer's proxy setting at the capture, so every program that follows it is captured; Ctrl+C puts it back")
    .option('--throttle <speed>', 'Network speed (FG-1): pace every forwarded request and response: modem, edge, slow-3g, 3g, slow-4g, or custom with --down-kbps / --up-kbps / --latency-ms')
    .option('--down-kbps <n>', 'with --throttle custom: download kilobits per second')
    .option('--up-kbps <n>', 'with --throttle custom: upload kilobits per second (default: as --down-kbps)')
    .option('--latency-ms <n>', 'with --throttle custom: milliseconds added to every request')
    .option('--large-session', 'keep the whole session: past 5,000 exchanges the older ones are written to a temporary file (masked) instead of forgotten, and -o / --save-collection include them')
    .option('--paused', 'start with listing paused: the proxy forwards, nothing is printed or saved; type resume (then Enter) to list, pause to stop listing again')
    .option('--dry-run', 'change nothing: print what it would do')
    .option('-w, --workspace <nameOrPath>', "decode gRPC messages with the .proto files of this workspace's gRPC calls (default: the nearest workspace.json, if any)")
    .option('--json', 'print each exchange as one JSON line (for scripts and AI agents)')
    .option('--save-collection [name]', 'when stopped, save the exchanges as requests in a new collection of the workspace (secrets become variables, never saved)')
    .option('--to <collection>', 'with --save-collection: add them to this collection instead (in a folder [name] when given)')
    .addOption(new Option('--group <how>', 'with --save-collection: a folder per host, per first path segment, or none').choices(['host', 'path', 'none']).default('host'))
    .action(async (o: { port: string; lan?: boolean; paused?: boolean; out?: string; rules?: string; decrypt?: boolean; systemProxy?: boolean; dryRun?: boolean; workspace?: string; json?: boolean; saveCollection?: string | boolean; throttle?: string; downKbps?: string; upKbps?: string; latencyMs?: string; to?: string; group: CaptureGrouping; largeSession?: boolean; cacheAi?: string | boolean; cachedOnly?: boolean } & GatewayFlags) => {
      if (o.cachedOnly && typeof o.cacheAi !== 'string') throw new CliError('--cached-only needs the stored answers to use: --cache-ai <name>', EXIT.CONFIG_ERROR);
      const cacheRule: DebuggerRule | undefined = o.cacheAi ? { id: 'cache-ai', name: 'Cache AI answers', enabled: true, kind: 'cache', match: {}, cache: { ...(typeof o.cacheAi === 'string' ? { save: o.cacheAi } : {}), ...(o.cachedOnly ? { only: true } : {}) } } : undefined;
      const badCache = cacheRule && checkRuleShape(cacheRule);
      if (badCache) throw new CliError(badCache, EXIT.CONFIG_ERROR);
      if (o.dryRun) {
        const wouldDo = [`start the proxy on port ${Number(o.port) || 8899}${o.lan ? ' on every interface' : ''}`, ...(o.decrypt ? ['decrypt HTTPS with the TestPion root certificate'] : []), ...(o.systemProxy ? ['point this computer’s proxy setting at it (Ctrl+C puts it back)'] : []), ...(o.out ? [`save the session as HAR to ${o.out} when stopped`] : [])];
        if (machine()) emitEvent('dry-run', { wouldDo });
        else console.log(wouldDo.map((x) => `would ${x}`).join('\n'));
        return;
      }
      const redactor = new Redactor();
      // the rules file as the app writes it (profiles) or a plain list; re-read when it changes so edits apply at once
      let rulesCache: { mtime: number; rules: DebuggerRule[] } | undefined;
      const rules = (): DebuggerRule[] => {
        if (!o.rules) return [];
        try {
          const mtime = statSync(o.rules).mtimeMs;
          if (rulesCache?.mtime === mtime) return rulesCache.rules;
          const raw = JSON.parse(readFileSync(o.rules, 'utf8')) as DebuggerRulesFile | DebuggerRule[];
          const list = Array.isArray(raw) ? raw : (raw.profiles?.[raw.active] ?? []);
          rulesCache = { mtime, rules: list.filter((r) => r.kind !== 'breakpoint') };
          return rulesCache.rules;
        } catch (e) {
          throw new CliError(`--rules: ${(e as Error).message}`, EXIT.CONFIG_ERROR);
        }
      };
      if (o.rules) console.error(dim(`${rules().length} rules from ${o.rules} (breakpoints need the app)`));
      const root = o.decrypt ? ensureRootCertificate(debuggerCertDir()) : undefined;
      if (root) console.error(dim(`HTTPS decrypted for programs that trust ${root.path} (Node: NODE_EXTRA_CA_CERTS, Python: REQUESTS_CA_BUNDLE, curl: --cacert)`));
      const leaf = root ? leafSigner(root) : undefined;
      // gRPC: decoded with the workspace's protos when there is a workspace, else field by field
      let protoRoots: ReturnType<typeof workspaceProtoRoots> = [];
      let workspaceRoot: string | undefined;
      try {
        await withWorkspace(o.workspace, (store) => ((protoRoots = workspaceProtoRoots(store)), (workspaceRoot = store.root)));
      } catch {
        /* no workspace here: field by field, and map-local rules have no folder to read */
      }
      if (cacheRule?.cache?.save && !workspaceRoot) throw new CliError('--cache-ai with a name keeps the answers in a workspace: run it inside one, or give -w', EXIT.CONFIG_ERROR);
      const aiCache = new AiCache({ root: () => workspaceRoot, redact: (t) => redactor.redactString(t), onError: (m) => console.error(yellow(m)) });
      let speed: ReturnType<typeof parseNetworkSpeed>;
      try {
        speed = o.throttle ? parseNetworkSpeed({ preset: o.throttle, downKbps: o.downKbps ? Number(o.downKbps) : undefined, upKbps: o.upKbps ? Number(o.upKbps) : undefined, latencyMs: o.latencyMs ? Number(o.latencyMs) : undefined }) : undefined;
      } catch (e) {
        throw new CliError((e as Error).message, EXIT.CONFIG_ERROR);
      }
      if (speed) console.error(dim(`Network speed: ${describeNetworkSpeed(speed)}`));
      // listing can be paused while the proxy goes on forwarding (FG-13): `pause` and `resume` on the terminal's input
      let paused = !!o.paused;
      const { gateway, summary: gatewaySummary } = gatewayFromFlags(o);
      if (gatewaySummary) console.error(dim(`Connections: ${gatewaySummary}`));
      const session = new DebuggerSession();
      if (o.largeSession) session.setSpool(new SessionSpool(join(tmpdir(), `testpion-spool-${process.pid}.jsonl`), redactor));
      const proxy = await startDebuggerProxy({
        session,
        gateway: () => gateway,
        listing: () => !paused,
        grpcDecode: grpcDecoder(grpcMethodIndex(protoRoots)),
        rootCertificatePem: () => root?.certPem,
        port: Number(o.port) || undefined,
        lan: !!o.lan,
        rules: () => (cacheRule ? [cacheRule, ...rules()] : rules()),
        aiCache,
        speed: () => speed,
        workspaceRoot: () => workspaceRoot,
        ...(leaf ? { decrypt: { leafFor: leaf, enabled: () => true } } : {}),
        onExchange: (e, phase) => {
          if (phase !== 'response') return;
          if (machine()) emitEvent('exchange', { ...e, url: redactor.redactUrl(e.url), requestBody: undefined, responseBody: undefined });
          else {
            const code = e.grpc?.statusName && e.grpc.status !== 0 ? red(`gRPC ${e.grpc.statusName}`) : e.error ? red('ERR') : (e.status ?? 0) >= 400 ? red(String(e.status)) : green(String(e.status ?? '-'));
            console.log(`${code}  ${bold(e.method.padEnd(7))} ${redactor.redactUrl(e.url)}${e.httpVersion === '2' ? dim(' h2') : ''}${e.fromCache ? green(' from cache') : ''}  ${dim(`${e.application ?? ''}${e.pid ? ` (${e.pid})` : ''}${e.serverAddress ? ` → ${e.serverAddress}` : ''} ${e.responseBodyBytes} B ${e.durationMs ?? 0} ms`)}`);
          }
        },
      });
      // the OS proxy setting is restored on Ctrl+C (and when the setting cannot be changed, nothing is left running)
      let snapshot: SystemProxySnapshot | undefined;
      try {
        if (o.systemProxy) snapshot = await engageSystemProxy(debuggerCertDir(), proxy.url);
      } catch (e) {
        await proxy.close();
        throw new CliError(`Could not set the system proxy: ${(e as Error).message}`, EXIT.EXECUTION_ERROR);
      }
      console.error(`${green('HTTP Debugger')} listening on ${proxy.url}  ${dim(`(HTTP_PROXY=${proxy.url}; Ctrl+C to stop${o.out ? `, saves ${o.out}` : ''})`)}`);
      if (snapshot) console.error(dim('The system proxy points here: programs that follow it are captured; Ctrl+C puts it back.'));
      // (Windows has no gentle signal a program could send: the word `stop` on standard input ends the capture as Ctrl+C does)
      let stopped!: () => void;
      const untilStopped = new Promise<void>((resolve) => (stopped = resolve));
      const control = !process.stdin.isTTY || o.paused ? createInterface({ input: process.stdin }) : undefined;
      control?.on('line', (line) => {
        const word = line.trim().toLowerCase();
        if (word === 'stop') return stopped();
        if (word !== 'pause' && word !== 'resume') return;
        paused = word === 'pause';
        if (machine()) emitEvent('listing', { paused });
        else console.error(dim(paused ? 'Listing paused: traffic is still forwarded.' : 'Listing resumed.'));
      });
      if (machine()) emitEvent('listening', { url: proxy.url, paused, systemProxy: !!snapshot, decrypt: !!root, ...(root ? { rootCertificate: root.path } : {}) });
      process.once('SIGINT', stopped);
      process.once('SIGTERM', stopped);
      await untilStopped;
      control?.close();
      if (snapshot) await disengageSystemProxy(debuggerCertDir(), snapshot);
      const everything = (await session.everything()).filter((e) => e.kind === 'http');
      if (o.out) {
        const entries = everything;
        writeFileSync(o.out, JSON.stringify(exchangesToHar(entries, redactor, ENGINE_VERSION), null, 2));
        console.error(`Saved ${entries.length} exchanges to ${o.out}`);
      }
      // WF-12: the same Save to collection as the app's Debugger and debugger_save_to_collection
      if (o.saveCollection || o.to) {
        const entries = everything;
        await withWorkspace(o.workspace, (store) => {
          const name = typeof o.saveCollection === 'string' ? o.saveCollection : undefined;
          const existing = o.to ? store.listCollections().find((c) => c.id === o.to || c.name.toLowerCase() === o.to!.toLowerCase()) : undefined;
          if (o.to && !existing) throw new CliError(`No collection "${o.to}"`, EXIT.CONFIG_ERROR);
          const r = collectionFromExchanges(entries, { collection: existing && store.getCollection(existing.id), name, group: o.group, redactor });
          const saved = store.saveCollection(r.collection);
          if (o.json) emitEvent('saved', { collectionId: saved.id, collection: saved.name, created: r.created, requests: r.requests.length, secrets: r.secrets, dropped: r.dropped.length });
          else {
            console.error(green(`Saved ${r.requests.length} requests to ${r.created ? 'the new collection' : 'collection'} "${saved.name}"`) + dim(r.dropped.length ? ` (${r.dropped.length} left out as noise)` : ''));
            if (r.secrets.length) console.error(dim(`Set ${r.secrets.map((x) => `{{${x}}}`).join(', ')} in an environment: secrets are never saved.`));
          }
        });
      }
      await proxy.close();
      if (cacheRule) {
        const c = await aiCache.list(cacheRule.cache);
        if (machine()) emitEvent('ai-cache', { name: c.name, file: c.file, answers: c.answers.length, hits: c.hits, savedTokens: c.savedTokens, savedUsd: c.savedUsd });
        else console.error(`AI answers: ${c.answers.length} stored${c.file ? ` in ${c.file}` : ''}, used ${c.hits} times${c.savedUsd ? `, about ${formatUsd(c.savedUsd)} saved` : ''}`);
      }
      session.setSpool(undefined);
    });
  // grouped by groups.ts: `debug capture` (what `debug` alone runs; `debugger` is the same word) and `debug certificate`
  defineCapture(program.command('debug'));
  program
    .command('debug-certificate')
    .description('the root certificate HTTPS decryption signs with: where it is, whether this computer trusts it; --install trusts it, --remove takes it out')
    .option('--install', 'add it to the trust store of this computer (the system may ask)')
    .option('--remove', 'remove it from the trust store')
    .option('--dry-run', 'change nothing: print what it would do')
    .option(...JSON_RESULT_OPTION)
    .action(async (o: { install?: boolean; remove?: boolean; dryRun?: boolean; json?: boolean }) => {
      if (o.install && o.remove) throw new CliError('Choose --install or --remove, not both', EXIT.CONFIG_ERROR);
      const root = ensureRootCertificate(debuggerCertDir());
      const change = o.install ? 'install' : o.remove ? 'remove' : undefined;
      let note: string | undefined;
      if (change && o.dryRun) note = `would ${change === 'install' ? 'add the root certificate to the trust store of this computer' : 'remove the root certificate from the trust store'}`;
      else if (change === 'install') note = `Installed into ${(await installRootCertificate(root)).where}`;
      else if (change === 'remove') {
        await removeRootCertificate(root);
        note = 'Removed from the trust store';
      }
      const { trusted, known } = await rootCertificateTrust(root);
      // known false: this computer cannot tell (Linux, or the check failed): the steps are for the person
      const out = { path: root.path, fingerprint: root.fingerprint, notAfter: root.notAfter, ...rootStanding(root.certPem), trusted, known, platform: process.platform, ...(note ? { note } : {}), ...(trusted === true ? {} : { instructions: trustInstructions(root.path) }) };
      if (o.json) return printJson(out);
      console.log(`${trusted === true ? green('trusted') : trusted === false ? red('not trusted') : yellow('trust unknown')}  ${root.path}\n${dim(`fingerprint ${root.fingerprint}`)}`);
      if (note) console.log(note);
      if (trusted !== true) for (const line of trustInstructions(root.path)) console.log(dim(line));
    });

  program
    .command('ws')
    .description('talk to a WebSocket or Socket.IO server: send messages / emit events, print what comes back, close')
    .argument('<url>', 'ws:// or wss:// (WebSocket); http(s)://host/namespace (Socket.IO)')
    .option('-m, --message <text...>', 'WebSocket: messages to send, in order')
    .option('-e, --emit <event=json...>', 'Socket.IO: events to emit, e.g. say=\'{"text":"hi"}\' (a JSON list gives several arguments)')
    .option('--ack', 'Socket.IO: wait for acknowledgements')
    .option('--socketio', 'use Socket.IO (default for http(s) URLs)')
    .option('-H, --header <key:value...>', 'handshake headers')
    .option('--auth <json>', 'Socket.IO handshake auth payload')
    .option('-w, --wait <ms>', 'how long to listen after sending', '1500')
    .option(...JSON_RESULT_OPTION)
    .action(async (url: string, o) => {
      const headers = ((o.header as string[] | undefined) ?? []).map((kv) => {
        const i = kv.indexOf(':');
        if (i <= 0) throw new CliError(`--header expects key:value, got "${kv}"`, EXIT.CONFIG_ERROR);
        return { key: kv.slice(0, i).trim(), value: kv.slice(i + 1).trim() };
      });
      const parse = (s: string, what: string) => {
        try {
          return JSON.parse(s) as unknown;
        } catch {
          throw new CliError(`${what} is not valid JSON: ${s}`, EXIT.CONFIG_ERROR);
        }
      };
      const emits = ((o.emit as string[] | undefined) ?? []).map((e) => {
        const i = e.indexOf('=');
        const event = i < 0 ? e : e.slice(0, i);
        const v = i < 0 ? undefined : parse(e.slice(i + 1), `--emit ${event}`);
        return { event, args: v === undefined ? [] : Array.isArray(v) ? v : [v], ack: !!o.ack };
      });
      const r = await runRealtimeExchange(
        {
          url,
          mode: o.socketio || emits.length ? 'socketio' : undefined,
          send: emits.length ? emits : (o.message as string[] | undefined),
          waitMs: Number(o.wait),
          headers,
          auth: o.auth ? (parse(o.auth, '--auth') as Record<string, unknown>) : undefined,
        },
        { redactor: new Redactor() },
      );
      if (o.json) printJson(r);
      else {
        console.log(`${r.connected ? green('connected') : red('not connected')} ${dim(`${r.mode} · ${url} · ${r.durationMs} ms`)}`);
        for (const m of r.messages) console.log(`${dim(`${(m.atMs / 1000).toFixed(2)}s`)} ${m.direction === 'sent' ? cyan('→') : m.direction === 'received' ? green('←') : dim('·')} ${m.event ? bold(`${m.ack ? 'ack ' : ''}${m.event} `) : ''}${m.data}`);
      }
      process.exitCode = r.connected ? EXIT.SUCCESS : EXIT.EXECUTION_ERROR;
    });

  program
    .command('mqtt')
    .description('talk to an MQTT broker: subscribe to topics, publish messages, print what arrives, disconnect')
    .argument('<url>', 'mqtt://host:1883, mqtts://host:8883, or ws(s)://host/mqtt for brokers behind WebSocket')
    .option('-s, --subscribe <topic...>', 'topic filters to subscribe to first (+ and # wildcards)')
    .option('-p, --publish <topic=payload...>', "messages to publish, in order, e.g. clinic/7/vitals='{\"hr\":80}'")
    .option('-q, --qos <0|1|2>', 'QoS for subscriptions and messages', '0')
    .option('--retain', 'publish retained messages')
    .option('-i, --client-id <id>', 'client ID (default: random)')
    .option('-u, --username <name>', 'username')
    .option('--password-env <name>', 'environment variable holding the password (never type it on the command line)', 'MQTT_PASSWORD')
    .option('--mqtt5', 'use MQTT 5 (default 3.1.1)')
    .option('-w, --wait <ms>', 'how long to listen after publishing', '1500')
    .option(...JSON_RESULT_OPTION)
    .action(async (url: string, o) => {
      const qos = Number(o.qos);
      if (![0, 1, 2].includes(qos)) throw new CliError('--qos must be 0, 1 or 2', EXIT.CONFIG_ERROR);
      const publish = ((o.publish as string[] | undefined) ?? []).map((p) => {
        const i = p.indexOf('=');
        if (i <= 0) throw new CliError(`--publish expects topic=payload, got "${p}"`, EXIT.CONFIG_ERROR);
        return { topic: p.slice(0, i), payload: p.slice(i + 1), qos: qos as 0 | 1 | 2, retain: !!o.retain };
      });
      const password = o.username ? process.env[String(o.passwordEnv)] : undefined;
      const redactor = new Redactor();
      if (password) redactor.addSecret(password);
      const r = await runRealtimeExchange(
        {
          url,
          mode: 'mqtt',
          subscribe: ((o.subscribe as string[] | undefined) ?? []).map((topic) => ({ topic, qos: qos as 0 | 1 | 2 })),
          send: publish,
          waitMs: Number(o.wait),
          clientId: o.clientId,
          username: o.username,
          password,
          protocolVersion: o.mqtt5 ? 5 : 4,
        },
        { redactor },
      );
      if (o.json) printJson(r);
      else {
        console.log(`${r.connected ? green('connected') : red('not connected')} ${dim(`mqtt · ${url} · ${r.durationMs} ms`)}`);
        for (const m of r.messages) console.log(`${dim(`${(m.atMs / 1000).toFixed(2)}s`)} ${m.direction === 'sent' ? cyan('→') : m.direction === 'received' ? green('←') : dim('·')} ${m.topic ? bold(`${m.topic} `) : ''}${m.data}`);
      }
      process.exitCode = r.connected ? EXIT.SUCCESS : EXIT.EXECUTION_ERROR;
    });

  program
    .command('kafka')
    .description('talk to a Kafka cluster: read topics (new messages, or from the beginning), produce messages, print what arrives, disconnect')
    .argument('<brokers>', 'kafka://host:9092 (several brokers: comma separated; kafkas:// for TLS)')
    .option('-r, --read <topic...>', 'topics to read (new messages)')
    .option('-b, --from-beginning', 'read the topics from the beginning (what they hold already, then new messages)')
    .option('-p, --produce <topic=value...>', "messages to produce, in order, e.g. orders='{\"id\":42}'")
    .option('-k, --key <key>', 'the key of the produced messages')
    .option('-H, --header <name:value...>', 'headers of the produced messages')
    .option('-g, --group <id>', 'consumer group (default: one of its own, so it never takes messages from a real consumer)')
    .option('-u, --username <name>', 'SASL username')
    .option('--mechanism <name>', 'SASL mechanism: plain, scram-sha-256 or scram-sha-512', 'plain')
    .option('--password-env <name>', 'environment variable holding the password (never type it on the command line)', 'KAFKA_PASSWORD')
    .option('-w, --wait <ms>', 'how long to listen after producing', '3000')
    .option(...JSON_RESULT_OPTION)
    .action(async (brokers: string, o) => {
      const headers = Object.fromEntries(
        ((o.header as string[] | undefined) ?? []).map((h) => {
          const i = h.indexOf(':');
          if (i <= 0) throw new CliError(`--header expects name:value, got "${h}"`, EXIT.CONFIG_ERROR);
          return [h.slice(0, i).trim(), h.slice(i + 1).trim()];
        }),
      );
      const produce = ((o.produce as string[] | undefined) ?? []).map((p) => {
        const i = p.indexOf('=');
        if (i <= 0) throw new CliError(`--produce expects topic=value, got "${p}"`, EXIT.CONFIG_ERROR);
        return { topic: p.slice(0, i), payload: p.slice(i + 1), ...(o.key ? { key: String(o.key) } : {}), ...(Object.keys(headers).length ? { headers } : {}) };
      });
      if (!['plain', 'scram-sha-256', 'scram-sha-512'].includes(String(o.mechanism))) throw new CliError('--mechanism must be plain, scram-sha-256 or scram-sha-512', EXIT.CONFIG_ERROR);
      const password = o.username ? process.env[String(o.passwordEnv)] : undefined;
      const redactor = new Redactor();
      if (password) redactor.addSecret(password);
      const url = /^kafkas?:\/\//i.test(brokers) ? brokers : `kafka://${brokers}`;
      const r = await runRealtimeExchange(
        {
          url,
          mode: 'kafka',
          subscribe: ((o.read as string[] | undefined) ?? []).map((topic) => ({ topic, fromBeginning: !!o.fromBeginning })),
          send: produce,
          waitMs: Number(o.wait),
          groupId: o.group,
          username: o.username,
          password,
          mechanism: o.mechanism,
        },
        { redactor },
      );
      if (o.json) printJson(r);
      else {
        console.log(`${r.connected ? green('connected') : red('not connected')} ${dim(`kafka · ${url} · ${r.durationMs} ms`)}`);
        for (const m of r.messages)
          console.log(
            `${dim(`${(m.atMs / 1000).toFixed(2)}s`)} ${m.direction === 'sent' ? cyan('→') : m.direction === 'received' ? green('←') : dim('·')} ${m.topic ? bold(`${m.topic}${m.partition !== undefined ? `[${m.partition}]@${m.offset}` : ''} `) : ''}${m.key ? dim(`key=${m.key} `) : ''}${m.data}`,
          );
      }
      process.exitCode = r.connected ? EXIT.SUCCESS : EXIT.EXECUTION_ERROR;
    });

  program
    .command('grpc')
    .description('call a gRPC method (or list the methods in the .proto files when no method is given)')
    .argument('<target>', 'server address: host:port, or grpcs://host:port for TLS')
    .argument('[method]', 'package.Service/Method')
    .option('-p, --proto <files...>', '.proto files (with the files they import); without them the server is asked through server reflection')
    .option('-d, --data <json>', 'request message as JSON (a JSON list for client streaming), or @file.json', '{}')
    .option('-H, --metadata <key:value...>', 'metadata entries')
    .option('--tls', 'use TLS')
    .option('--web', 'gRPC-Web over HTTP/1.1 (needs --proto; the target may be an http(s) URL)')
    .option('--connect', 'the Connect protocol over HTTP (needs --proto; the target may be an http(s) URL)')
    .option('--timeout <ms>', 'deadline in ms', '30000')
    .option(...JSON_RESULT_OPTION)
    .action(async (target: string, method: string | undefined, o) => {
      const protoFiles = ((o.proto as string[] | undefined) ?? []).map((f) => ({ name: f.replace(/\\/g, '/'), text: readFileSync(f, 'utf8') }));
      const metadata = ((o.metadata as string[] | undefined) ?? []).map((kv) => {
        const i = kv.indexOf(':');
        if (i <= 0) throw new CliError(`--metadata expects key:value, got "${kv}"`, EXIT.CONFIG_ERROR);
        return { key: kv.slice(0, i).trim(), value: kv.slice(i + 1).trim() };
      });
      if ((o.web || o.connect) && !protoFiles.length) throw new CliError('--web and --connect need the .proto files (--proto): server reflection works over gRPC only', EXIT.CONFIG_ERROR);
      // no proto files: the server describes itself (server reflection)
      const descriptorSet = protoFiles.length ? undefined : (await reflectServer(parseGrpcTarget(target, o.tls), { metadata })).descriptorSet;
      if (!method) {
        const methods = describeRoot(grpcRoot({ protoFiles, descriptorSet }));
        if (o.json) printJson(methods);
        else for (const m of methods) console.log(`${m.name} ${dim(`${m.clientStreaming ? 'stream ' : ''}${m.requestType} → ${m.serverStreaming ? 'stream ' : ''}${m.responseType}`)}\n  ${dim(JSON.stringify(m.example))}`);
        return;
      }
      const data = String(o.data).startsWith('@') ? readFileSync(String(o.data).slice(1), 'utf8') : String(o.data);
      const r = await executeGrpc({ target, method, message: data, metadata, protoFiles, descriptorSet, tls: o.tls, ...(o.web ? { web: true } : {}), ...(o.connect ? { connect: true } : {}), timeoutMs: Number(o.timeout) }, { redactor: new Redactor() });
      if (o.json) printJson(r);
      else {
        console.log(`${r.code === 0 ? green(`${r.code} ${r.codeName}`) : red(`${r.code} ${r.codeName}`)} ${dim(`${r.method} @ ${r.target} · ${Math.round(r.durationMs)} ms`)}${r.details ? ` ${r.details}` : ''}`);
        if (r.response !== undefined) printJson(r.response);
        for (const m of r.messages ?? []) console.log(`${dim(`${(m.atMs / 1000).toFixed(2)}s`)} ${JSON.stringify(m.data)}`);
      }
      process.exitCode = r.code === 0 ? EXIT.SUCCESS : EXIT.TEST_FAILURE;
    });
}
