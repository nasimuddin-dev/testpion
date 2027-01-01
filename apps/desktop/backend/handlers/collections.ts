/** RPC handlers: Collections (requests, folders, examples, import/export) and their mock servers. */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { isDeviceFileName, copyFolderEntry, moveFolderEntry, atomicWriteAsync, writeOwned, renameOwned, copyOwned, ApsError, dbKindOf, redactDbUrl, isSqliteDataset, collectionVariableFlow, listWorkspaceDatasets, appendDatasetRow, readDataset, readWorkspaceDataset, removeItem, sqliteTables, bruFilesToBrunoExport, collectionToBru, importIntoWorkspace, diffDefinitions, lintOpenApi, workspaceLintRules, openApiOutline, asyncApiOutline, workspaceApiCoverage, apiCoverageMarkdown, collectionSecurityFindings, requestCheckStrength, definedVariableNames, listSpecs, findBodySchema, readSpecRef, type SpecRef, collectionToOpenApiText, collectionToHttpFile, collectionToPact, collectionToTestCode, isTestCodeFormat, type TestCodeFormat, collectionToAsyncApi, exportCollectionPackage, writeZip, generateWorkspaceDataset, replaceInCollection, moveCollectionVariablesToEnvironments, tidyCollection, applyTidy, type ReplaceField, writeTestsFromSpec, writeFlows, exampleFromResponse, startMockServer, parseMockFaults, collectionMarkdown, collectionHtml, exportPostmanCollection, withRequestExamples, type SavedExample, convertCollectionScripts, importRequestSnippet, isRequestSnippet, type Collection, collectionSavedItems, collectionFolders, callFolderPath, duplicateCollection, shortId, collectionTreeOf, replaceSpecWithImported, collectionOwners, sharedSpecSource, specFileToRead, sharedDataSource, sharedDataFile, createSpecFile, editSpec, specDesign, type DesignEdit } from '@testpion/core';
import type { Backend, Handlers, CollectionRunParams } from '../backend.js';
import { countDatasetRecords, datasetFormatOfName } from '@testpion/shared';
import { recordIncoming } from './debugger.js';
import { saveText } from './save-text.js';

/** An API definition's workspace path: a JSON or YAML file directly in specs/. */
// an OpenAPI definition in specs/, or an AsyncAPI one its import keeps in specs/asyncapi/
const SPEC_PATH = /^specs\/(asyncapi\/)?[^/\\]+\.(json|ya?ml)$/i;

export function collectionsHandlers(be: Backend): Handlers {
  /** The file of an API definition to read: one in specs/, or one a shared folder gives (read-only); anything else is refused. */
  const specToRead = (path: string | undefined): string => {
    const p = String(path ?? '');
    if (SPEC_PATH.test(p) || sharedSpecSource(be.ws, p)) return specFileToRead(be.ws, p);
    throw new ApsError('ValidationError', `Not an API definition in specs/: ${p}`);
  };
  /** A dataset's file from its name under datasets/ (datasets/users.csv or users.csv), inside that folder only: what is written. */
  const datasetFile = (name: string) => {
    const clean = String(name ?? '')
      .trim()
      .replace(/^datasets[\\/]/, '');
    if (!clean) throw new ApsError('ValidationError', 'A dataset name is needed');
    // one a shared folder gives (../platform-shared/datasets/x.csv) is changed where it lives
    const from = sharedDataSource(be.ws, clean);
    if (from) throw new ApsError('ValidationError', `${clean.replace(/^.*\//, '')} is shared from ${from}: change it there`, { suggestions: [`Open the workspace in ${from} to change it.`] });
    if (clean.startsWith('../')) throw new ApsError('ValidationError', `No dataset ${clean}`);
    return be.ws.safePath(clean, be.ws.path('datasets'));
  };
  /** A dataset's file to read: one of datasets/, or one a shared folder gives (read-only). */
  const datasetToRead = (name: string) => {
    const clean = String(name ?? '').trim();
    return (clean.startsWith('../') && sharedDataFile(be.ws, clean)) || datasetFile(clean);
  };
  const datasetName = (file: string) => relative(be.ws.path('datasets'), file).split(sep).join('/');
  /** A new file under datasets/ named `base.ext`; never an existing one: base-2.ext, base-3.ext … */
  const newDatasetPath = (base: string, ext: string) => {
    const dir = be.ws.path('datasets');
    mkdirSync(dir, { recursive: true });
    let dest = join(dir, `${base}.${ext}`);
    for (let i = 2; existsSync(dest); i++) dest = join(dir, `${base}-${i}.${ext}`);
    return dest;
  };
  /** Each dataset's record count while the file is unchanged (by time and size): the explorer lists them after every change. */
  const counted = new Map<string, { at: string; rows?: number }>();
  const recordsOf = (d: { path: string; size: number; modified: string }): number | undefined => {
    const fmt = datasetFormatOfName(d.path);
    if (!fmt || d.size > 5 * 1024 * 1024) return undefined;
    const at = `${d.modified}|${d.size}`;
    const hit = counted.get(d.path);
    if (hit?.at === at) return hit.rows;
    let rows: number | undefined;
    try {
      rows = countDatasetRecords(readFileSync(join(be.ws.root, d.path), 'utf8'), fmt);
    } catch {
      /* unreadable: no count */
    }
    counted.set(d.path, { at, rows });
    return rows;
  };
  return {
    'col.list': () => be.ws.listCollections({ etag: true }),
    /** The owners of each collection from CODEOWNERS, by id (none without a CODEOWNERS): the tree's team tag and its @team filter. */
    'col.owners': () => collectionOwners(be.ws, be.ws.listCollections().map((c) => c.id)),
    /** Every collection as a tree (ids, names, methods, folders; no bodies, headers or scripts): what the explorer lists. */
    'col.tree': ({ ids }: { ids?: string[] } = {}) =>
      ids
        ? ids.map((id) => {
            try {
              return collectionTreeOf(be.ws.getCollection(id));
            } catch {
              return undefined; // gone (deleted, renamed on disk): the window then reads the whole list
            }
          })
        : be.ws.listCollections().map(collectionTreeOf),
    /** One collection (a view that needs one does not read them all). */
    'col.get': ({ id }: { id: string }) => be.ws.getCollection(id, { etag: true }),
    /** Several whole collections in one call (the window's list of them), undefined for one that is gone. */
    'col.getMany': ({ ids }: { ids: string[] }) =>
      ids.map((id) => {
        try {
          return be.ws.getCollection(id, { etag: true });
        } catch {
          return undefined;
        }
      }),
    'col.save': async ({ expectedVersion, ...c }: Collection & { expectedVersion?: number }) => {
      // a tree (col.tree) saved as a collection would drop every body and script: never
      if ((c as { slim?: boolean }).slim) throw new ApsError('ValidationError', 'That is the outline of the collection, not the collection: read it (col.get) before saving it');
      const r = await be.ws.saveCollectionAsync(c, { expectedVersion });
      be.refreshMock(c.id);
      return r;
    },

    'mock.start': async ({ collectionId, port, delayMs, fallbackUrl, stateful, faults }: { collectionId: string; port?: number; delayMs?: number; fallbackUrl?: string; stateful?: boolean; /** { errorRate, errorStatus, dropRate, jitterMs, rateLimit, failFirst }: a bad day on purpose. */ faults?: Record<string, unknown> }) => {
      const bad = parseMockFaults(faults);
      await be.mocks.get(collectionId)?.close();
      be.mocks.delete(collectionId);
      const c = be.ws.getCollection(collectionId);
      if (fallbackUrl && !/^https?:\/\/.+/i.test(fallbackUrl.trim())) throw new ApsError('ValidationError', 'The fallback must be an http(s) URL');
      const m = await startMockServer(c, { port: port ?? 0, delayMs, fallbackUrl: fallbackUrl?.trim() || undefined, stateful: stateful === true, faults: bad, onRequest: (e) => (be.host.emit('mock.request', { collectionId, method: e.method, path: e.path, status: e.status, example: e.example, request: e.request, requestId: e.requestId, forwarded: e.forwarded, early: e.early, ms: e.ms, time: new Date().toISOString() }), recordIncoming(be, { collectionId, server: c.name, base: be.mocks.get(collectionId)?.url, method: e.method, path: e.path, status: e.status, example: e.example, forwarded: e.forwarded, query: e.query, headers: e.headers, body: e.body, responseHeaders: e.responseHeaders, responseBody: e.responseBody, ms: e.ms })) });
      be.mocks.set(collectionId, m);
      be.logger.info(`Mock server for ${c.name} listening on ${m.url}`, { routes: m.routes.length });
      return be.mockInfo(collectionId);
    },
    /** What a stateful mock keeps (what was created and changed), per resource. */
    'mock.state': ({ collectionId }: { collectionId: string }) => be.mocks.get(collectionId)?.state?.snapshot() ?? {},
    'mock.resetState': ({ collectionId }: { collectionId: string }) => (be.mocks.get(collectionId)?.state?.reset(), { reset: !!be.mocks.get(collectionId)?.state }),
    'mock.stop': async ({ collectionId }: { collectionId: string }) => {
      await be.mocks.get(collectionId)?.close();
      be.mocks.delete(collectionId);
    },
    'mock.status': ({ collectionId }: { collectionId: string }) => be.mockInfo(collectionId),
    /** Copy a collection with its folders, requests, gRPC calls and connections (new ids throughout). */
    'col.duplicate': ({ id }: { id: string }) => duplicateCollection(be.ws, id, () => shortId('n-')),
    /** Delete a collection to Recently deleted (the kind's `ops` facet; its mock server stops first). */
    'col.delete': ({ id }: { id: string }) => {
      void be.mocks.get(id)?.close();
      be.mocks.delete(id);
      const servers = be.ws.getMcpServers().filter((s) => s.collectionId === id);
      const removed = removeItem(be.ws, { kind: 'collection', collectionId: id });
      // its MCP servers went with it: nothing of them stays connected
      for (const s of servers) void be.handlers['mcp.disconnect']!({ serverId: s.id });
      return removed;
    },
    /** Save a response as an example of a saved request (sensitive headers and values are masked). */
    'col.addExample': async (p: { collectionId: string; requestId: string; name: string; environment?: string; response: Parameters<typeof exampleFromResponse>[0]; request?: SavedExample['request'] }) => {
      const ctx = be.context({ environment: p.environment, collectionId: p.collectionId });
      const example = exampleFromResponse(p.response, { name: p.name, redactor: ctx.redactor, request: p.request });
      const c = withRequestExamples(be.ws.getCollection(p.collectionId), p.requestId, (list) => [...list, example]);
      await be.ws.saveCollectionAsync(c);
      be.refreshMock(p.collectionId);
      return example;
    },
    /** Markdown documentation of a collection (the given draft, or the saved one), with secrets masked. */
    'col.docs': ({ id, collection, environment }: { id?: string; collection?: Collection; environment?: string }) => {
      const c = collection ?? be.ws.getCollection(id!);
      const ctx = be.context({ environment, collectionId: collection ? undefined : c.id });
      try {
        return collectionMarkdown(c, { redactor: ctx.redactor });
      } finally {
        void ctx.dispose();
      }
    },
    /** The documentation as a self-contained HTML page (masked like the Markdown); the window saves it through the shared output control. */
    'col.docsHtml': async ({ id, collection, environment }: { id?: string; collection?: Collection; environment?: string }) => {
      const c = collection ?? be.ws.getCollection(id!);
      const ctx = be.context({ environment, collectionId: collection ? undefined : c.id });
      try {
        return collectionHtml(c, { redactor: ctx.redactor });
      } finally {
        await ctx.dispose();
      }
    },
    /** Replace a saved request's examples (rename, edit, delete). */
    'col.setExamples': async (p: { collectionId: string; requestId: string; examples: SavedExample[] }) => {
      await be.ws.saveCollectionAsync(withRequestExamples(be.ws.getCollection(p.collectionId), p.requestId, () => p.examples));
      be.refreshMock(p.collectionId);
      return p.examples;
    },
    /** What piles up in a collection: duplicate requests, typed-in hosts, empty folders, unused variables. */
    'col.tidy': ({ collectionId }: { collectionId: string }) => tidyCollection(be.ws.getCollection(collectionId)),
    /** Remove duplicate copies, empty folders and / or unused variables. */
    'col.tidyApply': async (p: { collectionId: string; removeDuplicates?: boolean; removeEmptyFolders?: boolean; removeUnusedVariables?: boolean; useCollectionAuth?: boolean }) => {
      const r = applyTidy(be.ws.getCollection(p.collectionId), p);
      if (r.removed) await be.ws.saveCollectionAsync(r.collection);
      return { removed: r.removed };
    },
    /** Move collection variables into environments (each can then set its own value); `dryRun` only says what would happen. */
    'vars.moveToEnvironments': (p: { collectionId: string; keys?: string[]; environments: string[]; dryRun?: boolean }) => moveCollectionVariablesToEnvironments(be.ws, { ...p, secrets: be.secrets }),
    /** Find and replace across a collection's requests: the changes (preview), or saved with `apply`. */
    'col.replace': async (p: { collectionId: string; find: string; replace: string; regex?: boolean; caseSensitive?: boolean; fields?: ReplaceField[]; folderId?: string; apply?: boolean }) => {
      const c = be.ws.getCollection(p.collectionId);
      const r = replaceInCollection(c, p);
      if (p.apply && r.matches.length) await be.ws.saveCollectionAsync(r.collection);
      const red = (v: string) => be.logger.redactor.redactString(v);
      return { count: r.matches.length, applied: !!p.apply && r.matches.length > 0, matches: r.matches.slice(0, 500).map((m) => ({ ...m, before: red(m.before).slice(0, 400), after: red(m.after).slice(0, 400) })) };
    },
    /** Rewrite a collection's scripts between tp.* and pm.*; `dryRun` only counts. */
    'col.convertScripts': async ({ collectionId, to, dryRun }: { collectionId: string; to: 'tp' | 'pm'; dryRun?: boolean }) => {
      const c = be.ws.getCollection(collectionId);
      const r = convertCollectionScripts(c, to === 'tp' ? 'pm' : 'tp', to);
      if (!dryRun && r.changed) await be.ws.saveCollectionAsync(r.collection);
      return { changed: r.changed, replacements: r.replacements, skipped: r.skipped, collection: dryRun ? r.collection : undefined };
    },
    /** Import a file's text. Postman / Insomnia scripts become `tp.*` unless `keepPm` (the result's `scripts` says how many, and which were left). */
    'col.import': ({ text, fileName, keepPm }: { text: string; fileName?: string; keepPm?: boolean }) => {
      // ".env.staging" / "staging.env" → "staging"; a bare ".env" keeps the default name
      const envName = fileName ? fileName.replace(/^\.env\.?/, '').replace(/\.env$/, '') || undefined : undefined;
      if (isRequestSnippet(text)) {
        // a copied cURL / fetch / PowerShell request goes into the "Imported" collection; secrets become {{variables}}
        const r = importRequestSnippet(be.ws.listCollections().filter((c) => !c.problem), text, be.logger.redactor);
        const saved = be.ws.saveCollection(r.collection);
        return { format: r.format, collection: saved.name, collectionId: saved.id, request: r.node.name, placeholders: r.placeholders };
      }
      // an OpenAPI document is kept in specs/ and its requests get an openapi contract check
      // .env imports: secret-looking values go to the OS secret store, never into workspace files
      const r = importIntoWorkspace(be.ws, text, { name: envName, secrets: be.secrets, scripts: keepPm ? 'keep' : 'tp' });
      return { format: r.format, collection: r.collection?.name, environment: r.environments?.map((e) => e.name).join(', ') || r.environment?.name, specPath: r.specPath, specKeptBoth: r.specKeptBoth, collectionId: r.collection?.id, contractChecks: r.contractChecks, scriptWarnings: r.scriptWarnings, savedItems: r.savedItems, notes: r.notes, scripts: r.scripts, flows: r.flows?.map((f) => f.path), loadTests: r.loadTests?.map((l) => l.name) };
    },
    // record.* (the reverse proxy, a capture mode of the HTTP Debugger): handlers/debugger-reverse.ts
    /** Security findings in a collection's request definitions (typed-in secrets, secrets in URLs, plain http …). */
    'col.securityLint': ({ id, environment }: { id: string; environment?: string }) => {
      const c = be.ws.getCollection(id);
      // variables the requests use that the environment, collection, workspace and globals don't define
      const ctx = be.context({ environment, collectionId: id });
      try {
        return collectionSecurityFindings(be.ws, c, ctx, be.settings.redactFields);
      } finally {
        void ctx.dispose();
      }
    },
    /** Would the checks notice a broken answer? The request as it is being edited, on the answer it got; nothing is sent. */
    'col.checkStrength': async (p: { collectionId?: string; requestId?: string; environment?: string } & Omit<Parameters<typeof requestCheckStrength>[0], 'collection'>) => {
      const ctx = be.context({ environment: p.environment, collectionId: p.collectionId });
      try {
        return await requestCheckStrength({ ...p, collection: p.collectionId ? be.ws.getCollection(p.collectionId) : undefined }, { vars: ctx.vars, readFile: ctx.services.readFile });
      } finally {
        await ctx.dispose();
      }
    },
    /** OpenAPI documents kept in the workspace (specs/), for comparing versions. */
    // the API definitions list shows AsyncAPI documents too; coverage, diff and the data generator take OpenAPI only
    // then those a shared folder gives (../platform-shared/specs/x.yaml: workspace.json `shared`), read-only
    'openapi.specs': ({ includeAsync }: { includeAsync?: boolean } = {}) => listSpecs(be.ws, { includeAsync, includeShared: true }),
    /** EX-G3 "Replace instead" after an import kept both: the new document takes the old one's name, the old one goes to Recently deleted. */
    'openapi.replaceSpec': ({ kept, original, collectionId }: { kept: string; original: string; collectionId?: string }) => replaceSpecWithImported(be.ws, { kept, original, collectionId }),
    /** An AsyncAPI document as its readers see it: servers, channels, what the application does, messages. */
    'asyncapi.outline': ({ path, text }: { path?: string; text?: string }) => {
      return asyncApiOutline(text ?? readFileSync(specToRead(path), 'utf8'));
    },
    /**
     * The JSON Schema a request's body should follow, from the operation it maps to in one of the workspace's API
     * definitions (specs/): the body editor completes and checks against it. {{variables}} in the URL resolve first.
     */
    'openapi.bodySchema': ({ method, url, environment }: { method: string; url: string; environment?: string }) => {
      if (!url) return null;
      const ctx = be.context({ environment });
      try {
        return findBodySchema(be.ws, method, ctx.vars.resolve(url));
      } finally {
        void ctx.dispose();
      }
    },
    /** The text of an OpenAPI document kept in the workspace (specs/), for its editor tab. */
    'openapi.spec.get': ({ path }: { path: string }) => {
      const shared = sharedSpecSource(be.ws, path);
      return { path, text: readFileSync(specToRead(path), 'utf8'), ...(shared ? { shared } : {}) };
    },
    /** Save an OpenAPI document edited in its tab (only files in specs/). */
    'openapi.spec.save': async ({ path, text }: { path: string; text: string }) => {
      const shared = sharedSpecSource(be.ws, path);
      if (shared) throw new ApsError('ValidationError', `${path.replace(/^.*\//, '')} is shared from ${shared}: change it there`, { suggestions: [`Open the workspace in ${shared} to change it.`] });
      if (!SPEC_PATH.test(path)) throw new ApsError('ValidationError', `Not an API definition in specs/: ${path}`);
      await atomicWriteAsync(be.ws.safePath(path), text);
      return { path };
    },
    /** An OpenAPI 3 document as fields for the designer (Design tab), after `edits` when there are some; the text comes back with them. Nothing is saved. */
    'openapi.design': ({ text, edits }: { text: string; edits?: DesignEdit[] }) => {
      const next = edits?.length ? editSpec(text, edits) : text;
      return { design: specDesign(next), ...(edits?.length ? { text: next } : {}) };
    },
    /** A new API definition in specs/, named after its title. */
    'openapi.spec.create': ({ title }: { title: string }) => ({ path: createSpecFile(be.ws, title) }),
    /** An OpenAPI document as a reader sees it: operations by tag, parameters, bodies, responses, a request per operation. */
    'openapi.outline': ({ path, text }: { path?: string; text?: string }) => {
      return openApiOutline(text ?? readFileSync(specToRead(path), 'utf8'));
    },
    /** A first test suite from an API definition: tests/<api>/<tag>.yaml and tests/<api>.suite.yaml (existing files kept). */
    'openapi.generateTests': ({ path, negative, overwrite }: { path: string; negative?: boolean; overwrite?: boolean }) => {
      specToRead(path);
      const r = writeTestsFromSpec(be.ws, path, { negative, overwrite }); // its data.changed names the files (own-writes.ts)
      return { written: r.written.map((f) => ({ path: f.path, tests: f.tests })), skipped: r.skipped };
    },
    /** An integration suite (a flow per resource) from a definition in specs/ or from a collection: tests/<api>/flows/*.yaml and tests/<api>-integration.suite.yaml. */
    'openapi.generateFlows': ({ path, collectionId, overwrite }: { path?: string; collectionId?: string; overwrite?: boolean }) => {
      if (!collectionId) specToRead(path);
      const r = writeFlows(be.ws, collectionId ? { collection: be.ws.getCollection(collectionId) } : { spec: path! }, { overwrite }); // its data.changed names the files
      return { written: r.written.map((f) => ({ path: f.path, tests: f.tests })), skipped: r.skipped, resources: r.resources, variables: r.variables };
    },
    /** Lint problems of an OpenAPI document (the text being edited, or a document in specs/), with their places. */
    'openapi.lint': ({ path, text, disable }: { path?: string; text?: string; disable?: string[] }) => {
      return lintOpenApi(text ?? readFileSync(specToRead(path), 'utf8'), { disable, ruleset: workspaceLintRules(be.ws.root) });
    },
    /** Breaking and other changes between two OpenAPI versions; each side is a workspace path, a link or the text. */
    'openapi.diff': async ({ old, new: next }: { old: SpecRef; new: SpecRef }) => diffDefinitions(await readSpecRef(be.ws, old), await readSpecRef(be.ws, next), { old: old?.path ?? old?.url, new: next?.path ?? next?.url }),
    /** API coverage of an OpenAPI document by test runs (default: the latest) and optionally the request history. */
    'openapi.coverage': async (p: { spec: SpecRef; runs?: string[]; history?: number; baseUrl?: string; excludeDeprecated?: boolean }) => {
      const text = await readSpecRef(be.ws, p.spec ?? {});
      if (!text.trim()) throw new ApsError('ValidationError', 'Choose an OpenAPI document');
      const { report, sources } = await workspaceApiCoverage(be.ws, text, {
        runs: p.runs?.length ? p.runs : undefined,
        history: p.history && p.history > 0 ? Math.min(p.history, 10_000) : undefined,
        baseUrl: p.baseUrl?.trim() || undefined,
        excludeDeprecated: p.excludeDeprecated,
      });
      return { report, sources, markdown: apiCoverageMarkdown(report) };
    },
    /** A Bruno collection folder, as the picked files (path inside the folder + text): bruno.json and .bru files. */
    'col.importBrunoFolder': ({ name, files }: { name?: string; files: Array<{ path: string; text: string }> }) => {
      if (!files?.some((f) => f.path.endsWith('.bru'))) throw new ApsError('ValidationError', 'That folder has no .bru files', { suggestions: ['Choose the folder that holds bruno.json.'] });
      const exported = bruFilesToBrunoExport(files, files.some((f) => f.path === 'bruno.json') ? undefined : name);
      return be.handlers['col.import']!({ text: JSON.stringify(exported), fileName: name });
    },
    'col.run': (p: CollectionRunParams) => be.startCollectionRun(p),
    /** Run again only the requests that failed in a collection run (one iteration). */
    'col.rerunFailed': ({ runId, collectionId, environment }: { runId: string; collectionId: string; environment?: string }) => {
      const r = be.ws.failedTestIds(runId);
      if (!r.ids.length) throw new ApsError('ValidationError', 'Nothing failed in that run');
      const c = be.ws.getCollection(collectionId);
      return be.startCollectionRun({ collectionId, selection: r.ids, environment, name: `Failed requests of ${c.name}`, rerun: true });
    },
    /** Which requests set and use each variable of a collection, in run order, with likely mistakes flagged. */
    'col.variableFlow': ({ collectionId }: { collectionId: string }) => {
      return collectionVariableFlow(be.ws.getCollection(collectionId), definedVariableNames(be.ws, be.settings));
    },
    /** Data files in the workspace's datasets/ folder (for the Collection Runner and tests), newest first; `rows` for text files up to 5 MB (the sidebar's count). */
    'datasets.list': () => {
      // (then those a shared folder gives: ../platform-shared/datasets/x.csv, `shared` its name)
      const list = listWorkspaceDatasets(be.ws, { includeShared: true });
      // forget the files that are gone (another workspace, a delete)
      const now = new Set(list.map((d) => d.path));
      for (const k of counted.keys()) if (!now.has(k)) counted.delete(k);
      return list.map((d) => ({ path: join(be.ws.root, d.path), name: d.path.replace(/^datasets\//, ''), size: d.size, modified: d.modified, format: d.format, tables: d.tables, rows: recordsOf(d), ...(d.shared ? { shared: d.shared } : {}) }));
    },
    /** A dataset by its name under datasets/ (the tab): its text (CSV, JSON, JSONL, Markdown; up to 20 MB) and what it is. */
    'datasets.open': ({ name }: { name: string }) => {
      const file = datasetToRead(name);
      if (!existsSync(file)) throw new ApsError('ValidationError', `No dataset datasets/${name}`);
      const from = sharedDataSource(be.ws, String(name ?? '').trim());
      const named = from ? { name: String(name).trim(), shared: from } : { name: datasetName(file) };
      if (!datasetFormatOfName(file)) return { ...named, path: file, text: '', format: 'sqlite', size: statSync(file).size, binary: true };
      if (statSync(file).size > 20 * 1024 * 1024) throw new ApsError('ValidationError', 'The dataset is larger than 20 MB');
      return { ...named, path: file, text: readFileSync(file, 'utf8'), format: datasetFormatOfName(file), size: statSync(file).size, binary: false };
    },
    /** The first rows of a dataset with its columns (and their kinds of value) and its record count (the tab's preview). */
    'datasets.preview': ({ name, limit, query }: { name: string; limit?: number; query?: string }) => readWorkspaceDataset(be.ws, name, { limit: limit ?? 200, query }),
    /** Save a dataset's text (the tab's editor). */
    'datasets.write': async ({ name, text }: { name: string; text: string }) => {
      const file = datasetFile(name);
      if (!datasetFormatOfName(file)) throw new ApsError('ValidationError', 'Only CSV, JSON, JSONL and Markdown datasets are edited as text');
      if (text.length > 50 * 1024 * 1024) throw new ApsError('ValidationError', 'The dataset is larger than 50 MB');
      await atomicWriteAsync(file, text);
      be.host.emit('data.changed', { kind: 'datasets' });
      return { name: datasetName(file), path: file };
    },
    /** A new, empty dataset in datasets/ (a CSV starts with a header line); never overwrites: name-2.csv etc. */
    'datasets.create': ({ name, format }: { name: string; format: 'csv' | 'jsonl' }) => {
      const ext = format === 'csv' ? 'csv' : 'jsonl';
      const base = basename(name.trim()).replace(/\.(csv|jsonl)$/i, '').replace(/[^\w.-]+/g, '_').slice(0, 100) || 'data';
      const dest = newDatasetPath(base, ext);
      writeOwned(dest, format === 'csv' ? 'id,name\n' : '');
      be.host.emit('data.changed', { kind: 'datasets' });
      return { name: datasetName(dest), path: dest };
    },
    /** Rename a dataset (the extension is kept when the new name has none). */
    'datasets.rename': ({ name, to }: { name: string; to: string }) => {
      const file = datasetFile(name);
      if (!existsSync(file)) throw new ApsError('ValidationError', `No dataset datasets/${name}`);
      const clean = to.trim().replace(/[\\/]+/g, '/').replace(/^\/+|\/+$/g, '');
      if (!clean) throw new ApsError('ValidationError', 'A name is required');
      const ext = /\.[^./]+$/.exec(file)?.[0] ?? '';
      const dest = datasetFile(/\.[^./]+$/.test(clean) ? clean : clean + ext);
      if (dest === file) return { name: datasetName(file), path: file };
      if (existsSync(dest)) throw new ApsError('ValidationError', `datasets/${datasetName(dest)} exists already`);
      mkdirSync(dirname(dest), { recursive: true });
      renameOwned(file, dest);
      // its virtual folder goes with it (library/dataset-folders.json names datasets by their name)
      moveFolderEntry(be.ws, 'dataset-folders', datasetName(file), datasetName(dest));
      be.host.emit('data.changed', { kind: 'datasets' });
      return { name: datasetName(dest), path: dest };
    },
    /** A copy of a dataset beside it: name-copy.csv (name-copy-2.csv …). */
    'datasets.duplicate': ({ name }: { name: string }) => {
      // one a shared folder gives: a copy of this workspace's own, in datasets/ (people.csv, people-2.csv …), to change
      const shared = String(name ?? '').trim().startsWith('../') ? sharedDataFile(be.ws, String(name).trim()) : undefined;
      if (shared) {
        const m = /^(.*?)(\.[^.]+)?$/.exec(basename(shared))!;
        const dest = newDatasetPath(m[1]!, (m[2] ?? '.csv').slice(1));
        copyOwned(shared, dest);
        be.host.emit('data.changed', { kind: 'datasets' });
        return { name: datasetName(dest), path: dest };
      }
      const file = datasetFile(name);
      if (!existsSync(file)) throw new ApsError('ValidationError', `No dataset datasets/${name}`);
      const m = /^(.*?)(\.[^./]+)?$/.exec(file)!;
      let dest = `${m[1]}-copy${m[2] ?? ''}`;
      for (let i = 2; existsSync(dest); i++) dest = `${m[1]}-copy-${i}${m[2] ?? ''}`;
      copyOwned(file, dest);
      copyFolderEntry(be.ws, 'dataset-folders', datasetName(file), datasetName(dest));
      be.host.emit('data.changed', { kind: 'datasets' });
      return { name: datasetName(dest), path: dest };
    },
    /** Delete a dataset: it goes to the workspace's trash (Recently deleted) for 30 days, through the kind's `ops` facet. */
    'datasets.delete': ({ name }: { name: string }) => {
      const file = datasetFile(name);
      removeItem(be.ws, { kind: 'dataset', name: datasetName(file) });
      be.host.emit('data.changed', { kind: 'datasets' });
      return { name: datasetName(file) };
    },
    /** The text of a dataset file in the workspace's datasets/ folder (CSV, JSON, JSONL, Markdown; up to 20 MB). */
    'datasets.read': ({ path }: { path: string }) => {
      const root = be.ws.path('datasets');
      const file = be.ws.safePath(relative(root, path), root);
      if (!/\.(csv|tsv|json|jsonl|ndjson|md)$/i.test(file)) throw new ApsError('ValidationError', 'Only CSV, JSON, JSONL and Markdown datasets can be opened as text');
      if (statSync(file).size > 20 * 1024 * 1024) throw new ApsError('ValidationError', 'The dataset is larger than 20 MB');
      return { name: relative(root, file).split(sep).join('/'), text: readFileSync(file, 'utf8') };
    },
    /** Add a record to a JSONL dataset (made when missing): a Playground answer as an evaluation case. */
    'datasets.appendRow': async ({ name, row }: { name: string; row: Record<string, unknown> }) => {
      const out = await appendDatasetRow(be.ws, name, row);
      be.host.emit('data.changed', { kind: 'datasets' });
      return out;
    },
    /** Save rows (CSV text, e.g. a response's table) as datasets/<name>.csv; never overwrites: name-2.csv etc. */
    'datasets.saveCsv': ({ name, text }: { name: string; text: string }) => {
      if (text.length > 50 * 1024 * 1024) throw new ApsError('ValidationError', 'The data is larger than 50 MB');
      const base = basename(name).replace(/\.csv$/i, '').replace(/[^\w.-]+/g, '_').slice(0, 100) || 'data';
      const dest = newDatasetPath(base, 'csv');
      writeOwned(dest, text);
      be.host.emit('data.changed', { kind: 'datasets' });
      return { path: dest, name: datasetName(dest) };
    },
    /**
     * A data file uploaded from the browser (no native file picker): it is stored in the workspace's
     * datasets/uploads folder and previewed like a picked file.
     */
    'col.uploadDataFile': async ({ name, text }: { name: string; text: string }) => {
      if (text.length > 50 * 1024 * 1024) throw new ApsError('ValidationError', 'The data file is larger than 50 MB');
      const safe = basename(name).replace(/[^\w.-]+/g, '_').slice(0, 120) || 'data.csv';
      if (!/\.(csv|json|jsonl)$/i.test(safe)) throw new ApsError('ValidationError', 'Use a .csv, .json or .jsonl file');
      const dir = be.ws.path('datasets', 'uploads');
      mkdirSync(dir, { recursive: true });
      const dest = join(dir, safe);
      writeOwned(dest, text);
      return be.handlers['col.previewDataFile']!({ path: dest });
    },
    /** Pick a CSV/JSON data file for a collection run; returns a preview of its rows. */
    'col.pickDataFile': async () => {
      const f = await be.host.openDialog?.({ filters: [{ name: 'Data files', extensions: ['csv', 'json', 'jsonl', 'db', 'sqlite', 'sqlite3'] }] });
      return f ? be.handlers['col.previewDataFile']!({ path: f }) : null;
    },
    /** Generate test data into datasets/ from a JSON schema or an API definition operation's request body. */
    'datasets.generate': (p: { name: string; rows: number; schema?: string; spec?: string; operation?: string; format?: 'csv' | 'json'; overwrite?: boolean }) => {
      const out = generateWorkspaceDataset(be.ws, p);
      be.host.emit('data.changed', { kind: 'datasets' });
      return { ...out, file: be.ws.safePath(out.path) };
    },
    'col.previewDataFile': async ({ path, query, environment }: { path: string; query?: string; environment?: string }) => {
      // a PostgreSQL / MySQL database (a URL, {{variables}} allowed, or env:NAME): its tables, and the rows of the query
      if (dbKindOf(path) || /^env:\w+$/.test(path) || /^\{\{/.test(path.trim())) {
        const name = redactDbUrl(path);
        let tables: string[] = [];
        try {
          const kind = dbKindOf(path) ?? 'postgres';
          const list = kind === 'postgres' ? "SELECT table_name AS t FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1" : 'SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY 1';
          tables = (await be.readRunData(path, list, environment)).map((r) => String(r.t ?? r.T ?? r.TABLE_NAME ?? ''));
        } catch (e) {
          // a wrong URL or password is said once, here, rather than on every query
          if ((e as ApsError).kind === 'NetworkError' || !query) throw e;
        }
        if (!query) return { path, name, count: 0, columns: [], preview: [], tables, query: '' };
        const rows = await be.readRunData(path, query, environment);
        const columns = [...new Set(rows.slice(0, 50).flatMap((r) => Object.keys(r)))];
        return { path, name, count: rows.length, columns, preview: rows.slice(0, 20), tables, query };
      }
      // a SQLite database needs a query: start with its first table
      let tables: string[] | undefined;
      if (isSqliteDataset(path)) {
        tables = sqliteTables(path);
        const select = (t: string) => `SELECT * FROM "${t.replace(/"/g, '""')}"`;
        if (!query) {
          // the first table that has rows (else the first table)
          for (const t of tables) {
            const it = readDataset({ path, query: select(t), limit: 1 })[Symbol.asyncIterator]();
            if (!(await it.next()).done) {
              query = select(t);
              break;
            }
          }
          query ??= tables[0] ? select(tables[0]) : undefined;
        }
        if (!query) return { path, name: basename(path), count: 0, columns: [], preview: [], tables, query: '' };
      }
      const rows = await be.readRunData(path, query, environment);
      const columns = [...new Set(rows.slice(0, 50).flatMap((r) => Object.keys(r)))];
      return { path, name: basename(path), count: rows.length, columns, preview: rows.slice(0, 20), ...(tables ? { tables, query } : {}) };
    },
    /** Export a collection as TestPion JSON or a Postman v2.1 collection (`notes` lists what Postman can't hold). */
    'col.export': async ({ id, format = 'testpion', consumer, provider }: { id: string; consumer?: string; provider?: string; format?: TestCodeFormat | 'pact' | 'testpion' | 'postman' | 'openapi' | 'bruno' | 'http' | 'asyncapi' | 'postman-package' | 'bruno-package' }) => {
      const c = be.ws.getCollection(id);
      if (format === 'postman-package' || format === 'bruno-package') {
        // the collection for another tool WITH what it uses (environments, globals, API definitions, data files, .mcp.json), as one zip
        const pkg = exportCollectionPackage(be.ws, c.id, format === 'postman-package' ? 'postman' : 'bruno');
        const zip = writeZip(pkg.files.map((f) => ({ name: f.path, data: f.data })));
        const name = `${pkg.name}.${format === 'postman-package' ? 'postman' : 'bruno'}.zip`;
        const saved = await be.saveOrDownload(name, [{ name: 'Zip', extensions: ['zip'] }], (dest) => writeFileSync(dest, zip), () => zip, { type: 'application/zip' });
        return { ...saved, name, notes: pkg.notes };
      }
      if (format === 'bruno') {
        // a Bruno collection folder, with the workspace's environments (secret values never); written into a chosen folder
        const notes: string[] = [];
        const files = collectionToBru(c, be.ws.listEnvironments(), notes);
        const parent = await be.host.openDialog?.({ directory: true });
        if (!parent) {
          if (!be.host.openDialog) throw new ApsError('ValidationError', 'Exporting a Bruno folder needs the desktop app', { suggestions: ['Use testpion export "<collection>" --format bruno --out <folder>.'] });
          return { name: c.name, notes: [] as string[] };
        }
        // a folder name, never a path: a collection called ".." must not write outside the chosen folder
        const folderName = c.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/^\.+/, '').replace(/[. ]+$/, '').trim() || 'collection';
        const out = join(parent, isDeviceFileName(folderName) ? `${folderName}-collection` : folderName);
        for (const f of files) {
          const p = join(out, ...f.path.split('/'));
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, f.text);
        }
        return { path: out, name: c.name, notes };
      }
      if (format === 'asyncapi') {
        // the collection's connections as channels (AsyncAPI 3.0)
        const { text, notes } = collectionToAsyncApi(c, collectionSavedItems(be.ws, c.id)?.websocket ?? []);
        const name = `${c.name}.asyncapi.yaml`;
        return { ...(await saveText(be, name, [{ name: 'AsyncAPI', extensions: ['yaml', 'yml'] }], text, 'application/yaml')), name, notes };
      }
      if (format === 'http') {
        // one .http file for VS Code REST Client and the JetBrains HTTP Client
        const { text, notes } = collectionToHttpFile(c, collectionSavedItems(be.ws, c.id));
        const name = `${c.name}.http`;
        return { ...(await saveText(be, name, [{ name: 'HTTP requests', extensions: ['http', 'rest'] }], text, 'text/plain')), name, notes };
      }
      if (format === 'pact') {
        // what a consumer expects of this API, from the saved examples (a Pact file: `testpion test` runs it against the provider)
        const { text, notes } = collectionToPact(c, { consumer, provider });
        const name = `${consumer?.trim() || 'consumer'}-${provider?.trim() || c.name}.pact.json`;
        return { ...(await saveText(be, name, [{ name: 'Pact contract', extensions: ['json'] }], text, 'application/json')), name, notes };
      }
      if (isTestCodeFormat(format)) {
        // a test file of another tool: k6, Playwright or pytest
        const { text, notes, fileName } = collectionToTestCode(c, format);
        const type = fileName.slice(fileName.lastIndexOf('.') + 1);
        return { ...(await saveText(be, fileName, [{ name: 'Test file', extensions: [type] }], text, 'text/plain')), name: fileName, notes };
      }
      if (format === 'openapi') {
        // an OpenAPI 3.1 description of the collection's HTTP requests (YAML)
        const text = collectionToOpenApiText(c);
        const name = `${c.name}.openapi.yaml`;
        return { ...(await saveText(be, name, [{ name: 'OpenAPI', extensions: ['yaml', 'yml'] }], text, 'application/yaml')), name, notes: [] as string[] };
      }
      // a TestPion collection file carries its gRPC calls and connections too (Postman's format can't)
      // each call with its folder as a path of names too: another workspace may give the folders new ids on import
      const saved = collectionSavedItems(be.ws, c.id);
      const folders = collectionFolders(c);
      const savedItems = saved && (Object.fromEntries(Object.entries(saved).map(([k, list]) => [k, (list ?? []).map((i) => ({ ...i, folder: callFolderPath(c, i, folders)?.split(' / ').join('/') }))])) as typeof saved);
      const { collection, notes } =
        format === 'postman'
          ? exportPostmanCollection(c)
          : { collection: { ...c, ...(savedItems ? { savedItems } : {}) } as unknown as Record<string, unknown>, notes: [] as string[] };
      if (format === 'postman' && savedItems) notes.push(`${Object.values(savedItems).reduce((n, l) => n + (l?.length ?? 0), 0)} gRPC call(s) or connection(s) aren't in the Postman file (its format has no place for them); export in TestPion's format to keep them`);
      const servers = be.ws.getMcpServers().filter((s) => s.collectionId === c.id).length;
      if (servers) notes.push(`${servers} MCP server(s) aren't in a collection file; use Export with everything it uses to take them along`);
      const name = format === 'postman' ? `${c.name}.postman_collection.json` : `${c.name}.collection.json`;
      return { ...(await saveText(be, name, [{ name: 'Collection', extensions: ['json'] }], JSON.stringify(collection, null, 2), 'application/json')), name, notes };
    },
  };
}
