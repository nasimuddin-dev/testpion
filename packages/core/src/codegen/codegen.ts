import { shellSplit } from '../import/curl.js';
import { ApsError } from '../errors.js';
import { snippetTestCode } from './test-code-emit.js';
import { isTestCodeFormat } from './test-code-model.js';
/**
 * Code snippets for a prepared request (Postman's "Code" panel). The input is the request after
 * variable resolution and auth, so snippets run as-is. Secrets can be masked by the caller.
 */
export interface SnippetRequest {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body?: string;
  /** multipart fields (files are referenced by path) */
  form?: Array<{ key: string; value: string; file?: boolean }>;
  /** Automatic headers the request leaves out (lowercase): cURL is told not to add its own. */
  omit?: string[];
}

export interface CodeLanguage {
  id: string;
  label: string;
  /** Monaco language id for highlighting. */
  syntax: string;
}

export const CODE_LANGUAGES: CodeLanguage[] = [
  { id: 'curl', label: 'cURL (bash)', syntax: 'shell' },
  { id: 'curl-windows', label: 'cURL (Windows cmd)', syntax: 'bat' },
  { id: 'httpie', label: 'HTTPie', syntax: 'shell' },
  { id: 'powershell', label: 'PowerShell', syntax: 'powershell' },
  { id: 'fetch', label: 'JavaScript – fetch', syntax: 'javascript' },
  { id: 'axios', label: 'JavaScript – Axios', syntax: 'javascript' },
  { id: 'python', label: 'Python – requests', syntax: 'python' },
  { id: 'python-httpx', label: 'Python – httpx', syntax: 'python' },
  { id: 'go', label: 'Go – net/http', syntax: 'go' },
  { id: 'java', label: 'Java – OkHttp', syntax: 'java' },
  { id: 'java-httpclient', label: 'Java – HttpClient (11+)', syntax: 'java' },
  { id: 'kotlin', label: 'Kotlin – OkHttp', syntax: 'kotlin' },
  { id: 'dart', label: 'Dart – http', syntax: 'dart' },
  { id: 'csharp', label: 'C# – HttpClient', syntax: 'csharp' },
  { id: 'php', label: 'PHP – cURL', syntax: 'php' },
  { id: 'ruby', label: 'Ruby – Net::HTTP', syntax: 'ruby' },
  { id: 'rust', label: 'Rust – reqwest', syntax: 'rust' },
  { id: 'swift', label: 'Swift – URLSession', syntax: 'swift' },
  { id: 'k6', label: 'k6 – load test', syntax: 'javascript' },
  { id: 'playwright', label: 'Playwright – API test', syntax: 'typescript' },
  { id: 'pytest', label: 'pytest – requests', syntax: 'python' },
  { id: 'raw', label: 'HTTP (raw)', syntax: 'http' },
];

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const dq = (s: string) => JSON.stringify(s);
/**
 * A double-quoted string for a language whose escapes are not JSON's. `dollar`: "$" starts an interpolation (Kotlin, Dart).
 * `braces`: a code point is written `\u{1f}` and there is no `\b` / `\f` (Rust, Swift). `noFormFeed`: no `\f` (Kotlin).
 * Written character by character, so a backslash of the value is never mistaken for one of an escape.
 */
function quoted(s: string, o: { dollar?: boolean; braces?: boolean; noFormFeed?: boolean } = {}): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '$' && o.dollar) out += '\\$';
    else if (ch === '\b' && !o.braces) out += '\\b';
    else if (ch === '\f' && !o.braces && !o.noFormFeed) out += '\\f';
    // control characters, the line separators some languages end a line at, and half a surrogate pair
    else if (c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029 || (c >= 0xd800 && c <= 0xdfff)) out += o.braces ? `\\u{${(c >= 0xd800 ? 0xfffd : c).toString(16)}}` : `\\u${(c >= 0xd800 ? 0xfffd : c).toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return out + '"';
}
/** A double-quoted string for Kotlin and Dart, where "$" starts an interpolation. */
const kq = (s: string) => quoted(s, { dollar: true, noFormFeed: true });
/** A double-quoted string for Rust and Swift (`\u{…}` escapes; Swift's interpolation `\(` cannot appear: every backslash is doubled). */
const bq = (s: string) => quoted(s, { braces: true });
/**
 * A single-quoted string for PHP and Ruby: nothing is interpolated in one (a double-quoted string reads `$name`, `{$x}` and
 * `#{code}` as code), and only the backslash and the quote are escaped.
 */
const phq = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
/**
 * A single-quoted PowerShell string: no `$variable`, no `$(command)` and no backtick escape is read in one. A quote is
 * doubled; PowerShell takes the typographic quotes (‘ ’ ‚ ‛) for a quote too, so they are doubled as well.
 */
const psq = (s: string) => `'${s.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;
/**
 * An argument for cmd.exe. Two readers take it apart: cmd, then the program's own argument parser. For the program the
 * argument is in double quotes with `\"` for a quote (and the backslashes before a quote doubled). For cmd every character
 * it gives a meaning to is escaped with a caret, the quotes included, so cmd never is "inside quotes" and `&`, `|`, `<`,
 * `>` or `^` of a value can never end the command or start another. A `%` is followed by a caret (`%^NAME%`): cmd looks
 * for a variable before it reads carets, finds none of that name, and leaves the text (a caret before the `%` would not
 * stop `%PATH:~0,3%`). A line break is `^` and an empty line (the form browsers write in "Copy as cURL (cmd)", which the
 * cURL import reads back). For the command prompt, not a .cmd file (a batch file reads `%` differently).
 */
const cmdq = (s: string) => {
  const arg = `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  let out = '';
  let afterPercent = false;
  for (const ch of arg.replace(/\r\n?/g, '\n')) {
    if (ch === '\n') out += '^\n\n';
    else out += (afterPercent || /[()!^"<>&|]/.test(ch) ? '^' : '') + ch;
    afterPercent = ch === '%';
  }
  return out;
};
/** An HTTP method as a shell word: as it is when it is a plain token, else quoted (a method is text from a file too). */
const word = (method: string, quote: (s: string) => string) => (/^[A-Za-z0-9_-]+$/.test(method) ? method : quote(method));
const oneLine = (s: string) => s.replace(/[\r\n\u2028\u2029]+/g, ' ');
const isJson = (r: SnippetRequest) => r.headers.some(([k, v]) => /^content-type$/i.test(k) && /json/i.test(v));

/** JSON text without the white space between its tokens (what is inside a string stays). */
function compactJson(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\') out += text[++i] ?? '';
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (!/\s/.test(ch)) out += ch;
  }
  return out;
}
/**
 * The value of a JSON body, only when writing it as a literal of the language sends the same body: the text parses, and
 * reading it and writing it again gives it back (a number too large for a double, `1.0`, a `\u` escape or a `__proto__`
 * key would come out changed). Undefined otherwise: the body is then sent as the text it is.
 */
function losslessJson(body: string): { value: unknown } | undefined {
  if (body.includes('__proto__')) return undefined;
  try {
    const value: unknown = JSON.parse(body);
    return JSON.stringify(value) === compactJson(body) ? { value } : undefined;
  } catch {
    return undefined;
  }
}
const hasBody = (r: SnippetRequest) => (r.body !== undefined && r.body !== '') || !!r.form?.length;
const skipHeader = (k: string) => /^(content-length|host)$/i.test(k);
const hdrs = (r: SnippetRequest) => r.headers.filter(([k]) => !skipHeader(k) && !(r.form && /^content-type$/i.test(k)));

/** The headers cURL would add by itself although the request leaves them out. */
const curlOmits = (r: SnippetRequest) => ['User-Agent', 'Accept', ...(hasBody(r) && !r.form ? ['Content-Type'] : [])].filter((k) => r.omit?.includes(k.toLowerCase()) && !r.headers.some(([h]) => h.toLowerCase() === k.toLowerCase()));

/** A JSON body as a Python literal (True / False / None outside strings); undefined when it isn't JSON, or would not be sent as it is written. */
function pyLiteral(body: string): string | undefined {
  const parsed = losslessJson(body);
  if (!parsed) return undefined;
  const v = parsed.value;
  const lit = (x: unknown, pad: string): string => {
    if (x === null) return 'None';
    if (x === true) return 'True';
    if (x === false) return 'False';
    if (typeof x === 'number' || typeof x === 'string') return JSON.stringify(x);
    const inner = pad + '    ';
    if (Array.isArray(x)) return x.length ? `[\n${x.map((y) => inner + lit(y, inner)).join(',\n')}\n${pad}]` : '[]';
    const e = Object.entries(x as object);
    return e.length ? `{\n${e.map(([k, y]) => `${inner}${JSON.stringify(k)}: ${lit(y, inner)}`).join(',\n')}\n${pad}}` : '{}';
  };
  return lit(v, '');
}

function indentJson(body: string, pad: string): string {
  return body
    .split('\n')
    .map((l, i) => (i ? pad + l : l))
    .join('\n');
}

const generators: Record<string, (r: SnippetRequest) => string> = {
  curl(r) {
    const lines = [`curl --location --request ${word(r.method, sq)} ${sq(r.url)}`];
    for (const [k, v] of hdrs(r)) lines.push(`  --header ${sq(`${k}: ${v}`)}`);
    for (const k of curlOmits(r)) lines.push(`  --header ${sq(`${k}:`)}`);
    for (const f of r.form ?? []) lines.push(`  --form ${sq(`${f.key}=${f.file ? '@' : ''}${f.value}`)}`);
    if (r.body && !r.form) lines.push(`  --data-raw ${sq(r.body)}`);
    return lines.join(' \\\n');
  },
  'curl-windows'(r) {
    const esc = cmdq;
    const lines = [`curl --location --request ${word(r.method, esc)} ${esc(r.url)}`];
    for (const [k, v] of hdrs(r)) lines.push(`  --header ${esc(`${k}: ${v}`)}`);
    for (const k of curlOmits(r)) lines.push(`  --header ${esc(`${k}:`)}`);
    for (const f of r.form ?? []) lines.push(`  --form ${esc(`${f.key}=${f.file ? '@' : ''}${f.value}`)}`);
    if (r.body && !r.form) lines.push(`  --data-raw ${esc(r.body)}`);
    return lines.join(' ^\n');
  },
  httpie(r) {
    const parts = [`http ${word(r.method, sq)} ${sq(r.url)}`];
    for (const [k, v] of hdrs(r)) parts.push(sq(`${k}:${v}`));
    for (const f of r.form ?? []) parts.push(sq(`${f.key}${f.file ? '@' : '='}${f.value}`));
    const pre = r.body && !r.form ? `printf '%s' ${sq(r.body)} | ` : '';
    return pre + parts.join(' \\\n  ') + (r.form ? ' --multipart' : '');
  },
  powershell(r) {
    const lines = ['$headers = @{'];
    // single-quoted strings throughout: PowerShell reads $name, $(command) and the backtick in a double-quoted one
    for (const [k, v] of hdrs(r)) lines.push(`    ${psq(k)} = ${psq(v)}`);
    lines.push('}');
    let call = `$response = Invoke-RestMethod -Uri ${psq(r.url)} -Method ${psq(r.method)} -Headers $headers`;
    if (r.form) {
      lines.push('$form = @{');
      for (const f of r.form) lines.push(`    ${psq(f.key)} = ${f.file ? `Get-Item -LiteralPath ${psq(f.value)}` : psq(f.value)}`);
      lines.push('}');
      call += ' -Form $form';
    } else if (r.body) {
      lines.push(`$body = ${psq(r.body)}`);
      call += ' -Body $body';
    }
    lines.push(call, '$response | ConvertTo-Json -Depth 10');
    return lines.join('\n');
  },
  fetch(r) {
    const opts: string[] = [`  method: ${dq(r.method)},`];
    const h = hdrs(r);
    if (h.length) opts.push(`  headers: {\n${h.map(([k, v]) => `    ${dq(k)}: ${dq(v)},`).join('\n')}\n  },`);
    let pre = '';
    if (r.form) {
      pre = `const form = new FormData();\n${r.form.map((f) => (f.file ? `form.append(${dq(f.key)}, fileInput.files[0]); // ${oneLine(f.value)}` : `form.append(${dq(f.key)}, ${dq(f.value)});`)).join('\n')}\n\n`;
      opts.push('  body: form,');
    } else if (r.body) opts.push(`  body: ${isJson(r) && losslessJson(r.body) ? `JSON.stringify(${indentJson(r.body, '  ')})` : dq(r.body)},`);
    return `${pre}const response = await fetch(${dq(r.url)}, {\n${opts.join('\n')}\n});\n\nconsole.log(response.status, await response.text());`;
  },
  axios(r) {
    const files = !!r.form?.some((f) => f.file);
    const lines = ["import axios from 'axios';", ...(files ? ["import { readFile } from 'node:fs/promises';"] : []), ''];
    if (r.form) {
      // (the form's content type, with its boundary, is set by axios)
      lines.push('const form = new FormData();', ...r.form.map((f) => (f.file ? `form.append(${dq(f.key)}, new Blob([await readFile(${dq(f.value)})]), ${dq(f.value.split(/[\\/]/).pop() ?? f.value)});` : `form.append(${dq(f.key)}, ${dq(f.value)});`)), '');
    }
    lines.push('const response = await axios.request({', `  method: ${dq(r.method.toLowerCase())},`, `  url: ${dq(r.url)},`);
    const h = hdrs(r);
    if (h.length) lines.push(`  headers: {\n${h.map(([k, v]) => `    ${dq(k)}: ${dq(v)},`).join('\n')}\n  },`);
    if (r.form) lines.push('  data: form,');
    // (a JSON body that is not sent as an object is sent as its text: axios does not change a string)
    else if (r.body) lines.push(`  data: ${isJson(r) && losslessJson(r.body) ? indentJson(r.body, '  ') : dq(r.body)},`);
    lines.push('});', '', 'console.log(response.status, response.data);');
    return lines.join('\n');
  },
  python(r) {
    const lines = ['import requests', '', `url = ${dq(r.url)}`];
    const h = hdrs(r);
    lines.push(`headers = {${h.length ? '\n' + h.map(([k, v]) => `    ${dq(k)}: ${dq(v)},`).join('\n') + '\n' : ''}}`);
    let args = 'url, headers=headers';
    if (r.form) {
      lines.push(`data = {${r.form.filter((f) => !f.file).map((f) => `${dq(f.key)}: ${dq(f.value)}`).join(', ')}}`);
      lines.push(`files = {${r.form.filter((f) => f.file).map((f) => `${dq(f.key)}: open(${dq(f.value)}, "rb")`).join(', ')}}`);
      args += ', data=data, files=files';
    } else if (r.body) {
      const py = isJson(r) ? pyLiteral(r.body) : undefined;
      if (py !== undefined) {
        lines.push(`payload = ${py}`);
        args += ', json=payload';
      } else {
        // (as bytes: requests would send text that is not Latin-1 wrongly, or refuse it)
        lines.push(`payload = ${dq(r.body)}.encode("utf-8")`);
        args += ', data=payload';
      }
    }
    lines.push('', `response = requests.request(${dq(r.method)}, ${args})`, 'print(response.status_code, response.text)');
    return lines.join('\n');
  },
  'python-httpx'(r) {
    const lines = ['import httpx', '', `url = ${dq(r.url)}`];
    const h = hdrs(r);
    lines.push(`headers = {${h.length ? '\n' + h.map(([k, v]) => `    ${dq(k)}: ${dq(v)},`).join('\n') + '\n' : ''}}`);
    let args = 'url, headers=headers';
    if (r.form) {
      lines.push(`data = {${r.form.filter((f) => !f.file).map((f) => `${dq(f.key)}: ${dq(f.value)}`).join(', ')}}`);
      lines.push(`files = {${r.form.filter((f) => f.file).map((f) => `${dq(f.key)}: open(${dq(f.value)}, "rb")`).join(', ')}}`);
      args += ', data=data, files=files';
    } else if (r.body) {
      const py = isJson(r) ? pyLiteral(r.body) : undefined;
      lines.push(`payload = ${py ?? dq(r.body)}`);
      args += py !== undefined ? ', json=payload' : ', content=payload';
    }
    lines.push('', 'with httpx.Client(follow_redirects=True) as client:', `    response = client.request(${dq(r.method)}, ${args})`, '    print(response.status_code, response.text)');
    return lines.join('\n');
  },
  go(r) {
    const body = r.body && !r.form;
    // a raw string keeps the body readable; it cannot hold a carriage return (Go drops it), so such a body is an escaped string
    const payload = body ? (r.body!.includes('\r') ? quoted(r.body!) : `${'`'}${r.body!.replace(/`/g, '` + "`" + `')}${'`'}`) : '';
    const files = (r.form ?? []).some((f) => f.file);
    const form: string[] = [];
    if (r.form) {
      form.push('\tbody := &bytes.Buffer{}', '\tform := multipart.NewWriter(body)');
      r.form.forEach((f, i) => {
        if (!f.file) return void form.push(`\t_ = form.WriteField(${quoted(f.key)}, ${quoted(f.value)})`);
        form.push(`\tfile${i}, err := os.Open(${quoted(f.value)})`, '\tif err != nil {\n\t\tpanic(err)\n\t}', `\tpart${i}, _ := form.CreateFormFile(${quoted(f.key)}, filepath.Base(${quoted(f.value)}))`, `\t_, _ = io.Copy(part${i}, file${i})`, `\tfile${i}.Close()`);
      });
      form.push('\tform.Close()');
    }
    return [
      'package main',
      '',
      'import (',
      r.form ? '\t"bytes"' : '',
      '\t"fmt"',
      '\t"io"',
      r.form ? '\t"mime/multipart"' : '',
      '\t"net/http"',
      files ? '\t"os"' : '',
      files ? '\t"path/filepath"' : '',
      body ? '\t"strings"' : '',
      ')',
      '',
      'func main() {',
      body ? `\tpayload := strings.NewReader(${payload})` : '',
      ...form,
      `\treq, err := http.NewRequest(${quoted(r.method)}, ${quoted(r.url)}, ${body ? 'payload' : r.form ? 'body' : 'nil'})`,
      '\tif err != nil {\n\t\tpanic(err)\n\t}',
      ...hdrs(r).map(([k, v]) => `\treq.Header.Add(${quoted(k)}, ${quoted(v)})`),
      r.form ? '\treq.Header.Set("Content-Type", form.FormDataContentType())' : '',
      '\tres, err := http.DefaultClient.Do(req)',
      '\tif err != nil {\n\t\tpanic(err)\n\t}',
      '\tdefer res.Body.Close()',
      '\tdata, _ := io.ReadAll(res.Body)',
      '\tfmt.Println(res.StatusCode, string(data))',
      '}',
    ]
      .filter((l) => l !== '')
      .join('\n');
  },
  java(r) {
    const ct = r.headers.find(([k]) => /^content-type$/i.test(k))?.[1] ?? 'text/plain';
    const lines = ['OkHttpClient client = new OkHttpClient();'];
    let body = 'null';
    if (r.form) {
      lines.push('RequestBody body = new MultipartBody.Builder().setType(MultipartBody.FORM)');
      for (const f of r.form)
        lines.push(f.file ? `  .addFormDataPart(${dq(f.key)}, ${dq(f.value)}, RequestBody.create(new File(${dq(f.value)}), null))` : `  .addFormDataPart(${dq(f.key)}, ${dq(f.value)})`);
      lines.push('  .build();');
      body = 'body';
    } else if (r.body) {
      lines.push(`RequestBody body = RequestBody.create(${dq(r.body)}, MediaType.parse(${dq(ct)}));`);
      body = 'body';
    } else if (/^(POST|PUT|PATCH)$/.test(r.method)) body = 'RequestBody.create(new byte[0])';
    lines.push('Request request = new Request.Builder()', `  .url(${dq(r.url)})`, `  .method(${dq(r.method)}, ${body})`);
    for (const [k, v] of hdrs(r)) lines.push(`  .addHeader(${dq(k)}, ${dq(v)})`);
    lines.push('  .build();', 'Response response = client.newCall(request).execute();', 'System.out.println(response.code() + " " + response.body().string());');
    return lines.join('\n');
  },
  'java-httpclient'(r) {
    const body = r.body && !r.form ? `HttpRequest.BodyPublishers.ofString(${dq(r.body)})` : 'HttpRequest.BodyPublishers.noBody()';
    const lines = [
      'import java.net.URI;',
      'import java.net.http.HttpClient;',
      'import java.net.http.HttpRequest;',
      'import java.net.http.HttpResponse;',
      '',
      'HttpClient client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NORMAL).build();',
      'HttpRequest request = HttpRequest.newBuilder()',
      `  .uri(URI.create(${dq(r.url)}))`,
      `  .method(${dq(r.method)}, ${body})`,
    ];
    // HttpClient sets these itself and refuses them
    for (const [k, v] of hdrs(r)) if (!/^(connection|expect|upgrade)$/i.test(k)) lines.push(`  .header(${dq(k)}, ${dq(v)})`);
    if (r.form) lines.push('  // multipart bodies: build them with a library such as Apache HttpClient 5 (MultipartEntityBuilder)');
    lines.push('  .build();', 'HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());', 'System.out.println(response.statusCode() + " " + response.body());');
    return lines.join('\n');
  },
  kotlin(r) {
    const ct = r.headers.find(([k]) => /^content-type$/i.test(k))?.[1] ?? 'text/plain';
    const lines = ['import okhttp3.*', 'import okhttp3.MediaType.Companion.toMediaType', 'import okhttp3.RequestBody.Companion.asRequestBody',
      'import okhttp3.RequestBody.Companion.toRequestBody', '', 'val client = OkHttpClient()'];
    let body = 'null';
    if (r.form) {
      lines.push('val body = MultipartBody.Builder().setType(MultipartBody.FORM)');
      for (const f of r.form) lines.push(f.file ? `  .addFormDataPart(${kq(f.key)}, ${kq(f.value)}, java.io.File(${kq(f.value)}).asRequestBody())` : `  .addFormDataPart(${kq(f.key)}, ${kq(f.value)})`);
      lines.push('  .build()');
      body = 'body';
    } else if (r.body) {
      lines.push(`val body = ${kq(r.body)}.toRequestBody(${kq(ct)}.toMediaType())`);
      body = 'body';
    } else if (/^(POST|PUT|PATCH)$/.test(r.method)) body = 'ByteArray(0).toRequestBody()';
    lines.push('val request = Request.Builder()', `  .url(${kq(r.url)})`, `  .method(${kq(r.method)}, ${body})`);
    for (const [k, v] of hdrs(r)) lines.push(`  .addHeader(${kq(k)}, ${kq(v)})`);
    lines.push('  .build()', 'client.newCall(request).execute().use { response ->', '  println("${response.code} ${response.body?.string()}")', '}');
    return lines.join('\n');
  },
  dart(r) {
    const lines = ["import 'package:http/http.dart' as http;", '', 'Future<void> main() async {'];
    const h = hdrs(r);
    if (r.form) {
      lines.push(`  final request = http.MultipartRequest(${kq(r.method)}, Uri.parse(${kq(r.url)}));`);
      for (const f of r.form) lines.push(f.file ? `  request.files.add(await http.MultipartFile.fromPath(${kq(f.key)}, ${kq(f.value)}));` : `  request.fields[${kq(f.key)}] = ${kq(f.value)};`);
    } else {
      lines.push(`  final request = http.Request(${kq(r.method)}, Uri.parse(${kq(r.url)}));`);
      if (r.body) lines.push(`  request.body = ${kq(r.body)};`);
    }
    for (const [k, v] of h) lines.push(`  request.headers[${kq(k)}] = ${kq(v)};`);
    lines.push('  final response = await http.Response.fromStream(await request.send());', "  print('${response.statusCode} ${response.body}');", '}');
    return lines.join('\n');
  },
  csharp(r) {
    const ct = r.headers.find(([k]) => /^content-type$/i.test(k))?.[1] ?? 'text/plain';
    const lines = ['using var client = new HttpClient();', `var request = new HttpRequestMessage(new HttpMethod(${dq(r.method)}), ${dq(r.url)});`];
    for (const [k, v] of hdrs(r)) if (!/^content-type$/i.test(k)) lines.push(`request.Headers.TryAddWithoutValidation(${dq(k)}, ${dq(v)});`);
    if (r.form) {
      lines.push('var content = new MultipartFormDataContent();');
      for (const f of r.form) lines.push(f.file ? `content.Add(new StreamContent(File.OpenRead(${dq(f.value)})), ${dq(f.key)}, ${dq(f.value)});` : `content.Add(new StringContent(${dq(f.value)}), ${dq(f.key)});`);
      lines.push('request.Content = content;');
    } else if (r.body) lines.push(`request.Content = new StringContent(${dq(r.body)}, System.Text.Encoding.UTF8, ${dq(ct.split(';')[0]!)});`);
    lines.push('var response = await client.SendAsync(request);', 'Console.WriteLine($"{(int)response.StatusCode} {await response.Content.ReadAsStringAsync()}");');
    return lines.join('\n');
  },
  php(r) {
    // single-quoted strings: PHP reads $name and {$x} in a double-quoted one
    const opts = [
      `  CURLOPT_URL => ${phq(r.url)},`,
      '  CURLOPT_RETURNTRANSFER => true,',
      '  CURLOPT_FOLLOWLOCATION => true,',
      `  CURLOPT_CUSTOMREQUEST => ${phq(r.method)},`,
    ];
    if (r.form) opts.push(`  CURLOPT_POSTFIELDS => [${r.form.map((f) => `${phq(f.key)} => ${f.file ? `new CURLFile(${phq(f.value)})` : phq(f.value)}`).join(', ')}],`);
    else if (r.body) opts.push(`  CURLOPT_POSTFIELDS => ${phq(r.body)},`);
    const h = hdrs(r);
    if (h.length) opts.push(`  CURLOPT_HTTPHEADER => [\n${h.map(([k, v]) => `    ${phq(`${k}: ${v}`)},`).join('\n')}\n  ],`);
    return `<?php\n$curl = curl_init();\ncurl_setopt_array($curl, [\n${opts.join('\n')}\n]);\n$response = curl_exec($curl);\ncurl_close($curl);\necho $response;`;
  },
  ruby(r) {
    const cls = r.method.charAt(0) + r.method.slice(1).toLowerCase();
    // single-quoted strings: Ruby runs #{code} in a double-quoted one
    const lines = ["require 'net/http'", "require 'uri'", '', `url = URI(${phq(r.url)})`, 'http = Net::HTTP.new(url.host, url.port)', "http.use_ssl = url.scheme == 'https'", `request = Net::HTTP::${/^(Get|Post|Put|Patch|Delete|Head|Options)$/.test(cls) ? cls : 'Get'}.new(url)`];
    for (const [k, v] of hdrs(r)) lines.push(`request[${phq(k)}] = ${phq(v)}`);
    if (r.form) lines.push(`request.set_form([${r.form.map((f) => `[${phq(f.key)}, ${f.file ? `File.open(${phq(f.value)})` : phq(f.value)}]`).join(', ')}], 'multipart/form-data')`);
    else if (r.body) lines.push(`request.body = ${phq(r.body)}`);
    lines.push('response = http.request(request)', 'puts response.code, response.read_body');
    return lines.join('\n');
  },
  rust(r) {
    const lines: string[] = [];
    if (r.form) {
      // (reqwest with its "multipart" and "stream" features)
      lines.push('let form = reqwest::multipart::Form::new()');
      for (const f of r.form) lines.push(f.file ? `    .file(${bq(f.key)}, ${bq(f.value)})\n    .await?` : `    .text(${bq(f.key)}, ${bq(f.value)})`);
      lines[lines.length - 1] += ';';
    }
    lines.push('let client = reqwest::Client::new();', `let response = client.request(reqwest::Method::from_bytes(${bq(r.method)}.as_bytes())?, ${bq(r.url)})`);
    for (const [k, v] of hdrs(r)) lines.push(`    .header(${bq(k)}, ${bq(v)})`);
    if (r.form) lines.push('    .multipart(form)');
    else if (r.body) lines.push(`    .body(${bq(r.body)})`);
    lines.push('    .send()', '    .await?;', 'println!("{} {}", response.status(), response.text().await?);');
    return lines.join('\n');
  },
  swift(r) {
    const lines = ['import Foundation', '', `var request = URLRequest(url: URL(string: ${bq(r.url)})!)`, `request.httpMethod = ${bq(r.method)}`];
    for (const [k, v] of hdrs(r)) lines.push(`request.addValue(${bq(v)}, forHTTPHeaderField: ${bq(k)})`);
    if (r.form) {
      // Foundation has no multipart builder: the parts are written one by one
      lines.push(
        'let boundary = "Boundary-\\(UUID().uuidString)"',
        'request.addValue("multipart/form-data; boundary=\\(boundary)", forHTTPHeaderField: "Content-Type")',
        'var body = Data()',
        'func part(_ name: String, _ value: Data, fileName: String? = nil) {',
        '  let quote = { (s: String) in s.replacingOccurrences(of: "\\"", with: "%22") }',
        '  var head = "--\\(boundary)\\r\\nContent-Disposition: form-data; name=\\"\\(quote(name))\\""',
        '  if let fileName { head += "; filename=\\"\\(quote(fileName))\\"\\r\\nContent-Type: application/octet-stream" }',
        '  body.append(Data((head + "\\r\\n\\r\\n").utf8))',
        '  body.append(value)',
        '  body.append(Data("\\r\\n".utf8))',
        '}',
      );
      for (const f of r.form) lines.push(f.file ? `part(${bq(f.key)}, try Data(contentsOf: URL(fileURLWithPath: ${bq(f.value)})), fileName: URL(fileURLWithPath: ${bq(f.value)}).lastPathComponent)` : `part(${bq(f.key)}, Data(${bq(f.value)}.utf8))`);
      lines.push('body.append(Data("--\\(boundary)--\\r\\n".utf8))', 'request.httpBody = body');
    } else if (r.body) lines.push(`request.httpBody = ${bq(r.body)}.data(using: .utf8)`);
    lines.push('', 'let (data, response) = try await URLSession.shared.data(for: request)', 'print((response as! HTTPURLResponse).statusCode, String(data: data, encoding: .utf8)!)');
    return lines.join('\n');
  },
  raw(r) {
    const u = new URL(r.url);
    const lines = [`${r.method} ${u.pathname}${u.search} HTTP/1.1`, `Host: ${u.host}`, ...hdrs(r).map(([k, v]) => `${k}: ${v}`)];
    if (r.form) lines.push('Content-Type: multipart/form-data; boundary=----TestPionBoundary', '', ...r.form.flatMap((f) => ['------TestPionBoundary', `Content-Disposition: form-data; name="${f.key}"${f.file ? `; filename="${f.value}"` : ''}`, '', f.file ? '<file contents>' : f.value]), '------TestPionBoundary--');
    else if (hasBody(r)) lines.push('', r.body!);
    return lines.join('\n');
  },
};

/**
 * A grpcurl command for a gRPC call (the gRPC counterpart of "Copy as cURL"). `grpcs://` or `tls` → TLS,
 * otherwise -plaintext; proto files by name (-proto) or server reflection when there are none.
 */
export function grpcurlCommand(o: { target: string; method: string; message?: string; metadata?: Array<{ key: string; value: string; enabled?: boolean }>; tls?: boolean; protoFiles?: string[]; timeoutMs?: number }): string {
  const tls = o.tls || /^grpcs:\/\//i.test(o.target);
  const address = o.target.replace(/^grpcs?:\/\//i, '');
  const method = o.method.replace(/^\//, '');
  const parts = ['grpcurl'];
  if (!tls) parts.push('-plaintext');
  for (const p of o.protoFiles ?? []) parts.push('-proto', sq(p));
  for (const m of (o.metadata ?? []).filter((x) => x.key && x.enabled !== false)) parts.push('-H', sq(`${m.key}: ${m.value}`));
  if (o.timeoutMs) parts.push('-max-time', String(Math.ceil(o.timeoutMs / 1000)));
  let msg = (o.message ?? '').trim();
  try {
    msg = JSON.stringify(JSON.parse(msg));
  } catch {
    /* keep as typed */
  }
  if (msg && msg !== '{}') parts.push('-d', sq(msg));
  parts.push(sq(address), sq(method));
  return parts.join(' ');
}

/**
 * A grpcurl command back into a gRPC call (paste into the gRPC view): address, method, message (-d),
 * metadata (-H / -rpc-header), TLS (-plaintext means none), proto files (-proto) and -max-time.
 */
export function parseGrpcurl(command: string): { target: string; method?: string; message?: string; metadata: Array<{ key: string; value: string }>; tls: boolean; insecure?: boolean; protoFiles: string[]; timeoutMs?: number } {
  const args = shellSplit(command.replace(/\\\r?\n/g, ' ').trim());
  if (args[0]?.replace(/\.exe$/i, '') !== 'grpcurl') throw new ApsError('ValidationError', 'Not a grpcurl command');
  const out = { target: '', metadata: [] as Array<{ key: string; value: string }>, tls: true, protoFiles: [] as string[] } as ReturnType<typeof parseGrpcurl>;
  const rest: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!.replace(/^--/, '-');
    const next = () => args[++i] ?? '';
    if (a === '-plaintext') out.tls = false;
    else if (a === '-insecure') out.insecure = true;
    else if (a === '-proto') out.protoFiles.push(next());
    else if (a === '-H' || a === '-rpc-header' || a === '-reflect-header') {
      const h = next();
      const c = h.indexOf(':');
      if (c > 0) out.metadata.push({ key: h.slice(0, c).trim(), value: h.slice(c + 1).trim() });
    } else if (a === '-d') {
      const d = next();
      try {
        out.message = JSON.stringify(JSON.parse(d), null, 2);
      } catch {
        out.message = d;
      }
    } else if (a === '-max-time' || a === '-connect-timeout') {
      const n = Number(next());
      if (a === '-max-time' && n) out.timeoutMs = n * 1000;
    } else if (['-import-path', '-protoset', '-authority', '-servername', '-cert', '-key', '-cacert', '-user-agent', '-format'].includes(a)) next();
    else if (!a.startsWith('-')) rest.push(args[i]!);
  }
  if (!rest[0]) throw new ApsError('ValidationError', 'The grpcurl command has no server address');
  out.target = out.tls ? `grpcs://${rest[0]}` : rest[0];
  if (rest[1] && rest[1] !== 'list' && rest[1] !== 'describe') out.method = rest[1].replace(/\./g, (m, i: number, s: string) => (i === s.lastIndexOf('.') && !s.includes('/') ? '/' : m));
  return out;
}

export function generateCode(r: SnippetRequest, language: string): string {
  if (isTestCodeFormat(language)) return snippetTestCode(language, r);
  const g = generators[language];
  if (!g) throw new Error(`Unknown code language ${language}`);
  return g(r);
}
