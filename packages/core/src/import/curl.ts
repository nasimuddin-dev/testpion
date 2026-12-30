import type { AuthConfig, BodyConfig, HttpRequestSpec, KeyValue } from '../model/types.js';
import { OMITTABLE_HEADERS, prettyJsonText } from '@testpion/shared';
import { ApsError } from '../errors.js';

/**
 * Split a shell command line into arguments. Handles single/double quotes, backslash escapes,
 * line continuations (`\` + newline for bash, `^` + newline for cmd, backtick for PowerShell)
 * and ANSI-C `$'…'` strings as produced by browser "Copy as cURL".
 */
export function shellSplit(input: string): string[] {
  const s = input;
  const out: string[] = [];
  let cur = '';
  let has = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    // a line that goes on: only outside quotes (in quotes the same characters are part of a value)
    const goesOn = /[\\^`]/.test(c) ? /^.\r?\n/.exec(s.slice(i, i + 3)) : null;
    if (goesOn || /\s/.test(c)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
      i += goesOn ? goesOn[0].length : 1;
    } else if (c === "'" || (c === '$' && s[i + 1] === "'")) {
      const ansi = c === '$';
      i += ansi ? 2 : 1;
      while (i < s.length && s[i] !== "'") {
        if (ansi && s[i] === '\\' && i + 1 < s.length) {
          const e = ansiEscape(s, i + 1);
          cur += e.text;
          i = e.end;
        } else cur += s[i++];
      }
      i++;
      has = true;
    } else if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') {
        const joined = s[i] === '\\' ? /^\\\r?\n/.exec(s.slice(i, i + 3)) : null;
        if (joined) {
          i += joined[0].length; // a shell takes a line break after a backslash out of a quoted text
          continue;
        }
        if (s[i] === '\\' && i + 1 < s.length && /["\\$`]/.test(s[i + 1]!)) i++;
        cur += s[i++];
      }
      i++;
      has = true;
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[i + 1];
      i += 2;
      has = true;
    } else {
      cur += c;
      i++;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

const ANSI_SIMPLE: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };

/**
 * One escape of an ANSI-C `$'…'` string, `at` being the character after the backslash: `\n` and its kin, `\uXXXX` and
 * `\UXXXXXXXX` (a browser's "Copy as cURL" writes `!` as `\u0021` and every non-ASCII character this way), `\xHH`, and an
 * octal `\NNN`. Anything else is the character itself (`\\`, `\'`, `\"`).
 */
function ansiEscape(s: string, at: number): { text: string; end: number } {
  const n = s[at]!;
  if (n in ANSI_SIMPLE) return { text: ANSI_SIMPLE[n]!, end: at + 1 };
  const hex = n === 'u' ? /^[0-9a-fA-F]{1,4}/ : n === 'U' ? /^[0-9a-fA-F]{1,8}/ : n === 'x' ? /^[0-9a-fA-F]{1,2}/ : undefined;
  if (hex) {
    const m = hex.exec(s.slice(at + 1, at + 9));
    if (!m) return { text: n, end: at + 1 };
    const code = parseInt(m[0], 16);
    return { text: code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd', end: at + 1 + m[0].length };
  }
  const oct = /^[0-7]{1,3}/.exec(s.slice(at, at + 3));
  if (oct) return { text: String.fromCharCode(parseInt(oct[0], 8) & 0xff), end: at + oct[0].length };
  return { text: n, end: at + 1 };
}

/** Short options of curl that take a value (`-XPOST`, `-o file`): in a group of letters the rest of the word is the value. */
const SHORT_WITH_VALUE = new Set('AbcCdDeEFHKmoPQrtTuUwxXyYz'.split(''));
/** Options whose value is read and left out (nothing of a request): the value must never be taken for the URL. */
const IGNORED_WITH_VALUE = new Set([
  '-o', '--output', '-w', '--write-out', '--connect-timeout', '--retry', '-c', '--cookie-jar', '--cacert', '--cert', '--key',
  '-C', '--continue-at', '-D', '--dump-header', '-E', '-K', '--config', '-P', '--ftp-port', '-Q', '--quote', '-r', '--range', '-t', '--telnet-option', '-U', '--proxy-user',
  '-y', '--speed-time', '-Y', '--speed-limit', '-z', '--time-cond',
  '--retry-delay', '--retry-max-time', '--resolve', '--connect-to', '--limit-rate', '--max-filesize', '--cert-type', '--key-type', '--pass', '--capath', '--ciphers',
  '--tls13-ciphers', '--curves', '--interface', '--dns-servers', '--dns-interface', '--dns-ipv4-addr', '--dns-ipv6-addr', '--unix-socket', '--abstract-unix-socket',
  '--trace', '--trace-ascii', '--trace-config', '--stderr', '--netrc-file', '--keepalive-time', '--keepalive-cnt', '--tls-max', '--proto', '--proto-default', '--proto-redir',
  '--request-target', '--noproxy', '--local-port', '--expect100-timeout', '--happy-eyeballs-timeout-ms', '--variable', '--output-dir', '--create-file-mode', '--pinnedpubkey',
  '--crlfile', '--engine', '--egd-file', '--random-file', '--rate', '--login-options', '--service-name', '--proxy-cacert', '--proxy-cert', '--proxy-key', '--proxy-pass',
  '--preproxy', '--delegation', '--krb', '--hostpubmd5', '--hostpubsha256', '--pubkey', '--mail-from', '--mail-rcpt',
  '--mail-auth', '--ftp-account', '--ftp-method', '--ftp-alternative-to-user', '--alt-svc', '--hsts', '--doh-url', '--ech', '--ipfs-gateway', '--sasl-authzid', '--haproxy-clientip',
]);

export function isCurlCommand(text: string): boolean {
  return /^\s*curl(\.exe)?\s/i.test(text);
}

/**
 * Undo cmd.exe caret escaping as produced by Chrome's "Copy as cURL (cmd)": `^"` quotes, `^X`
 * escaped characters, `^` + newline continuations and `^` + blank line for newlines inside strings.
 */
function unescapeCmd(input: string): string {
  return input
    .replace(/\^\r?\n\r?\n/g, '\u0000')
    .replace(/\^\r?\n/g, ' ')
    .replace(/\^(.)/g, '$1')
    .replace(/\u0000/g, '\n');
}

/** Parse a `curl` command (e.g. from browser devtools "Copy as cURL", bash or cmd) into a request. */
export function parseCurl(command: string): HttpRequestSpec {
  const text = command.trim();
  const args = shellSplit(/\^"/.test(text) ? unescapeCmd(text) : text);
  if (!args.length || !/^curl(\.exe)?$/i.test(args[0]!)) throw new ApsError('ValidationError', 'Not a curl command');
  return parseCurlArgs(args);
}

/** Build a request from curl-style arguments (`args[0]` is the program name). */
export function parseCurlArgs(args: string[]): HttpRequestSpec {
  let method: string | undefined;
  let url = '';
  const headers: KeyValue[] = [];
  const omit: string[] = [];
  const data: string[] = [];
  const urlencoded: string[] = [];
  const form: Array<KeyValue & { kind?: 'text' | 'file'; contentType?: string }> = [];
  /** The data options in the order given (`-d` text and `--data-urlencode` values make one body). */
  const parts: Array<{ kind: 'data' | 'urlencode'; value: string }> = [];
  /** A body read from a file: `-d @file`, `--data-binary @file`, `-T file`. */
  let bodyFile: string | undefined;
  let upload = false;
  let bearerToken: string | undefined;
  let json = false;
  let get = false;
  let auth: AuthConfig | undefined;
  let digest = false;
  let sigv4: string | undefined;
  const cookies: KeyValue[] = [];
  const settings: HttpRequestSpec['settings'] = {};
  const urlQuery: KeyValue[] = [];
  const next = (i: number) => {
    if (i + 1 >= args.length) throw new ApsError('ValidationError', `Missing value for ${args[i]}`);
    return args[i + 1]!;
  };
  args = [...args];
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    // --flag=value form
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    let flag = eq > 0 ? a.slice(0, eq) : a;
    let inline = eq > 0 ? a.slice(eq + 1) : undefined;
    // short options written together: -XPOST and -ofile carry their value, -sSL is three switches
    if (/^-[A-Za-z0-9#]./.test(a)) {
      flag = a.slice(0, 2);
      if (SHORT_WITH_VALUE.has(a[1]!)) inline = a.slice(2);
      else args.splice(i + 1, 0, `-${a.slice(2)}`);
    }
    const val = () => (inline !== undefined ? inline : next(i++));
    switch (flag) {
      case '-X':
      case '--request':
        method = val().toUpperCase();
        break;
      case '-H':
      case '--header': {
        const h = val();
        const c = h.indexOf(':');
        // `X-Empty;` is a header without a value
        if (c < 0 && /^[^\s;]+;$/.test(h.trim())) headers.push({ key: h.trim().slice(0, -1), value: '' });
        else if (c > 0 && !h.slice(c + 1).trim()) omit.push(h.slice(0, c).trim()); // `Accept:` takes a header out
        else if (c > 0) {
          const key = h.slice(0, c).trim();
          const value = h.slice(c + 1).trim();
          if (/^cookie$/i.test(key)) for (const part of value.split(/;\s*/)) {
            const e = part.indexOf('=');
            if (e > 0) cookies.push({ key: part.slice(0, e), value: part.slice(e + 1) });
          }
          else headers.push({ key, value });
        }
        break;
      }
      case '-d':
      case '--data':
      case '--data-raw':
      case '--data-binary':
      case '--data-ascii': {
        // (`--data-raw` sends an @ as it is; the others read the file it names)
        const v = val();
        if (flag !== '--data-raw' && v.startsWith('@') && v.length > 1) bodyFile ??= v.slice(1);
        data.push(v);
        parts.push({ kind: 'data', value: v });
        break;
      }
      case '--data-urlencode': {
        const v = val();
        urlencoded.push(v);
        parts.push({ kind: 'urlencode', value: v });
        break;
      }
      case '--json': {
        const v = val();
        if (v.startsWith('@') && v.length > 1) bodyFile ??= v.slice(1);
        data.push(v);
        parts.push({ kind: 'data', value: v });
        json = true;
        break;
      }
      case '-T':
      case '--upload-file':
        bodyFile = val();
        upload = true;
        break;
      case '--oauth2-bearer':
        bearerToken = val();
        break;
      case '--max-redirs': {
        const n = Number(val());
        if (Number.isInteger(n) && n >= 0) settings.maxRedirects = n;
        break;
      }
      case '--url-query': {
        const v = val();
        const e = v.indexOf('=');
        urlQuery.push({ key: e >= 0 ? v.slice(0, e) : v, value: e >= 0 ? v.slice(e + 1) : '' });
        break;
      }
      case '-F':
      case '--form':
      case '--form-string': {
        const f = val();
        const e = f.indexOf('=');
        if (e < 0) throw new ApsError('ValidationError', `${flag} is name=value, not "${f.slice(0, 40)}"`);
        const key = f.slice(0, e);
        const v = f.slice(e + 1);
        if (flag === '--form-string') form.push({ key, value: v, kind: 'text' });
        else {
          // `;type=application/json` is the content type of the part, `;filename=` and `;headers=` say more about it: none is part of the value
          const value = v.replace(/(;\s*(type|filename|headers|encoder)=("[^"]*"|[^;]*(;\s*charset=[^;]*)?))+$/i, '');
          const type = /;\s*type=([^;]+(?:;\s*charset=[^;]*)?)/i.exec(v.slice(value.length))?.[1]?.trim();
          form.push({ key, ...(value.startsWith('@') ? { value: value.slice(1).replace(/^"(.*)"$/, '$1'), kind: 'file' as const } : { value, kind: 'text' as const }), ...(type ? { contentType: type } : {}) });
        }
        break;
      }
      case '-u':
      case '--user': {
        const u = val();
        const c = u.indexOf(':');
        auth = { type: 'basic', username: c >= 0 ? u.slice(0, c) : u, password: c >= 0 ? u.slice(c + 1) : '' };
        break;
      }
      case '--digest':
        digest = true;
        break;
      case '--basic':
        break;
      case '--aws-sigv4':
        // "aws:amz:<region>:<service>"
        sigv4 = val();
        break;
      case '-b':
      case '--cookie':
        for (const part of val().split(/;\s*/)) {
          const e = part.indexOf('=');
          if (e > 0) cookies.push({ key: part.slice(0, e), value: part.slice(e + 1) });
        }
        break;
      case '-A':
      case '--user-agent':
        headers.push({ key: 'User-Agent', value: val() });
        break;
      case '-e':
      case '--referer':
        headers.push({ key: 'Referer', value: val() });
        break;
      case '-G':
      case '--get':
        get = true;
        break;
      case '-I':
      case '--head':
        method = 'HEAD';
        break;
      case '-k':
      case '--insecure':
        settings.insecure = true;
        break;
      case '-L':
      case '--location':
        settings.followRedirects = true;
        break;
      case '--url':
        url = val();
        break;
      case '-x':
      case '--proxy':
        settings.proxy = val();
        break;
      case '--socks5':
      case '--socks5-hostname':
      case '--socks4':
      case '--socks4a':
        settings.proxy = `${{ '--socks5': 'socks5', '--socks5-hostname': 'socks5h', '--socks4': 'socks4', '--socks4a': 'socks4a' }[flag]}://${val().replace(/^[a-z0-9]+:\/\//i, '')}`;
        break;
      case '-m':
      case '--max-time':
        {
          const seconds = Number(val());
          if (seconds > 0) settings.timeoutMs = Math.round(seconds * 1000);
        }
        break;
      default:
        // options whose value is not part of the request: read past it, so it is never taken for the URL
        if (IGNORED_WITH_VALUE.has(flag)) val();
        else if (!a.startsWith('-') && !url) url = a;
      // other boolean flags (--compressed, -s, -v, -i …) are ignored
    }
  }
  if (!url) throw new ApsError('ValidationError', 'No URL found in the curl command');
  if (json) {
    if (!headers.some((h) => /^content-type$/i.test(h.key))) headers.push({ key: 'Content-Type', value: 'application/json' });
    if (!headers.some((h) => /^accept$/i.test(h.key))) headers.push({ key: 'Accept', value: 'application/json' });
  }

  // split query string into params
  let base = url;
  const params: KeyValue[] = [];
  const q = url.indexOf('?');
  if (q >= 0) {
    base = url.slice(0, q);
    for (const part of url.slice(q + 1).split('&')) {
      if (!part) continue;
      const e = part.indexOf('=');
      const dec = (x: string) => {
        try {
          return decodeURIComponent(x.replace(/\+/g, ' '));
        } catch {
          return x;
        }
      };
      params.push({ key: dec(e >= 0 ? part.slice(0, e) : part), value: dec(e >= 0 ? part.slice(e + 1) : '') });
    }
  }

  params.push(...urlQuery);

  let body: BodyConfig | undefined;
  const contentType = headers.find((h) => /^content-type$/i.test(h.key))?.value;
  // a body that is a file (`-d @body.json`, `-T file`) and nothing else: the file, never the text "@body.json"
  if (!get && !form.length && bodyFile !== undefined && (upload || parts.length === 1)) body = { type: 'binary', filePath: bodyFile, ...(contentType ? { contentType: contentType.split(';')[0]!.trim() } : {}) };
  else if (get) {
    params.push(...fieldsOf(parts));
  } else if (form.length) body = { type: 'multipart', fields: form };
  else if (urlencoded.length) {
    // `-d a=1 --data-urlencode "b=x y"` is one form body: every part is a field, in the order written
    body = { type: 'form-urlencoded', fields: fieldsOf(parts) };
    const i = headers.findIndex((h) => /^content-type$/i.test(h.key) && /x-www-form-urlencoded/i.test(h.value));
    if (i >= 0) headers.splice(i, 1);
  } else if (data.length) {
    const raw = data.join(json ? '' : '&'); // (several --json are one document, written one after the other)
    const ct = headers.find((h) => /^content-type$/i.test(h.key))?.value ?? '';
    if (/json/i.test(ct) || (!ct && /^\s*[{[]/.test(raw))) body = { type: 'json', content: prettyMaybe(raw) };
    else if (/x-www-form-urlencoded/i.test(ct) || (!ct && /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(raw)))
      body = {
        type: 'form-urlencoded',
        fields: raw.split('&').map((p) => {
          const e = p.indexOf('=');
          const dec = (x: string) => {
            try {
              return decodeURIComponent(x.replace(/\+/g, ' '));
            } catch {
              return x;
            }
          };
          return { key: dec(e >= 0 ? p.slice(0, e) : p), value: dec(e >= 0 ? p.slice(e + 1) : '') };
        }),
      };
    else if (/xml/i.test(ct)) body = { type: 'xml', content: raw };
    else body = { type: 'text', content: raw };
    // form bodies set their own content type
    if (body.type === 'form-urlencoded') {
      const i = headers.findIndex((h) => /^content-type$/i.test(h.key));
      if (i >= 0) headers.splice(i, 1);
    }
  }
  // -u with --digest / --aws-sigv4 is Digest or AWS Signature auth, not Basic
  if (auth?.type === 'basic' && digest) auth = { type: 'digest', username: auth.username, password: auth.password };
  if (auth?.type === 'basic' && sigv4) {
    const [, , region = '', service = ''] = sigv4.split(':');
    const session = headers.findIndex((h) => /^x-amz-security-token$/i.test(h.key));
    auth = { type: 'awsv4', accessKey: auth.username, secretKey: auth.password, region, service, ...(session >= 0 ? { sessionToken: headers[session]!.value } : {}) };
    if (session >= 0) headers.splice(session, 1);
  }
  if (bearerToken !== undefined && !auth) auth = { type: 'bearer', token: bearerToken };
  const bearer = headers.findIndex((h) => /^authorization$/i.test(h.key) && /^bearer\s/i.test(h.value));
  if (bearer >= 0 && !auth) {
    auth = { type: 'bearer', token: headers[bearer]!.value.replace(/^bearer\s+/i, '') };
    headers.splice(bearer, 1);
  }
  const leftOut = OMITTABLE_HEADERS.filter((n) => omit.some((o) => o.toLowerCase() === n.toLowerCase()) && !headers.some((h) => h.key.toLowerCase() === n.toLowerCase()));
  if (leftOut.length) settings.omitHeaders = leftOut;
  return {
    method: method ?? (upload ? 'PUT' : body ? 'POST' : 'GET'),
    url: base,
    params,
    headers,
    cookies: cookies.length ? cookies : undefined,
    auth: auth ?? { type: 'none' },
    body: body ?? { type: 'none' },
    settings: Object.keys(settings).length ? settings : undefined,
  };
}

/** The fields that `-d` text (encoded already: decoded here, since a field holds the plain value) and `--data-urlencode` values (plain, one field each) make. */
function fieldsOf(parts: Array<{ kind: 'data' | 'urlencode'; value: string }>): KeyValue[] {
  const dec = (x: string) => {
    try {
      return decodeURIComponent(x.replace(/\+/g, ' '));
    } catch {
      return x;
    }
  };
  const field = (x: string, read: (x: string) => string): KeyValue => {
    const e = x.indexOf('=');
    return { key: read(e >= 0 ? x.slice(0, e) : x), value: read(e >= 0 ? x.slice(e + 1) : '') };
  };
  return parts.flatMap((p) => (p.kind === 'urlencode' ? [field(p.value, (x) => x)] : p.value.split('&').filter(Boolean).map((x) => field(x, dec))));
}

function prettyMaybe(s: string): string {
  try {
    return prettyJsonText(s); // (a long number keeps its digits)
  } catch {
    return s;
  }
}
