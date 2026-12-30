import { readdirSync } from 'node:fs';
import { lintOpenApi, OPENAPI_LINT_RULES, workspaceLintRules, type OpenApiLintSeverity } from '../../openapi/lint.js';
import { openApiOutline } from '../../openapi/outline.js';
import { createSpecFile, DESIGN_EDITS, editSpec, editSpecFile, newSpec, type DesignEdit } from '../../openapi/design.js';
import { fuzzCases, runFuzz } from '../../openapi/fuzz.js';
import { runStatefulFuzz } from '../../openapi/fuzz-stateful.js';
import type { EngineContext } from '../../engine.js';
import type { HttpRequestSpec } from '../../model/types.js';
import { ApsError } from '../../errors.js';
import { generateWorkspaceDataset } from '../../storage/dataset-files.js';
import { writeFuzzFindingTests, writeTestsFromSpec } from '../../openapi/tests-from-spec.js';
import { writeFlows } from '../../openapi/flows-from-spec.js';
import type { WorkspaceStore } from '../../storage/workspace.js';
import { findCollection } from '../../storage/env-edit.js';
import { str, type Tool } from '../tool.js';

/** MCP tools for API definitions (OpenAPI / Swagger) beyond the diff and coverage: the linter. */
export function openApiTools(d: { store: WorkspaceStore; readSpecRef(ref: string): Promise<string>; context?(environment?: string): EngineContext }): Tool[] {
  return [
    {
      name: 'generate_tests',
      write: true,
      description:
        "Write a first test suite from an API definition in the workspace (`spec`, e.g. specs/clinic.yaml): a test file per tag under tests/<api>/ with, per operation, its example request checked for the documented success status, the OpenAPI contract and latency, and one invalid request (a missing required field, a wrong type …) that must get a 4xx; plus tests/<api>.suite.yaml. Existing files are kept unless overwrite. Review the example values, then run_tests.",
      inputSchema: {
        type: 'object',
        properties: {
          spec: str('The API definition in the workspace'),
          negative: { type: 'boolean', description: 'Also an invalid request per operation (default true)' },
          includeDelete: { type: 'boolean', description: 'Also test DELETE operations' },
          overwrite: { type: 'boolean', description: 'Replace test files that exist' },
        },
        required: ['spec'],
      },
      run: (a) => {
        const r = writeTestsFromSpec(d.store, String(a.spec ?? ''), { negative: a.negative !== false, includeDelete: a.includeDelete === true, overwrite: a.overwrite === true });
        return { written: r.written.map((f) => ({ path: f.path, tests: f.tests })), skipped: r.skipped };
      },
    },
    {
      name: 'generate_flows',
      write: true,
      description:
        "Write an integration suite from an API definition in the workspace (`spec`) or from a collection (`collection`: name or id): one flow per resource under tests/<api>/flows/ — create it, read it back, update it, see it listed, delete it, see it gone — each step depending on the one before, the created id flowing between them, and the login operation first (saving {{accessToken}}); plus tests/<api>-integration.suite.yaml. Use generate_tests instead for one test per operation. The result names the environment variables the flows read (baseUrl, credentials): set them, review the example bodies, then run_tests with the suite.",
      inputSchema: {
        type: 'object',
        properties: {
          spec: str('The API definition in the workspace, e.g. specs/clinic.yaml'),
          collection: str('A collection name or id (its requests and saved examples describe the API)'),
          overwrite: { type: 'boolean', description: 'Replace test files that exist' },
        },
      },
      run: (a) => {
        const ref = a.collection !== undefined ? String(a.collection) : undefined;
        const col = ref ? findCollection(d.store, ref) : undefined;
        if (ref && !col) throw new ApsError('ValidationError', `No collection "${ref}"`, { suggestions: ['list_collections names them.'] });
        if (!col && !a.spec) throw new ApsError('ValidationError', 'Give spec (an API definition in specs/) or collection (a name or id)');
        const r = writeFlows(d.store, col ? { collection: d.store.getCollection(col.id) } : { spec: String(a.spec) }, { overwrite: a.overwrite === true });
        return { written: r.written.map((f) => ({ path: f.path, tests: f.tests })), skipped: r.skipped, resources: r.resources, variables: r.variables };
      },
    },
    {
      name: 'generate_dataset',
      write: true,
      description:
        "Generate test data into the workspace's datasets/ folder for data-driven runs (run_collection `data`, test files' `dataset`): `rows` rows from a JSON schema for one row (`schema`, an object or text), or from an API definition operation's request body (`spec` such as specs/clinic.yaml and `operation` such as \"POST /patients\" or an operationId). Each field is filled by its format, enum, range and name (emails, names, cities, prices, dates, UUIDs). Returns the path, the columns and the first rows.",
      inputSchema: {
        type: 'object',
        properties: {
          name: str('Dataset name: datasets/<name>.csv'),
          rows: { type: 'number', description: 'How many rows (default 20, at most 10000)' },
          schema: { description: 'A JSON schema for one row (object or JSON/YAML text)' },
          spec: str('An API definition in the workspace (with operation)'),
          operation: str('With spec: "POST /patients" or an operationId'),
          format: { type: 'string', enum: ['csv', 'json'], description: 'Default csv' },
          overwrite: { type: 'boolean', description: 'Replace a dataset of the same name' },
        },
        required: ['name'],
      },
      run: (a) =>
        generateWorkspaceDataset(d.store, {
          name: String(a.name ?? ''),
          rows: Math.min(Number(a.rows) || 20, 10_000),
          schema: a.schema,
          spec: a.spec ? String(a.spec) : undefined,
          operation: a.operation ? String(a.operation) : undefined,
          format: a.format === 'json' ? 'json' : 'csv',
          overwrite: a.overwrite === true,
        }),
    },
    {
      name: 'api_fuzz',
      write: true,
      description:
        "Fuzz an API from its OpenAPI document: per operation, the valid example, then requests that each break one schema rule (required field missing, wrong type, value outside enum, range or format, body not JSON, wrong-type parameter). Reports 5xx, invalid input accepted, undocumented statuses, operations not authorized. Real requests that may change data: local or private hosts only, no DELETE unless includeDelete. {{variables}} (tokens, {{baseUrl}}) resolve from `environment`; production environments are refused. stateful: CRUD runs (needs includeDelete).",
      inputSchema: {
        type: 'object',
        properties: {
          spec: str('OpenAPI document: link, workspace path or text'),
          baseUrl: str("The API's address (default: the environment's baseUrl, else the document's server)"),
          environment: str('Environment for {{variables}}'),
          operations: { type: 'array', items: { type: 'string' }, description: 'Only these: "POST /patients" or operationIds' },
          includeDelete: { type: 'boolean', description: 'Also fuzz DELETE' },
          stateful: { type: 'boolean' },
          maxPerOperation: { type: 'number', description: 'Max requests per operation (default 25)' },
          saveTests: { type: 'boolean', description: 'Also write the findings as regression tests (tests/<api>/fuzz-findings.yaml); spec must be a workspace path' },
        },
        required: ['spec'],
      },
      run: async (a) => {
        const text = await d.readSpecRef(String(a.spec ?? ''));
        const environment = a.environment ? String(a.environment) : undefined;
        if (environment && d.store.getEnvironment(environment)?.isProduction) throw new ApsError('ConfigurationError', `${environment} is a production environment: fuzzing is not run there`);
        const ctx = d.context?.(environment);
        try {
          const resolve = ctx ? (r: HttpRequestSpec) => ctx.vars.resolveDeep(r) : undefined;
          const envBase = ctx ? ctx.vars.resolve('{{baseUrl}}') : undefined;
          const baseUrl = a.baseUrl ? String(a.baseUrl) : envBase && !envBase.includes('{{') ? envBase : undefined;
          if (a.stateful === true) {
            // a sequence changes and deletes what it created: the same opt-in as DELETE in the single requests
            if (a.includeDelete !== true) throw new ApsError('ValidationError', 'A stateful run changes and deletes the resources it creates: pass includeDelete: true to allow it');
            const r = await runStatefulFuzz(text, { baseUrl, operations: Array.isArray(a.operations) ? a.operations.map(String) : undefined, resolve });
            // what an answer said may hold a secret of the environment
            for (const s of r.sequences) for (const x of s.steps) if (x.bodyPreview) x.bodyPreview = ctx ? ctx.redactor.redactString(x.bodyPreview) : x.bodyPreview;
            return { stateful: true, ...r };
          }
          const { cases } = fuzzCases(text, {
            baseUrl,
            operations: Array.isArray(a.operations) ? a.operations.map(String) : undefined,
            includeDelete: a.includeDelete === true,
            maxPerOperation: Math.min(Number(a.maxPerOperation) || 25, 50),
          });
          const report = await runFuzz(text, cases, { resolve, concurrency: 4 });
          const ref = String(a.spec);
          const saved = a.saveTests === true && /\.(ya?ml|json)$/i.test(ref) && !/^https?:/i.test(ref) ? writeFuzzFindingTests(d.store, ref, report, { baseUrl }) : undefined;
          // the findings first; the requests that went as expected only counted
          return {
            ...report,
            ...(saved ? { savedTests: saved } : {}),
            results: report.results
              .filter((r) => r.verdict !== 'ok' && r.verdict !== 'not-judged')
              .map((r) => ({
                operation: r.case.operation,
                case: r.case.name,
                verdict: r.verdict,
                status: r.status,
                message: r.message,
                bodyPreview: ctx ? ctx.redactor.redactString(r.bodyPreview ?? '') : r.bodyPreview,
              })),
          };
        } finally {
          await ctx?.dispose();
        }
      },
    },
    {
      name: 'openapi_outline',
      description:
        'Read an OpenAPI 3 / Swagger 2 document as its docs: operations by tag with parameters, the request body and each response (schemas as short type outlines), security, and the request an import would make. Narrow it with `tag` or `operationId`. `spec`: a link, a workspace path (specs/pets.yaml) or the text.',
      inputSchema: {
        type: 'object',
        properties: { spec: str('OpenAPI document: link, workspace path or text'), tag: str('Only this tag'), operationId: str('Only this operation') },
        required: ['spec'],
      },
      run: async (a) => {
        const o = openApiOutline(await d.readSpecRef(String(a.spec ?? '')));
        const tags = o.tags
          .filter((t) => !a.tag || t.name.toLowerCase() === String(a.tag).toLowerCase())
          .map((t) => ({ ...t, operations: t.operations.filter((op) => !a.operationId || op.operationId === String(a.operationId)) }))
          .filter((t) => t.operations.length);
        return { ...o, tags };
      },
    },
    {
      name: 'openapi_edit',
      write: true,
      description:
        'Design an API definition: make `edits` in its text (comments and order kept), all or none; QUERY and own methods need openapi 3.2. `new`: a title, for a new definition. Operations: { op: add-operation, method, path, summary }, set-operation { method, path, set: { summary, tag, deprecated } }, move-operation { to: { path } }, set-parameter { method, path, name, in, set: { type, required } }, set-body { set: { type } }, set-response { status, set: { type } }. Schemas: set-schema { name }, set-property { schema, name, set: { type, required, enum } }. A type: string, uuid …, a schema name; [] for a list.',
      inputSchema: {
        type: 'object',
        properties: { spec: str('specs/x.yaml'), new: str('Title of a new one'), edits: { type: 'array', items: { type: 'object', properties: { op: { type: 'string', enum: [...DESIGN_EDITS] } }, required: ['op'] } } },
        required: ['edits'],
      },
      run: (a) => {
        const edits = (Array.isArray(a.edits) ? a.edits : []) as DesignEdit[];
        if (!a.new && !a.spec) throw new ApsError('ValidationError', 'Give spec (specs/x.yaml), or new (the title of a new definition)');
        if (a.new) editSpec(newSpec(String(a.new)), edits);
        const r = editSpecFile(d.store, a.new ? createSpecFile(d.store, String(a.new)) : String(a.spec), edits);
        return { path: r.path, edits: edits.length, lint: lintOpenApi(r.text, { minSeverity: 'warning', ruleset: workspaceLintRules(d.store.root) }).problems.slice(0, 20) };
      },
    },
    {
      name: 'openapi_lint',
      description:
        "Lint an OpenAPI 3 / Swagger 2 document: errors that break tools and clients ($refs to nothing, undeclared path parameters, duplicate operationIds, operations without responses …) and warnings / notes that make an API hard to use (examples that don't match their schema, no success response, missing summaries, unused components …). Problems carry rule, line, column. `spec`: a link, a workspace path or the text; left out, every document in specs/.",
      inputSchema: {
        type: 'object',
        properties: {
          spec: str('OpenAPI document: link, workspace path or text (default: every document in specs/)'),
          disable: { type: 'array', items: { type: 'string' }, description: 'Rule ids to leave out (each problem names its `rule`)' },
          severity: { type: 'string', enum: ['error', 'warning', 'info'], description: 'Only this level and worse (default info: everything)' },
        },
      },
      run: async (a) => {
        const opts = {
          disable: Array.isArray(a.disable) ? a.disable.map(String) : undefined,
          minSeverity: (['error', 'warning', 'info'].includes(String(a.severity)) ? a.severity : 'info') as OpenApiLintSeverity,
          ruleset: workspaceLintRules(d.store.root),
        };
        if (a.spec) return lintOpenApi(await d.readSpecRef(String(a.spec)), opts);
        let files: string[] = [];
        try {
          files = readdirSync(d.store.safePath('specs')).filter((f) => /\.(ya?ml|json)$/i.test(f));
        } catch {
          /* no specs/ folder */
        }
        if (!files.length) return { documents: [], note: 'No API definitions in specs/: pass spec (a link, a workspace path or the text), or import_definition first.' };
        return { documents: await Promise.all(files.map(async (f) => ({ file: `specs/${f}`, ...lintOpenApi(await d.readSpecRef(`specs/${f}`), opts) }))), rules: OPENAPI_LINT_RULES };
      },
    },
  ];
}
