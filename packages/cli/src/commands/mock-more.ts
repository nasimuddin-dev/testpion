/** More mock servers: a gRPC service from its .proto files (`mock grpc`), a WebSocket conversation from a definition (`mock ws`). */
import { readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { ApsError, asyncApiWsMockText, describeMockFaults, parseMockFaults, startGrpcMockServer, startWsMockServer, wsMockOf } from '@testpion/core';
import { EXIT, green, red, yellow, dim, bold, cyan, CliError, printJson } from '../shared.js';
import { emitEvent } from '../output.js';

/** Until Ctrl+C (or the process is told to end), then `close`. */
const untilStopped = (close: () => Promise<void>) =>
  new Promise<void>((done) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      void close().then(done, done);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });

const jsonFile = (file: string, what: string): Record<string, unknown> => {
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new CliError(`${what} ${file} can't be read: ${(e as Error).message}`, EXIT.CONFIG_ERROR);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new CliError(`${what} ${file} must be a JSON object`, EXIT.CONFIG_ERROR);
  return v as Record<string, unknown>;
};

/** A mistake in what was given is a configuration error (exit 2), not a crash. */
const asConfigError = (e: unknown): never => {
  throw e instanceof ApsError && (e.kind === 'ConfigurationError' || e.kind === 'ValidationError') ? new CliError(e.message, EXIT.CONFIG_ERROR) : e;
};

const portOf = (v: string | undefined): number => {
  const port = v ? Number(v) : 0;
  if (!(Number.isInteger(port) && port >= 0 && port < 65536)) throw new CliError('--port must be between 0 and 65535', EXIT.CONFIG_ERROR);
  return port;
};

/** A number an option gives, in its range, or the exit that says which option is wrong (not a silent default). Undefined: the option was not given. */
export const numberOption = (v: string | undefined, flag: string, min: number, max: number): number | undefined => {
  if (v === undefined) return undefined;
  const n = v.trim() === '' ? NaN : Number(v);
  if (!(Number.isInteger(n) && n >= min && n <= max)) throw new CliError(`${flag} must be a whole number from ${min} to ${max}, not "${v.slice(0, 30)}"`, EXIT.CONFIG_ERROR);
  return n;
};

export function registerMockMoreCommands(program: Command): void {
  program
    .command('mock-grpc')
    .description('serve every method of .proto files with fake, correctly typed data, on localhost until Ctrl+C (plaintext gRPC)')
    .option('--proto <files...>', '.proto files (with the files they import)')
    .option('-p, --port <port>', 'port to listen on (default: any free port)')
    .option('--responses <file>', 'JSON file with what methods answer: {"Service/Method" or "Method": a message, a list of messages (a stream), or {"error": {"code": "NOT_FOUND", "message": "…"}}}')
    .option('--overrides <file>', 'JSON file with fixed fields per message type, e.g. {"vet.v1.Pet": {"name": "Rex"}}')
    .option('--list-length <n>', 'items in every repeated field and messages in every server stream', '2')
    .option('--delay <ms>', 'delay every answer by this many ms')
    .option('--fail <percent>', 'fail this share of the calls (0 to 100)')
    .option('--fail-code <status>', 'the status of those calls: a name or a number (default: UNAVAILABLE)')
    .option('--jitter <ms>', 'delay every answer by a random time up to this many ms')
    .option('--rate-limit <n/time>', 'allow so many calls in a time, such as 60/min, 5/10s or 100 total, for all or "per client", "per path"; the rest end with RESOURCE_EXHAUSTED')
    .option('--list', 'list the methods with an example answer instead of serving')
    .option('-q, --quiet', 'do not log calls')
    .option('--json', 'machine-readable output: the address first, then one line per call')
    .action(
      async (o: {
        proto?: string[];
        port?: string;
        responses?: string;
        overrides?: string;
        listLength?: string;
        delay?: string;
        fail?: string;
        failCode?: string;
        jitter?: string;
        rateLimit?: string;
        list?: boolean;
        quiet?: boolean;
        json?: boolean;
      }) => {
        if (!o.proto?.length) throw new CliError('Give the service: --proto <files...> (the .proto files, with the files they import)', EXIT.CONFIG_ERROR);
        const files = o.proto.map((f) => {
          try {
            return { name: f.replace(/\\/g, '/'), text: readFileSync(f, 'utf8') };
          } catch (e) {
            throw new CliError(`Cannot read ${f}: ${(e as Error).message}`, EXIT.CONFIG_ERROR);
          }
        });
        const port = portOf(o.port);
        const listLength = numberOption(o.listLength, '--list-length', 0, 50);
        const delayMs = numberOption(o.delay, '--delay', 0, 60_000);
        const server = await (async () => {
          try {
            const faults = parseMockFaults({ errorRate: o.fail, jitterMs: o.jitter, rateLimit: o.rateLimit });
            return {
              faults,
              mock: await startGrpcMockServer(files, {
                port,
                responses: o.responses ? jsonFile(o.responses, 'The responses file') : undefined,
                overrides: o.overrides ? (jsonFile(o.overrides, 'The overrides file') as Record<string, Record<string, unknown>>) : undefined,
                listLength,
                delayMs,
                faults,
                errorCode: o.failCode,
                onCall: (e) => {
                  if (o.json) return emitEvent('call', e);
                  if (o.quiet) return;
                  console.log(
                    `${dim(new Date().toLocaleTimeString())} ${e.method} ${e.code === 0 ? green(e.codeName) : e.fault ? yellow(e.codeName) : red(e.codeName)} ${dim(e.fault ? 'fault' : `${e.requests.length} in, ${e.responses} out · ${e.ms} ms`)}`,
                  );
                },
              }),
            };
          } catch (e) {
            return asConfigError(e);
          }
        })();
        const { mock, faults } = server;
        if (o.list) {
          await mock.close();
          if (o.json) return printJson(mock.methods);
          for (const m of mock.methods) console.log(`${cyan(m.name)} ${dim(`${m.clientStreaming ? 'stream ' : ''}${m.requestType} → ${m.serverStreaming ? 'stream ' : ''}${m.responseType}`)}`);
          return;
        }
        if (o.json) emitEvent('listening', { address: mock.address, methods: mock.methods.map((m) => m.name), ...(faults ? { faults } : {}) });
        else {
          console.log(bold(`gRPC mock: ${mock.address}`) + dim(' (plaintext)'));
          for (const m of mock.methods) console.log(dim(`  ${m.name}  ${m.clientStreaming ? 'stream ' : ''}${m.requestType} → ${m.serverStreaming ? 'stream ' : ''}${m.responseType}`));
          if (faults)
            console.log(yellow(`Faults: ${describeMockFaults({ ...faults, errorStatus: undefined }).replace(/answered 503/, `answered ${String(o.failCode ?? 'UNAVAILABLE').toUpperCase()}`)}`));
          console.log(dim(`Try it: testpion grpc ${mock.address} ${mock.methods[0]!.name} --proto ${o.proto.join(' ')}   Press Ctrl+C to stop.`));
        }
        await untilStopped(() => mock.close());
      },
    );

  program
    .command('mock-ws')
    .description('serve a WebSocket conversation from a mock definition (*.ws-mock.yaml: onConnect, rules with when/reply, every, echo) or an AsyncAPI document (its WebSocket channels), on localhost until Ctrl+C')
    .argument('[file]', 'mock definition or AsyncAPI document (YAML or JSON); without one, with --echo: every message comes back')
    .option('-p, --port <port>', 'port to listen on (default: any free port)')
    .option('--echo', 'send back every message no rule answers (also without a file)')
    .option('--print', 'print the mock definition made from an AsyncAPI document instead of serving it (to keep and change)')
    .option('-q, --quiet', 'do not log messages')
    .option('--json', 'machine-readable output: the address first, then one line per event')
    .action(async (file: string | undefined, o: { port?: string; echo?: boolean; print?: boolean; quiet?: boolean; json?: boolean }) => {
      if (!file && !o.echo) throw new CliError('Give a mock definition (*.ws-mock.yaml), or --echo for a server that sends every message back', EXIT.CONFIG_ERROR);
      const port = portOf(o.port);
      if (o.print && !file) throw new CliError('--print needs the AsyncAPI document', EXIT.CONFIG_ERROR);
      const server = await (async () => {
        try {
          let text = '';
          if (file) {
            try {
              text = readFileSync(file, 'utf8');
            } catch (e) {
              throw new CliError(`Cannot read ${file}: ${(e as Error).message}`, EXIT.CONFIG_ERROR);
            }
          }
          if (o.print) {
            const made = asyncApiWsMockText(text);
            if (o.json) printJson({ definition: made });
            else process.stdout.write(made);
            return undefined;
          }
          const def = file ? wsMockOf(text) : {};
          if (o.echo) def.echo = true;
          return {
            def,
            mock: await startWsMockServer(def, {
              port,
              onEvent: (e) => {
                if (o.json) return emitEvent(e.kind, e);
                if (o.quiet) return;
                const who = dim(`${new Date().toLocaleTimeString()} #${e.client}`);
                if (e.kind === 'open') console.log(`${who} ${green('connected')}`);
                else if (e.kind === 'close') console.log(`${who} ${yellow('closed')}${e.code ? dim(` ${e.code}`) : ''}`);
                else console.log(`${who} ${e.kind === 'message' ? cyan('←') : green('→')} ${(e.text ?? '').slice(0, 200)}${e.rule !== undefined ? dim(`  rule ${e.rule + 1}`) : ''}`);
              },
            }),
          };
        } catch (e) {
          return asConfigError(e);
        }
      })();
      if (!server) return;
      const { mock, def } = server;
      const paths = Object.keys(def.paths ?? {});
      if (o.json) emitEvent('listening', { url: mock.url, rules: def.rules?.length ?? 0, ...(paths.length ? { paths } : {}) });
      else {
        console.log(bold(`WebSocket mock${def.name ? ` "${def.name}"` : ''}: ${mock.url}`));
        for (const p of paths) console.log(dim(`  ${p}`));
        console.log(
          dim(
            `${def.rules?.length ?? 0} rules${def.onConnect?.length ? `, ${def.onConnect.length} on connect` : ''}${def.every ? `, a push every ${def.every.ms} ms` : ''}${def.echo ? ', the rest echoed' : ''}. Press Ctrl+C to stop.`,
          ),
        );
      }
      await untilStopped(() => mock.close());
    });
}
