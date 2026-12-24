/**
 * What an item of any kind says, for "Ask AI about this…" (AI task `explain-item`). A stored item is read as an export
 * reads it (transfer/registry.ts): its own file or entry, with every secret value replaced. So a kind that can be exported
 * can be asked about, without code of its own here. The kinds that are no export (a trace, a saved capture) are read below.
 */
import { readFileSync, statSync } from 'node:fs';
import { kindOfPath, kindOfRef, type ItemRef } from '@testpion/shared';
import { ApsError } from '../errors.js';
import { SecretStripper } from '../storage/bundle-secrets.js';
import type { WorkspaceStore } from '../storage/workspace.js';
import { RAW_ROOT } from '../transfer/format.js';
import { adapter, bundleKindOf, normalizeId } from '../transfer/registry.js';
import { workspaceSectionOf } from '../transfer/workspace-section.js';

/** The most of a file that is read for a question (the task's own budget cuts further). */
const MAX_TEXT = 256 * 1024;
const MAX_CAPTURE = 64 * 1024 * 1024;

type Content = { label: string; context: Record<string, unknown> };

const gone = (what: string) => new ApsError('ConfigurationError', `${what} is not in this workspace (any more)`);

/** The item as text or JSON. A file of the workspace may be named by its path (`git-file`): what it is follows from the path. */
export function itemContent(store: WorkspaceStore, ref: ItemRef): Content | undefined {
  if (ref.kind === 'trace') {
    const t = store.loadTrace(ref.traceId);
    if (!t) throw gone('That trace');
    return { label: t.name, context: { kind: 'trace', item: t } };
  }
  if (ref.kind === 'capture') return capture(store, ref.name);
  if (ref.kind === 'environment' && ref.scope === 'workspace') {
    const w = store.workspace;
    return {
      label: w.name,
      context: {
        kind: 'workspace',
        name: w.name,
        variables: workspaceSectionOf(store, new SecretStripper())?.variables ?? [],
        environments: store.listEnvironments().map((e) => e.name),
        collections: store.listCollections().map((c) => c.name),
      },
    };
  }
  const byPath = ref.kind === 'git-file' ? kindOfPath(ref.path) : undefined;
  const kindId = byPath?.kind ?? kindOfRef(ref)?.id;
  // the traffic rules: one file that is no export of its own
  if (byPath?.kind === 'debugger-rules') {
    const rules = structured(readFileSync(store.safePath((ref as { path: string }).path), 'utf8'));
    return { label: 'Debugger rules', context: { kind: 'debugger-rules', content: new SecretStripper().data('file', 'debugger rules', rules) } };
  }
  const kind = kindId && bundleKindOf(kindId);
  if (!kind) return undefined;
  const id = byPath
    ? RAW_ROOT[kind]
      ? (ref as { path: string }).path
      : (byPath.id ?? '')
    : String(Object.entries(ref).find(([k]) => /^(itemId|path|name|environmentId|serverId|providerId|monitorId|collectionId)$/.test(k))?.[1] ?? '');
  const s = adapter(kind).snapshot(store, normalizeId(kind, id), new SecretStripper());
  if (!s) throw gone(`"${id}"`);
  if (s.data.includes(0))
    throw new ApsError('ValidationError', `"${s.name}" is not text`, { suggestions: ['Ask about an item that can be read, such as a request, a test file or a CSV or JSON dataset.'] });
  const cut = s.data.length > MAX_TEXT;
  const text = s.data.subarray(0, MAX_TEXT).toString('utf8');
  return {
    label: s.name,
    context: { kind: kindId, name: s.name, content: cut ? text : structured(text), ...(cut ? { shortened: `the first ${MAX_TEXT / 1024} KB of ${Math.round(s.data.length / 1024)} KB` } : {}) },
  };
}

/** JSON as data and not as one string: the masking and the privacy levels (ai/context.ts) go by the names of the fields. */
function structured(text: string): unknown {
  if (!/^\s*[{[]/.test(text)) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** A saved capture: its calls as a list (no headers, no bodies). */
function capture(store: WorkspaceStore, name: string): Content {
  const file = store.safePath(`debugger/${name.replace(/\.har$/i, '')}.har`);
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    throw gone(`The capture "${name}"`);
  }
  if (size > MAX_CAPTURE)
    throw new ApsError('ValidationError', `The capture "${name}" is too large to ask about (${Math.round(size / 1024 / 1024)} MB)`, {
      suggestions: ['Open it in the Debugger, select some calls and save them as a capture of their own.'],
    });
  const har = JSON.parse(readFileSync(file, 'utf8')) as {
    log?: { entries?: Array<{ startedDateTime?: string; time?: number; request?: { method?: string; url?: string }; response?: { status?: number; content?: { size?: number; mimeType?: string } } }> };
  };
  const entries = har.log?.entries ?? [];
  return {
    label: name,
    context: {
      kind: 'capture',
      name,
      total: entries.length,
      calls: entries.slice(0, 500).map((e) => ({
        at: e.startedDateTime,
        method: e.request?.method,
        url: e.request?.url,
        status: e.response?.status,
        ms: e.time === undefined ? undefined : Math.round(e.time),
        type: e.response?.content?.mimeType,
        size: e.response?.content?.size,
      })),
    },
  };
}
