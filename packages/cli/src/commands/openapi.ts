import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve as resolvePath, sep } from 'node:path';
import type { Command } from 'commander';
import {
  findCollection,
  fuzzCases,
  writeFlows,
  fuzzMarkdown,
  openApiOutline,
  runFuzz,
  runStatefulFuzz,
  statefulFuzzMarkdown,
  applyOverlay,
  createSpecFile,
  editSpec,
  editSpecFile,
  newSpec,
  specDesign,
  type DesignEdit,
  writeTestsFromSpec,
  writeFuzzFindingTests,
  WorkspaceManager,
  relativeInside,
  type FuzzVerdict,
  type HttpRequestSpec,
  removeScratchDir,
} from '@testpion/core';
import { EXIT, green, red, yellow, dim, bold, CliError, printJson, openWorkspace, withWorkspace, cliContext, requireEnvironment, readDefinition, WORKSPACE_OPTION, JSON_RESULT_OPTION } from '../shared.js';

/** `testpion openapi-ops <spec>`: an OpenAPI document's operations, the way its docs read. */
export function registerOpenApiCommands(program: Command): void {
  program
    .command('openapi-ops')
    .description(
      "list an OpenAPI / Swagger document's operations by tag: method, path, summary, parameters, request body and responses (--json adds the schemas as short type outlines and a ready request per operation)",
    )
    .argument('<spec>', 'the document: a file or an http(s) link')
    .option('--tag <tag>', 'only this tag')
    .option('--json', 'print the outline as JSON (for scripts and AI agents)')
    .option('-w, --workspace <path>', 'the workspace folder a relative spec path is under (default: the nearest workspace.json)')
    .action(async (ref: string, o: { tag?: string; json?: boolean; workspace?: string }) => {
      let outline;
      try {
        outline = openApiOutline(await readDefinition(ref, o.workspace));
      } catch (e) {
        throw new CliError((e as Error).message, EXIT.CONFIG_ERROR);
      }
      const tags = outline.tags.filter((t) => !o.tag || t.name.toLowerCase() === o.tag.toLowerCase());
      if (o.tag && !tags.length) throw new CliError(`No tag "${o.tag}": ${outline.tags.map((t) => t.name).join(', ')}`, EXIT.CONFIG_ERROR);
      if (o.json) return printJson({ ...outline, tags });
      console.log(bold(`${outline.title}${outline.version ? ` ${outline.version}` : ''}: ${outline.operations} operations`) + (outline.servers.length ? dim(`  ${outline.servers.join(', ')}`) : ''));
      for (const t of tags) {
        console.log(`\n${bold(t.name)}${t.description ? dim(`  ${t.description.split('\n')[0]}`) : ''}`);
        for (const op of t.operations) {
          const params = op.parameters.map((p) => `${p.name}${p.required ? '' : '?'}`).join(', ');
          const codes = op.responses.map((r) => r.code).join(' ');
          const line = `  ${op.method.padEnd(7)} ${op.path}${op.summary ? dim(`  ${op.summary}`) : ''}${params ? dim(`  (${params})`) : ''}${op.requestBody ? dim(`  body ${op.requestBody.contentType}`) : ''}${codes ? dim(`  → ${codes}`) : ''}`;
          console.log(op.deprecated ? yellow(`${line}  deprecated`) : line);
        }
      }
    });

  program
    .command('fuzz')
    .description(
      'fuzz an API from its OpenAPI document: each operation gets its valid example, then requests that break one rule of the schema at a time (a required field left out, a wrong type, a value outside its enum, range, length or format, a body that is not JSON); reports server errors (5xx), invalid input accepted and undocumented statuses. Local hosts only unless --allow-remote; exit 1 on server errors',
    )
    .argument('<spec>', 'the OpenAPI document: a file or an http(s) link')
    .option('--base-url <url>', "the API's address (default: the document's first server)")
    .option('-e, --environment <name>', 'resolve {{variables}} (tokens, {{baseUrl}}) from this workspace environment')
    .option(...WORKSPACE_OPTION)
    .option('--operation <op...>', 'only these operations: "POST /patients" or an operationId')
    .option('--var <key=value...>', 'set a variable for the requests (repeatable), e.g. --var accessToken=…')
    .option('--include-delete', 'also fuzz DELETE operations')
    .option('--stateful', 'instead of single requests: one sequence per resource (create, read, change, delete, use after delete) judged against each other; --fail-on any fails on every finding')
    .option('--max <n>', 'at most this many requests per operation', '25')
    .option('--concurrency <n>', 'requests at once (1–8)', '4')
    .option('--allow-remote', 'allow a host that is not local or on a private network (only systems you are authorised to test)')
    .option('--fail-on <verdicts>', 'exit 1 on these findings, comma separated: server-error, accepted-invalid, undocumented-status', 'server-error')
    .option('--markdown <file>', 'also write the findings as Markdown')
    .option('--save-tests', "write the server errors and accepted invalid inputs as regression tests in the workspace (tests/<api>/fuzz-findings.yaml; the spec must be in the workspace)")
    .option('--json', 'print the report as JSON (for scripts and AI agents)')
    .action(
      async (
        ref: string,
        o: {
          baseUrl?: string;
          var?: string[];
          environment?: string;
          workspace?: string;
          operation?: string[];
          includeDelete?: boolean;
          stateful?: boolean;
          max: string;
          concurrency: string;
          allowRemote?: boolean;
          failOn: string;
          markdown?: string;
          saveTests?: boolean;
          json?: boolean;
        },
      ) => {
        const text = await readDefinition(ref, o.workspace);
        let resolve: ((r: HttpRequestSpec) => HttpRequestSpec) | undefined;
        let close = () => undefined as void;
        const vars = Object.fromEntries((o.var ?? []).map((kv) => (kv.includes('=') ? [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)] : [kv, ''])));
        // without an environment, --var values fill the {{variables}} as they are
        if (!o.environment && Object.keys(vars).length)
          resolve = (r) => JSON.parse(JSON.stringify(r).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, k: string) => (k in vars ? JSON.stringify(vars[k]).slice(1, -1) : m)));
        if (o.environment) {
          const { store, ephemeral } = openWorkspace(o.workspace, undefined, new WorkspaceManager());
          close = () => {
            store.close();
            if (ephemeral) removeScratchDir(ephemeral);
          };
          const env = requireEnvironment(store, o.environment);
          if (env.isProduction) throw new CliError(`${env.name} is a production environment: fuzzing sends invalid and data-changing requests, so it is not run there`, EXIT.CONFIG_ERROR);
          const ctx = cliContext(store, o.environment);
          for (const [k, v] of Object.entries(vars)) ctx.vars.set(k, v);
          resolve = (r) => ctx.vars.resolveDeep(r);
          const closeStore = close;
          close = () => void ctx.dispose().finally(closeStore);
        }
        try {
          const baseUrl = o.baseUrl ?? (o.environment && resolve ? resolve({ method: 'GET', url: '{{baseUrl}}' }).url.replace(/\{\{baseUrl\}\}/, '') || undefined : undefined);
          if (o.stateful) {
            const r = await runStatefulFuzz(text, { baseUrl, operations: o.operation, resolve, allowRemote: o.allowRemote }).catch((e: Error) => {
              throw new CliError(e.message, EXIT.CONFIG_ERROR);
            });
            if (o.markdown) writeFileSync(o.markdown, statefulFuzzMarkdown(r));
            if (o.json) printJson({ stateful: true, ...r });
            else {
              console.log(bold(`${r.requests} requests in ${r.sequences.length} sequences: ${r.findings} findings, ${r.serverErrors} server errors`));
              for (const s of r.sequences) {
                console.log(`  ${s.resource.collection}${s.id !== undefined ? dim(` (created ${s.id})`) : ''}`);
                for (const x of s.steps) console.log((x.verdict === 'ok' ? dim : x.verdict === 'server-error' || x.verdict === 'failed' ? red : yellow)(`    ${x.step.padEnd(20)} ${x.method} ${x.url}: ${x.message}`));
              }
              if (!r.findings) console.log(green('  Nothing found: every sequence went as a correct API answers it.'));
            }
            const wanted = o.failOn.split(',').map((x) => x.trim());
            if (wanted.includes('any') ? r.findings > 0 : r.sequences.some((s) => s.steps.some((x) => wanted.includes(x.verdict)))) process.exitCode = EXIT.TEST_FAILURE;
            return;
          }
          const { cases, operations, baseUrl: runBase } = fuzzCases(text, { baseUrl, operations: o.operation, includeDelete: o.includeDelete, maxPerOperation: Number(o.max) || 25 });
          if (!cases.length) throw new CliError('No operations to fuzz (DELETE is left out without --include-delete)', EXIT.CONFIG_ERROR);
          if (!o.json) console.error(dim(`${cases.length} requests to ${operations} operations…`));
          const report = await runFuzz(text, cases, { resolve, allowRemote: o.allowRemote, concurrency: Number(o.concurrency) || 4 }).catch((e: Error) => {
            throw new CliError(e.message, EXIT.CONFIG_ERROR);
          });
          if (o.markdown) writeFileSync(o.markdown, fuzzMarkdown(report));
        if (o.saveTests) {
          return withWorkspace(o.workspace, (store) => {
            // the spec as the workspace names it (also when the workspace and the spec are named apart through a link)
            const rel = relativeInside(store.root, resolvePath(ref))?.split(sep).join('/');
            const saved = writeFuzzFindingTests(store, rel ?? `specs/${basename(ref)}`, report, { baseUrl: runBase || undefined });
            if (!o.json) console.error(saved ? green(`${saved.path}: ${saved.tests} regression tests`) : dim('Nothing to save as tests.'));
          });
        }
          if (o.json) printJson(report);
          else {
            const c = report.counts;
            console.log(
              bold(
                `${report.cases} requests, ${report.operations} operations: ${c['server-error']} server errors, ${c['accepted-invalid']} invalid inputs accepted, ${c['undocumented-status']} undocumented statuses`,
              ),
            );
            const show: Array<[FuzzVerdict, (s: string) => string]> = [
              ['server-error', red],
              ['accepted-invalid', yellow],
              ['undocumented-status', dim],
              ['rejected-valid', dim],
              ['not-authorized', yellow],
              ['failed', red],
            ];
            for (const [v, paint] of show) for (const x of report.results.filter((r) => r.verdict === v)) console.log(paint(`  ${x.case.operation.padEnd(28)} ${x.case.name}: ${x.message}`));
            if (!report.results.some((r) => r.verdict !== 'ok')) console.log(green('  Nothing found: every invalid request was rejected with a documented 4xx.'));
          }
          const failOn = o.failOn.split(',').map((x) => x.trim());
          if (report.results.some((r) => failOn.includes(r.verdict))) process.exitCode = EXIT.TEST_FAILURE;
        } finally {
          close();
        }
      },
    );
  program
    .command('openapi-overlay')
    .description('apply an OpenAPI Overlay (a document of changes: actions with a JSONPath target and update or remove) to an API definition and print the result')
    .argument('<spec>', 'the definition: a file or an http(s) link')
    .argument('<overlay>', 'the overlay document: a file or an http(s) link')
    .option('-o, --output <file>', 'write the result to this file instead of printing it')
    .option('--strict', 'fail when an action changes nothing (its target selects no node)')
    .option('--json', 'print { format, actions, warnings, text } as JSON (for scripts and AI agents)')
    .action(async (specRef: string, overlayRef: string, o: { output?: string; strict?: boolean; json?: boolean }) => {
      const [spec, overlay] = [await readDefinition(specRef), await readDefinition(overlayRef)];
      let r: ReturnType<typeof applyOverlay>;
      try {
        r = applyOverlay(spec, overlay, { strict: o.strict });
      } catch (e) {
        throw new CliError((e as Error).message, EXIT.CONFIG_ERROR);
      }
      if (o.output) writeFileSync(o.output, r.text);
      if (o.json) return printJson(o.output ? { format: r.format, actions: r.actions, warnings: r.warnings, output: o.output } : r);
      for (const w of r.warnings) console.error(yellow(w));
      if (o.output) console.error(green(`${o.output}: ${r.actions.filter((a) => a.matched).length} of ${r.actions.length} actions applied`));
      else process.stdout.write(r.text);
    });
  program
    .command('openapi-edit')
    .description(
      'design an API definition of the workspace: make the edits of a list (add-operation, set-parameter, set-body, set-response, set-schema, set-property, rename-path …) in its text, comments and order kept, all of them or none; without --edits, print the definition as the fields the edits change',
    )
    .argument('<spec>', 'the API definition in the workspace (specs/clinic.yaml); with --new, its title')
    .option('--new', 'make a new, empty definition with this title in specs/ first')
    .option('--edits <json>', "the edits: a JSON list, @file.json, or - for the standard input; e.g. '[{\"op\":\"add-operation\",\"method\":\"GET\",\"path\":\"/pets\"}]'")
    .option(...WORKSPACE_OPTION)
    .option(...JSON_RESULT_OPTION)
    .action((spec: string, o: { new?: boolean; edits?: string; workspace?: string; json?: boolean }) => {
      return withWorkspace(o.workspace, (store) => {
        let edits: DesignEdit[] | undefined;
        if (o.edits) {
          const text = o.edits === '-' ? readFileSync(0, 'utf8') : o.edits.startsWith('@') ? readFileSync(o.edits.slice(1), 'utf8') : o.edits;
          let list: unknown;
          try {
            list = JSON.parse(text);
          } catch (e) {
            throw new CliError(`--edits is not JSON: ${(e as Error).message}`, EXIT.CONFIG_ERROR);
          }
          edits = (Array.isArray(list) ? list : [list]) as DesignEdit[];
          // (a new definition is not made when its edits cannot be)
          if (o.new) editSpec(newSpec(spec), edits);
        }
        const path = o.new ? createSpecFile(store, spec) : spec.replace(/\\/g, '/');
        const text = edits ? editSpecFile(store, path, edits).text : readFileSync(store.safePath(path), 'utf8');
        const design = specDesign(text);
        if (o.json) return printJson({ path, ...(edits ? { edits: edits.length } : {}), design });
        if (edits) return console.log(green(`${path}: ${edits.length} edit${edits.length === 1 ? '' : 's'} made`) + dim(`  ${design.operations.length} operations, ${design.schemas.length} schemas`));
        console.log(bold(`${design.title} ${design.version}`) + dim(`  ${path}`));
        for (const op of design.operations) console.log(`  ${op.method.padEnd(7)} ${op.path}${op.summary ? dim(`  ${op.summary}`) : ''}`);
        for (const s of design.schemas) console.log(`  ${s.name}${dim(`  ${s.properties ? s.properties.map((p) => `${p.name}${p.required ? '' : '?'}`).join(', ') : s.outline}`)}`);
      }).catch((e) => {
        throw e instanceof CliError ? e : new CliError((e as Error).message, EXIT.CONFIG_ERROR);
      });
    });
  program
    .command('integration-suite')
    .description(
      'write an integration suite from an API definition in the workspace or from a collection: one flow per resource (create it, read it back, update, see it listed, delete, see it gone; the id flows between steps) under tests/<api>/flows/, the login first, plus tests/<api>-integration.suite.yaml',
    )
    .argument('<source>', 'the API definition (specs/clinic.yaml) or a collection name or id')
    .option('--overwrite', 'replace test files that exist')
    .option(...WORKSPACE_OPTION)
    .option(...JSON_RESULT_OPTION)
    .action((source: string, o: { overwrite?: boolean; workspace?: string; json?: boolean }) => {
      return withWorkspace(o.workspace, (store) => {
        const spec = source.replace(/\\/g, '/');
        const col = /\.(ya?ml|json)$/i.test(spec) ? undefined : findCollection(store, source);
        if (!col && !/\.(ya?ml|json)$/i.test(spec)) throw new CliError(`No collection "${source}" and not an API definition file`, EXIT.CONFIG_ERROR);
        const r = writeFlows(store, col ? { collection: store.getCollection(col.id) } : { spec }, { overwrite: o.overwrite });
        if (o.json) return printJson({ written: r.written.map((f) => ({ path: f.path, tests: f.tests })), skipped: r.skipped, resources: r.resources, variables: r.variables });
        if (!r.written.length && !r.skipped.length) return console.log(yellow('No resource to make a flow of: the API needs a POST with a sibling GET/PUT/DELETE /{id} path.'));
        for (const f of r.written) console.log(green(`  ${f.path}`) + dim(`  ${f.tests} steps`));
        for (const s of r.skipped) console.log(yellow(`  ${s} exists: kept (--overwrite replaces it)`));
        console.log(dim(`Resources: ${r.resources.join(', ') || 'none'}. The environment must set ${r.variables.map((v) => `{{${v}}}`).join(', ')}.`));
        const suite = r.written.find((f) => f.path.endsWith('.suite.yaml'));
        if (suite) console.log(dim(`Review the bodies, then: testpion run --suite ${suite.path.replace(/^tests\//, '').replace(/\.suite\.yaml$/, '')} -e <environment>`));
      }).catch((e) => {
        throw e instanceof CliError ? e : new CliError((e as Error).message, EXIT.CONFIG_ERROR);
      });
    });
  program
    .command('tests-from-spec')
    .description("write a first test suite from an API definition in the workspace: a test file per tag under tests/<api>/ with each operation's example (documented status, OpenAPI contract, latency) and one invalid request that must get a 4xx, plus tests/<api>.suite.yaml")
    .argument('<spec>', 'the API definition in the workspace, e.g. specs/clinic.yaml')
    .option('--no-negative', 'leave out the invalid requests')
    .option('--include-delete', 'also test DELETE operations')
    .option('--overwrite', 'replace test files that exist')
    .option(...WORKSPACE_OPTION)
    .option(...JSON_RESULT_OPTION)
    .action((spec: string, o: { negative: boolean; includeDelete?: boolean; overwrite?: boolean; workspace?: string; json?: boolean }) => {
      return withWorkspace(o.workspace, (store) => {
        const r = writeTestsFromSpec(store, spec.replace(/\\/g, '/'), { negative: o.negative, includeDelete: o.includeDelete, overwrite: o.overwrite });
        if (o.json) return printJson({ written: r.written.map((f) => ({ path: f.path, tests: f.tests })), skipped: r.skipped });
        for (const f of r.written) console.log(green(`  ${f.path}`) + dim(`  ${f.tests} tests`));
        for (const s of r.skipped) console.log(yellow(`  ${s} exists: kept (--overwrite replaces it)`));
        if (r.written.length) console.log(dim(`Review the example values (ids, tokens), then: testpion run --suite ${r.written.at(-1)!.path.replace(/^tests\//, '').replace(/\.suite\.yaml$/, '')}`));
      }).catch((e) => {
        throw new CliError((e as Error).message, EXIT.CONFIG_ERROR);
      });
    });
}
