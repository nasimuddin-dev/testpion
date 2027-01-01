/**
 * A load test of a workspace as an Apache JMeter plan (planning/jmeter-gap-backlog.md, JM-607): what the CLI
 * (`testpion load --export-jmx`), the app (the Load view's Export as JMeter plan…) and the MCP tool (`load_test` with
 * `plan.exportJmx`) share around load/jmx-export.ts: the environment's values (secrets by name only), a collection's
 * requests as steps, the steps of flow files. Nothing is sent, and the requests are read as they are written: their
 * {{variables}} stay variables.
 */
import { existsSync } from 'node:fs';
import { ApsError } from '../errors.js';
import type { Collection, TestCase } from '../model/types.js';
import { collectionRequests } from '../runner/collection-run.js';
import { withFolderDefaults, withFolderValues } from '../runner/folder-defaults.js';
import { loadFlowSteps } from '../runner/flow-data-run.js';
import { testFileRef } from '../runner/flow-steps.js';
import type { WorkspaceStore } from '../storage/workspace.js';
import { isSecretRef } from '../vars/external-secrets.js';
import { jmxPlanOf, jmxStepsOfTests, loadPlanToJmx, type JmxExportResult, type JmxPlan, type JmxStep } from './jmx-export.js';
import type { LoadTestConfig } from './load.js';

type EnvironmentValues = { variables?: Array<{ key?: string; value?: unknown; enabled?: boolean; secret?: boolean }> } | undefined;

/** The values for a plan: the environment's, and over them those of the collection, as in a run. Secrets by name only (the plan reads them from a JMeter property). */
export function jmxVariablesOf(environment: EnvironmentValues, collection?: EnvironmentValues): { variables: Record<string, string>; secretVariables: string[] } {
  const variables: Record<string, string> = {};
  const secret = new Set<string>();
  for (const v of [...(environment?.variables ?? []), ...(collection?.variables ?? [])]) {
    if (v.enabled === false || !v.key) continue;
    delete variables[v.key];
    secret.delete(v.key);
    if (v.secret || isSecretRef(v.value)) secret.add(v.key);
    else variables[v.key] = String(v.value ?? '');
  }
  return { variables, secretVariables: [...secret] };
}

/** The requests of a collection (or of the folders and requests of `selection`) as steps: each with the headers and settings of the collection and the folders around it (its own win), their variables and the authorization it inherits. */
export function jmxStepsOfCollection(collection: Collection, selection?: string[]): JmxStep[] {
  const refs = collectionRequests(collection, selection);
  if (!refs.length) throw new ApsError('ValidationError', 'Nothing to export: the selection has no requests');
  return jmxStepsOfTests(
    refs.map((ref) => {
      const name = [...ref.path, ref.name].join(' / ');
      // (written into the request: a JMeter variable would hold for the whole plan; its secrets stay variables, by name)
      const own = ref.folders;
      const scripts = { ...(ref.node.preRequestScript ? { preRequestScript: ref.node.preRequestScript } : {}), ...(ref.node.testScript ? { testScript: ref.node.testScript } : {}) };
      if (ref.node.kind === 'graphql') {
        const g = withFolderDefaults(ref.node.request, collection, ref.folders);
        return withFolderValues({
          name,
          type: 'graphql',
          endpoint: g.endpoint,
          query: g.query,
          graphqlVariables: g.variables,
          operationName: g.operationName,
          headers: g.headers ?? [],
          auth: ref.auth ?? g.auth,
          ...scripts,
        } as unknown as TestCase, own);
      }
      return withFolderValues({
        name,
        type: 'http',
        request: { ...withFolderDefaults(ref.node.request, collection, ref.folders), auth: ref.auth ?? ref.node.request.auth },
        assertions: ref.node.kind === 'http' ? ref.node.assertions : undefined,
        ...scripts,
      } as unknown as TestCase, own);
    }),
  );
}

/** The steps of flow files of tests/, in the order given, each with its name and weight. */
export async function jmxFlowsOf(store: WorkspaceStore, files: Array<{ file: string; name?: string; weight?: number }>): Promise<Array<{ name: string; weight: number; tests: TestCase[] }>> {
  const flows = [];
  for (const s of files) {
    const rel = testFileRef(store, s.file);
    const abs = store.safePath(rel, store.path('tests'));
    if (!existsSync(abs)) throw new ApsError('ValidationError', `No such test file in tests/: ${s.file}`);
    flows.push({ name: s.name ?? rel.replace(/^.*\//, '').replace(/\.(ya?ml|json)$/i, ''), weight: s.weight ?? 1, tests: await loadFlowSteps(abs) });
  }
  return flows;
}

export interface LoadJmxInput {
  /** The load test as the engine has it, its requests as written (variables not resolved). A collection target may be empty when `collection` is given. */
  config: LoadTestConfig;
  /** A collection target: the collection and what of it is sent. */
  collection?: { collection: Collection; selection?: string[]; scripts?: boolean; warmUp?: boolean };
  name?: string;
  /** The environment whose values the plan gets as User Defined Variables (secrets by name only). */
  environment?: EnvironmentValues;
  /** The CSV file of the data feed, as the plan names it (relative to the .jmx file). */
  feedFile?: string;
  /** Write literal credentials as they are (default: each becomes a variable to set). */
  includeSecrets?: boolean;
}

/** A load test (a URL, a collection, a flow or several) as the text of a JMeter plan, with notes on what could not be carried. */
export async function loadTestToJmx(store: WorkspaceStore, input: LoadJmxInput): Promise<JmxExportResult> {
  const common = jmxVariablesOf(input.environment, input.collection?.collection);
  const cfg = input.config;
  const t = cfg.target;
  const feedFile = input.feedFile;
  let plan: JmxPlan;
  if (input.collection) {
    const col = input.collection.collection;
    const steps = jmxStepsOfCollection(col, input.collection.selection);
    if (input.collection.scripts || input.collection.warmUp)
      steps.push({
        unsupported: `The scripts of the collection (${input.collection.scripts ? 'for every user' : 'the warm-up run'}) do not run in JMeter: they are JavaScript; JMeter scripts are Groovy.`,
      });
    // the load settings as for any target: read from a plan of one request
    const load = jmxPlanOf({ ...cfg, target: { kind: 'http', request: { method: 'GET', url: '' } } }, { feedFile }).load;
    plan = { name: input.name ?? col.name, load, scenarios: [{ name: col.name, steps }], ...common };
  } else if (t.kind === 'flow') {
    const files = t.scenarios?.length ? t.scenarios : [{ file: t.file, name: t.name }];
    const flows = await jmxFlowsOf(store, files);
    plan = jmxPlanOf(cfg, { name: input.name ?? flows[0]!.name, flows, feedFile, ...common });
  } else {
    if (t.kind === 'http' && !t.request.url?.trim()) throw new ApsError('ValidationError', 'Nothing to export: the load test has no URL');
    if (t.kind === 'sequence' && !t.requests.length) throw new ApsError('ValidationError', 'Nothing to export: the load test has no requests');
    plan = jmxPlanOf(cfg, { name: input.name ?? 'Load test', feedFile, ...common });
  }
  return loadPlanToJmx(plan, { includeSecrets: !!input.includeSecrets });
}
