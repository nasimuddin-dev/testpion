import type { BodyConfig, Collection, KeyValue, LibraryItem } from '../model/types.js';
import { shortId } from '../util/ids.js';
import { savedMessagesOf } from './import-helpers.js';
import { callFolderPath, collectionFolders } from '../storage/collection-calls.js';

/**
 * What an `.http` file holds beside plain HTTP requests, read and written: GraphQL (`GRAPHQL <url>` of the JetBrains HTTP
 * Client, `X-REQUEST-TYPE: GraphQL` of VS Code's REST Client), `WEBSOCKET <url>`, `GRPC <host>/<service>/<method>`, and
 * multipart bodies.
 */

/** Gives the name of the thing a note is about, before it. */
type Note = (text: string) => void;
const on = (list: KeyValue[] | undefined) => (list ?? []).filter((h) => h.key && h.enabled !== false);

/**
 * A GraphQL body: the document, then its variables as JSON. The variables start at the first `{` that follows a finished
 * definition (a document's own `{` follows `query …`, or is its first one). They stay the text they are: `{{name}}` may
 * stand outside quotes, and a long number keeps its digits.
 */
export function splitGraphQlBody(text: string): { query: string; variables?: string } {
  let depth = 0;
  let finished = false; // a definition ended, and nothing has followed it yet
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '#') {
      const end = text.indexOf('\n', i);
      if (end < 0) break;
      i = end;
    } else if (c === '"') {
      const block = text.startsWith('"""', i);
      let j = i + (block ? 3 : 1);
      while (j < text.length && (block ? !text.startsWith('"""', j) : text[j] !== '"' && text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
      i = j + (block ? 2 : 0);
      if (!depth) finished = false;
    } else if (c === '{' && !depth && finished) {
      return { query: text.slice(0, i).trim(), variables: text.slice(i).trim() };
    } else if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') {
      depth = Math.max(0, depth - 1);
      if (!depth) finished = c === '}';
    } else if (!depth && !/[\s,]/.test(c)) finished = false;
  }
  return { query: text.trim() };
}

/** `Content-Disposition: form-data; name="a"; filename="b.txt"` → one of its parameters. */
const dispositionOf = (value: string, name: string): string | undefined => {
  const m = new RegExp(`;\\s*${name}\\s*=\\s*(?:"((?:\\\\.|[^"\\\\])*)"|([^;\\s]+))`, 'i').exec(value);
  // (a browser writes a quote in a name as %22, others as \")
  return m ? (m[1] !== undefined ? m[1].replace(/\\(["\\])/g, '$1').replace(/%22/g, '"') : m[2]) : undefined;
};

/** A multipart body as it is written in the file (`--boundary`, part headers, a value or `< ./file`). */
export function readMultipart(text: string, contentType: string, note: Note): BodyConfig | undefined {
  const named = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = named?.[1] ?? named?.[2] ?? /^\s*--(\S+)\s*$/m.exec(text)?.[1];
  if (!boundary) return undefined;
  const parts: string[][] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (t === `--${boundary}--`) break;
    if (t === `--${boundary}`) parts.push([]);
    // the end mark right after a file (`< ./a.txt --boundary--`, as JetBrains' own example has it)
    else if (/^<\s/.test(t) && t.endsWith(` --${boundary}--`)) {
      parts.at(-1)?.push(t.slice(0, -boundary.length - 5).trimEnd());
      break;
    } else parts.at(-1)?.push(line);
  }
  if (!parts.length) return undefined;
  const fields: Extract<BodyConfig, { type: 'multipart' }>['fields'] = [];
  for (const lines of parts) {
    const blank = lines.findIndex((l) => !l.trim());
    const head = lines.slice(0, blank < 0 ? lines.length : blank);
    const header = (name: string) => head.map((l) => /^\s*([^:\s]+)\s*:\s*(.*?)\s*$/.exec(l)).find((m) => m?.[1]!.toLowerCase() === name)?.[2];
    const disposition = header('content-disposition') ?? '';
    const key = dispositionOf(disposition, 'name');
    if (!key) {
      note('a part of the multipart body has no name and was left out');
      continue;
    }
    const contentTypeOfPart = header('content-type');
    const value = blank < 0 ? [] : lines.slice(blank + 1);
    while (value.length && !value.at(-1)!.trim()) value.pop();
    const filename = dispositionOf(disposition, 'filename');
    const first = value.findIndex((l) => l.trim() && !/^\s*\/\//.test(l));
    const file = first >= 0 && first === value.length - 1 ? /^\s*<(@[\w-]*)?\s+(\S.*?)\s*$/.exec(value[first]!) : null;
    const extra = contentTypeOfPart ? { contentType: contentTypeOfPart } : {};
    if (file) {
      const path = file[2]!;
      note(`the part "${key}" is the file ${path}; check the path in TestPion${filename === undefined ? ' (it is sent as a file, the .http file sent its text)' : ''}`);
      fields.push({ key, value: path, kind: 'file', enabled: true, ...extra });
    } else {
      if (filename !== undefined) note(`the part "${key}" is a file written into the .http file (${filename}): it came over as a text field`);
      fields.push({ key, value: value.join('\n'), kind: 'text', enabled: true, ...extra });
    }
  }
  return { type: 'multipart', fields };
}

/** A multipart body in the form both tools read; the boundary is one that no value holds. */
export function writeMultipart(body: Extract<BodyConfig, { type: 'multipart' }>): { contentType: string; lines: string[] } {
  const fields = on(body.fields) as typeof body.fields;
  let boundary = 'TestPionBoundary';
  for (let i = 2; fields.some((f) => String(f.value ?? '').includes(boundary)); i++) boundary = `TestPionBoundary${i}`;
  const quoted = (s: string) => s.replace(/"/g, '%22').replace(/[\r\n]+/g, ' ');
  const lines = fields.flatMap((f) => [
    `--${boundary}`,
    `Content-Disposition: form-data; name="${quoted(f.key)}"${f.kind === 'file' ? `; filename="${quoted(f.value.split(/[\\/]/).pop() ?? '')}"` : ''}`,
    ...(f.contentType ? [`Content-Type: ${f.contentType}`] : []),
    '',
    f.kind === 'file' ? `< ${f.value}` : (f.value ?? ''),
  ]);
  return { contentType: `multipart/form-data; boundary=${boundary}`, lines: [...lines, `--${boundary}--`] };
}

/** The messages of a `WEBSOCKET` request: `===` stands between them, `=== wait-for-server` waits for an answer first. */
export function readWebSocket(name: string, url: string, headers: KeyValue[], text: string, note: Note): LibraryItem {
  const messages: string[][] = [[]];
  let waits = false;
  for (const line of text.split('\n')) {
    const next = /^===\s*(wait-for-server)?\s*(?:\/\/.*)?$/.exec(line.trim());
    if (next) {
      messages.push([]);
      waits ||= !!next[1];
    } else messages.at(-1)!.push(line);
  }
  const written = messages
    .map((lines) => {
      const from = lines.findIndex((l) => l.trim() && !/^\s*\/\//.test(l));
      return from < 0 ? '' : lines.slice(from).join('\n').trim();
    })
    .filter(Boolean);
  if (written.length > 1) note(`its ${written.length} messages are the connection's saved messages: send them one after another${waits ? ' (some wait for an answer of the server)' : ''}`);
  // (JetBrains uses the Content-Type of a WebSocket request to colour the text only)
  const sent = headers.filter((h) => !/^(content-type|sec-websocket-protocol)$/i.test(h.key));
  const protocols = headers.find((h) => /^sec-websocket-protocol$/i.test(h.key))?.value ?? '';
  return {
    id: shortId('lib-'),
    name,
    data: { url, mode: 'websocket', message: written[0] ?? '', headers: sent, protocols, ...savedMessagesOf(written.map((message) => ({ message }))) },
  };
}

/** A `GRPC` request: `localhost:8080/pkg.Service/Method`, with `grpcs://` in front for TLS. */
export function readGrpc(name: string, address: string, metadata: KeyValue[], text: string, note: Note): LibraryItem {
  const tls = /^(grpcs|https):\/\//i.test(address);
  const plain = address.replace(/^(?:grpcs?|https?):\/\//i, '');
  const slash = plain.indexOf('/');
  const method = slash < 0 ? '' : plain.slice(slash + 1).replace(/\/+$/, '');
  if (!method) note('the address names no method (host/package.Service/Method): choose it in the gRPC call');
  note('a gRPC call without its .proto file: choose the file, or read the methods from the server (reflection)');
  return {
    id: shortId('lib-'),
    name,
    data: { target: slash < 0 ? plain : plain.slice(0, slash), method, message: text.trim() || '{}', metadata: metadata.filter((h) => !/^content-type$/i.test(h.key)), tls, protoFiles: [] },
  };
}

interface Connection {
  url?: string;
  mode?: string;
  message?: string;
  headers?: KeyValue[];
  protocols?: string;
  savedMessages?: Array<{ message: string }>;
}
interface GrpcCall {
  target?: string;
  method?: string;
  message?: string;
  metadata?: KeyValue[];
  tls?: boolean;
}
export type HttpFileItems = Partial<Record<'grpc' | 'websocket', LibraryItem[]>>;

/** The gRPC calls and WebSocket connections of a collection as requests of the JetBrains HTTP Client. */
export function writeCalls(c: Pick<Collection, 'items'>, saved: HttpFileItems | undefined, notes: string[]): string[] {
  const out: string[] = [];
  const folders = collectionFolders(c);
  const title = (i: LibraryItem) => `### ${[callFolderPath(c, i, folders), i.name].filter(Boolean).join(' / ')}`;
  const rows = (list: KeyValue[] | undefined) => on(list).map((h) => `${h.key}: ${h.value}`);
  let written = 0;
  for (const item of saved?.websocket ?? []) {
    const d = item.data as Connection;
    if ((d.mode ?? 'websocket') !== 'websocket') {
      notes.push(`${item.name}: a ${{ socketio: 'Socket.IO', mqtt: 'MQTT', kafka: 'Kafka' }[d.mode!] ?? d.mode} connection doesn't fit an .http file`);
      continue;
    }
    // the message on the screen first, then the saved ones that differ from it
    const messages = [...new Set([d.message ?? '', ...(d.savedMessages ?? []).map((m) => m.message)].map((m) => m.trim()).filter(Boolean))];
    out.push(title(item), `WEBSOCKET ${d.url ?? ''}`, ...rows(d.headers), ...(d.protocols?.trim() ? [`Sec-WebSocket-Protocol: ${d.protocols.trim()}`] : []), '');
    messages.forEach((m, i) => out.push(...(i ? ['==='] : []), m));
    out.push('');
    written++;
  }
  for (const item of saved?.grpc ?? []) {
    const d = item.data as GrpcCall;
    out.push(title(item), `GRPC ${d.tls ? 'grpcs://' : ''}${d.target ?? ''}/${(d.method ?? '').replace(/^\//, '')}`, ...rows(d.metadata), '', d.message?.trim() || '{}', '');
    written++;
  }
  if (written) notes.push(`${written} gRPC or WebSocket request${written === 1 ? '' : 's'}: the JetBrains HTTP Client runs ${written === 1 ? 'it' : 'them'}, VS Code's REST Client doesn't`);
  return out;
}
