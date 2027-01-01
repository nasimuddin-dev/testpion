import type { BodyConfig, Collection, CollectionNode, SavedExample, SavedHttpRequest } from '../model/types.js';
import { SCHEMA_VERSION } from '../model/types.js';
import { ApsError } from '../errors.js';
import { shortId, slugify } from '../util/ids.js';
import { Findings, newDocument, type ImportDocument } from './model.js';
import { externalizeSecrets } from './save-request.js';
import { Redactor } from '../util/redact.js';

function newCollection(name: string, items: CollectionNode[], extra: Partial<Collection> = {}): Collection {
  return { schemaVersion: SCHEMA_VERSION, id: slugify(name) + '-' + shortId().slice(-4), name, version: 0, variables: [], items, updatedAt: new Date().toISOString(), ...extra };
}

/** A HAR file (browser developer tools, proxies) as an import document: a request per entry, with its status as a check. */
export function parseHar(text: string): ImportDocument {
  const r = importHar(text);
  const findings = new Findings();
  findings.notes(r.notes);
  return newDocument('har', text, { tool: 'HAR', collections: [r.collection], findings: findings.list });
}

/** The response a HAR entry recorded, kept as a saved example when it is a small JSON or text body (it lets a tidy chain ids and a mock answer). */
function harExample(res: any): { examples?: SavedExample[] } {
  const content = res?.content;
  const status = Number(res?.status);
  if (!status || typeof content?.text !== 'string' || content.encoding === 'base64' || content.text.length > 32_768) return {};
  if (!/json|text|xml/i.test(String(content.mimeType ?? ''))) return {};
  return { examples: [{ id: shortId('ex-'), name: `Captured ${status}`, status, ...(res.statusText ? { statusText: String(res.statusText) } : {}), headers: [], body: content.text }] };
}

/** Headers a HAR lists that are not part of a saved request: HTTP/2 pseudo headers, what the connection sets, and Cookie (the cookies are kept apart). */
const SKIP_HEADER = /^(:.*|content-length|host|connection|accept-encoding|cookie)$/i;

/**
 * A HAR as a collection. A HAR is traffic as it was sent: the tokens, keys and session cookies in it are live credentials, so
 * they are replaced by `{{variables}}` (the way the recorder and Save to collection do it) and named in `notes`, never written
 * into the collection. An entry that is not an http(s) request with a readable address is left out and counted.
 */
export function importHar(text: string): { collection: Collection; notes: string[] } {
  const d = JSON.parse(text);
  const notes: string[] = [];
  const redactor = new Redactor();
  const placeholders = new Map<string, string>();
  let skipped = 0;
  let firstSkipped = '';
  const items: CollectionNode[] = [];
  for (const e of Array.isArray(d.log?.entries) ? d.log.entries : []) {
    const r = e?.request;
    let u: URL | undefined;
    try {
      u = new URL(String(r?.url ?? ''));
    } catch {
      u = undefined;
    }
    if (!r || !u || !/^https?:$/.test(u.protocol)) {
      skipped++;
      firstSkipped ||= String(r?.url ?? '').slice(0, 80);
      continue;
    }
    const method = String(r.method ?? 'GET').toUpperCase();
    const mime = String(r.postData?.mimeType ?? '');
    const formParams: any[] = Array.isArray(r.postData?.params) ? r.postData.params.filter((p: any) => p && p.name !== undefined) : [];
    let body: BodyConfig | undefined;
    // (the text is what was sent; Chrome writes the values of `params` still encoded, others decoded)
    if (/urlencoded/i.test(mime) && typeof r.postData?.text === 'string' && r.postData.text.includes('='))
      body = { type: 'form-urlencoded', fields: [...new URLSearchParams(r.postData.text.trim())].map(([key, value]) => ({ key, value })) };
    else if (formParams.length && /urlencoded/i.test(mime)) body = { type: 'form-urlencoded', fields: formParams.map((p: any) => ({ key: String(p.name), value: String(p.value ?? '') })) };
    // a multipart form: its fields (a file by its name: the HAR does not hold what was uploaded)
    else if (formParams.length && /multipart\/form-data/i.test(mime))
      body = { type: 'multipart', fields: formParams.map((p: any) => (p.fileName ? { key: String(p.name), value: String(p.fileName), kind: 'file' as const, ...(p.contentType ? { contentType: String(p.contentType) } : {}) } : { key: String(p.name), value: String(p.value ?? ''), kind: 'text' as const })) };
    else if (typeof r.postData?.text === 'string') body = { type: /json/i.test(mime) ? 'json' : /xml/i.test(mime) ? 'xml' : 'text', content: r.postData.text };
    const headers = (Array.isArray(r.headers) ? r.headers : []).filter((h: any) => h && typeof h.name === 'string' && !SKIP_HEADER.test(h.name) && !(body?.type === 'multipart' && /^content-type$/i.test(h.name))).map((h: any) => ({ key: h.name, value: String(h.value ?? '') }));
    const { request, placeholders: found } = externalizeSecrets(
      {
        method,
        url: `${u.origin}${u.pathname}`,
        params: [...u.searchParams].map(([key, value]) => ({ key, value })),
        headers,
        cookies: (Array.isArray(r.cookies) ? r.cookies : []).filter((c: any) => c && c.name).map((c: any) => ({ key: String(c.name), value: String(c.value ?? '') })),
        body,
      },
      redactor,
    );
    for (const p of found) if (!placeholders.has(p.variable)) placeholders.set(p.variable, p.where);
    const status = Number(e.response?.status);
    items.push({
      kind: 'http',
      id: shortId('req-'),
      name: `${method} ${u.pathname}`,
      request,
      assertions: status ? [{ type: 'status', expected: status }] : undefined,
      ...harExample(e.response),
    } as SavedHttpRequest);
  }
  // nothing of it could be read: an error, not an empty collection
  if (skipped && !items.length) throw new ApsError('ValidationError', `No request of this HAR file can be imported: none has a full http(s) address (the first: ${firstSkipped || 'none'})`);
  if (placeholders.size)
    notes.push(`Values needed: ${[...placeholders.keys()].join(', ')} (credentials the HAR held, such as ${[...placeholders.values()].slice(0, 3).join(', ')}, were replaced by {{variables}} and not written into the collection: set them as secret variables of an environment)`);
  if (skipped) notes.push(`${skipped} HAR ${skipped === 1 ? 'entry was' : 'entries were'} not imported: not an http(s) request with a full address${firstSkipped ? ` (the first: ${firstSkipped})` : ''}`);
  return { collection: newCollection(`HAR import ${new Date().toISOString().slice(0, 10)}`, items), notes };
}
