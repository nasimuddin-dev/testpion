import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCode } from '../../packages/core/src/index.js';

/**
 * Review 2026-12-17, findings 4 and 5: a generated snippet must send the request it was made from, whatever the values
 * hold. The payloads are harmless on purpose (an `echo`, a variable name): where the interpreter is installed the snippet
 * is run by it, with the HTTP client replaced by one that writes down what it was given.
 */

// everything a shell, PowerShell, PHP, Ruby, Kotlin or cmd gives a meaning to; ends in a backslash
const HOSTILE = `it's "q" $HOME $(echo INJ) \`echo INJ\` #{1+1} {$x} \${y} & echo INJECTED | more %OS% %PATH:~0,3% %% ^ ! < > (p) \\"x\\" C:\\dir\\`;
const URL_ = 'https://api.test/items?filter=$top&a=%20b&c=d|e';
const BODY = `{"note":"line1\\nline2","q":"${'a"b'.replace(/"/g, '\\"')}","s":"& echo INJECTED %OS% $HOME \`x\` #{1+1} it's"}`;
const req = {
  method: 'POST',
  url: URL_,
  headers: [
    ['Content-Type', 'text/plain'],
    ['X-Hostile', HOSTILE],
  ] as Array<[string, string]>,
  body: BODY,
};
const multiline = { ...req, body: `first & echo INJECTED\nsecond "q" %OS%\n$third` };

const dir = mkdtempSync(join(tmpdir(), 'tp-codegen-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const has = (cmd: string, args: string[]) => {
  try {
    return spawnSync(cmd, args, { timeout: 15000, windowsHide: true }).status === 0;
  } catch {
    return false;
  }
};
const RUN = { timeout: 30000, windowsHide: true, encoding: 'utf8' as const };

/** Read a single-quoted PHP or Ruby literal that starts at `at` (the opening quote): its value and where it ends. */
function singleQuoted(code: string, at: number): { value: string; end: number } {
  expect(code[at]).toBe("'");
  let value = '';
  for (let i = at + 1; i < code.length; i++) {
    if (code[i] === '\\' && (code[i + 1] === '\\' || code[i + 1] === "'")) value += code[++i];
    else if (code[i] === "'") return { value, end: i + 1 };
    else value += code[i];
  }
  throw new Error('the literal is not closed');
}

describe('generated code: values never become code (review 2026-12-17 #4)', () => {
  it.runIf(process.platform === 'win32')('cmd: the arguments curl gets are the values, and nothing else runs', () => {
    const dump = join(dir, 'dump.cjs');
    writeFileSync(dump, `require('fs').writeFileSync(process.env.TP_OUT, JSON.stringify(process.argv.slice(2)));`);
    for (const [name, r] of [
      ['one line', req],
      ['several lines', multiline],
    ] as const) {
      const out = join(dir, `cmd-${name.replace(/ /g, '-')}.json`);
      const snippet = generateCode(r, 'curl-windows');
      expect(snippet.startsWith('curl ')).toBe(true);
      // the same command, with a program that writes its arguments down in place of curl
      const run = spawnSync('cmd.exe', ['/d', '/q'], { ...RUN, input: `"${process.execPath}" "${dump}" ${snippet.slice(5)}\nexit\n`, env: { ...process.env, TP_OUT: out } });
      expect(run.stdout, name).not.toMatch(/^INJECTED/m);
      const argv = JSON.parse(readFileSync(out, 'utf8')) as string[];
      expect(argv, name).toEqual(['--location', '--request', 'POST', URL_, '--header', 'Content-Type: text/plain', '--header', `X-Hostile: ${HOSTILE}`, '--data-raw', r.body]);
    }
  });

  it('cmd: every character cmd reads is escaped, a quote included, so no value is ever "inside quotes" for cmd', () => {
    const code = generateCode(req, 'curl-windows');
    // no & | < > outside a caret escape, and no bare double quote
    expect(code.replace(/\^[\s\S]/g, '')).not.toMatch(/[&|<>"]/);
    // a percent sign is followed by a caret: %OS% is not a variable any more
    expect(code).not.toMatch(/%[A-Za-z]/);
    // a method is text too
    expect(generateCode({ method: 'GET & echo INJECTED', url: 'https://api.test/', headers: [] }, 'curl-windows')).toContain('--request ^"GET ^& echo INJECTED^"');
    expect(generateCode({ method: "GET'; echo INJECTED; '", url: 'https://api.test/', headers: [] }, 'curl')).toContain(`--request 'GET'\\''; echo INJECTED; '\\'''`);
    expect(generateCode({ method: 'GET; echo INJECTED', url: 'https://api.test/', headers: [] }, 'httpie')).toContain(`http 'GET; echo INJECTED' `);
  });

  it.runIf(process.platform === 'win32' && has('powershell.exe', ['-NoProfile', '-Command', 'exit 0']))('PowerShell: Invoke-RestMethod gets the values, no variable or command is read', () => {
    for (const [name, r] of [
      ['one line', { ...req, headers: [...req.headers, ['X-Curly', 'a\u2019b \u2018$(echo INJ)\u2019']] as Array<[string, string]> }],
      ['several lines', multiline],
    ] as const) {
      const out = join(dir, `ps-${name.replace(/ /g, '-')}.json`);
      const shim = `function Invoke-RestMethod { param($Uri, $Method, $Headers, $Body) [IO.File]::WriteAllText($env:TP_OUT, (@{ Uri = $Uri; Method = $Method; Headers = $Headers; Body = $Body } | ConvertTo-Json -Compress)) }\n`;
      const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(shim + generateCode(r, 'powershell'), 'utf16le').toString('base64')], {
        ...RUN,
        env: { ...process.env, TP_OUT: out },
      });
      expect(run.status, `${name}: ${run.stderr}`).toBe(0);
      const got = JSON.parse(readFileSync(out, 'utf8').replace(/^\uFEFF/, '')) as { Uri: string; Method: string; Headers: Record<string, string>; Body: string };
      expect(got.Uri, name).toBe(URL_);
      expect(got.Method, name).toBe('POST');
      expect(got.Headers['X-Hostile'], name).toBe(HOSTILE);
      if (name === 'one line') expect(got.Headers['X-Curly']).toBe('a\u2019b \u2018$(echo INJ)\u2019');
      expect(got.Body, name).toBe(r.body);
    }
  });

  it('PowerShell: single-quoted strings only', () => {
    const code = generateCode(req, 'powershell');
    expect(code).toContain(`-Uri '${URL_}' -Method 'POST'`);
    expect(code).toContain(`'X-Hostile' = '${HOSTILE.replace(/'/g, "''")}'`);
    expect(code).not.toContain('"X-Hostile"');
    expect(code).not.toContain("@'");
    // a body that holds the end of a here-string stays one string
    expect(generateCode({ ...req, body: `a\n'@\nWrite-Output INJECTED\n@'\nb` }, 'powershell')).toContain(`$body = 'a\n''@\nWrite-Output INJECTED\n@''\nb'`);
  });

  it('PHP and Ruby: single-quoted strings, read back to the value', () => {
    const php = generateCode(req, 'php');
    expect(singleQuoted(php, php.indexOf('CURLOPT_URL => ') + 15)).toMatchObject({ value: URL_ });
    expect(singleQuoted(php, php.indexOf('CURLOPT_POSTFIELDS => ') + 22)).toMatchObject({ value: BODY });
    const phpHeader = singleQuoted(php, php.indexOf("'X-Hostile"));
    expect(phpHeader.value).toBe(`X-Hostile: ${HOSTILE}`);
    expect(php.slice(phpHeader.end, phpHeader.end + 2)).toBe(',\n');
    expect(php).not.toContain('"X-Hostile'); // not a double-quoted string, where PHP reads $HOME and {$x}

    const ruby = generateCode(req, 'ruby');
    expect(singleQuoted(ruby, ruby.indexOf('URI(') + 4)).toMatchObject({ value: URL_ });
    const rubyHeader = singleQuoted(ruby, ruby.indexOf("request['X-Hostile'] = ") + 23);
    expect(rubyHeader.value).toBe(HOSTILE);
    expect(ruby[rubyHeader.end]).toBe('\n');
    expect(singleQuoted(ruby, ruby.indexOf('request.body = ') + 15)).toMatchObject({ value: BODY });
    expect(ruby).not.toContain('request["X-Hostile"]'); // not a double-quoted string, where Ruby runs #{...}
  });

  it('Kotlin, Rust and Swift: only escapes the language has', () => {
    const odd = { method: 'POST', url: 'https://api.test/x', headers: [['X-Odd', 'a\fb\bc $d \\(e) \u2028']] as Array<[string, string]>, body: 'p\fq\br' };
    const kotlin = generateCode(odd, 'kotlin');
    expect(kotlin).toContain('"a\\u000cb\\bc \\$d \\\\(e) \\u2028"');
    expect(kotlin).not.toContain('\\f');
    for (const lang of ['rust', 'swift'] as const) {
      const code = generateCode(odd, lang);
      expect(code, lang).toContain('"a\\u{c}b\\u{8}c $d \\\\(e) \\u{2028}"');
      expect(code, lang).toContain('"p\\u{c}q\\u{8}r"');
      expect(code, lang).not.toMatch(/\\[fb]/);
    }
    // Rust: the method is a string turned into bytes (a byte string cannot hold what is not ASCII)
    expect(generateCode(odd, 'rust')).toContain('reqwest::Method::from_bytes("POST".as_bytes())?');
  });

  it('fetch: a file name with a line break stays inside its comment', () => {
    const code = generateCode({ method: 'POST', url: 'https://api.test/u', headers: [], form: [{ key: 'f', value: 'a.png\nconsole.log("INJECTED")', file: true }] }, 'fetch');
    expect(code).toContain('form.append("f", fileInput.files[0]); // a.png console.log("INJECTED")');
    expect(code.split('\n').filter((l) => l.startsWith('console.log("INJECTED")'))).toEqual([]);
  });
});

describe('generated code: the body that is sent is the body of the request (review 2026-12-17 #5)', () => {
  // a number a double cannot hold, a float that would lose its ".0", and an escape that would be rewritten
  const EXACT = '{"id":12345678901234567890,"price":1.0,"name":"caf\\u00e9"}';
  const json = { method: 'POST', url: 'https://api.test/orders', headers: [['Content-Type', 'application/json']] as Array<[string, string]>, body: EXACT };

  it('a JSON body that would change as an object literal is sent as its text', () => {
    expect(generateCode(json, 'fetch')).toContain(`body: ${JSON.stringify(EXACT)},`);
    expect(generateCode(json, 'fetch')).not.toContain('JSON.stringify(');
    expect(generateCode(json, 'axios')).toContain(`data: ${JSON.stringify(EXACT)},`);
    expect(generateCode(json, 'python')).toContain(`payload = ${JSON.stringify(EXACT)}.encode("utf-8")`);
    expect(generateCode(json, 'python')).toContain('data=payload');
    expect(generateCode(json, 'python-httpx')).not.toContain('json=payload');
    // a key the language would treat specially
    expect(generateCode({ ...json, body: '{"__proto__":{"admin":true}}' }, 'fetch')).toContain(`body: ${JSON.stringify('{"__proto__":{"admin":true}}')},`);
    // and a body that survives is still written as an object (readable)
    const plain = { ...json, body: '{"a": [1, 2.5, "x y"], "ok": true}' };
    expect(generateCode(plain, 'fetch')).toContain('body: JSON.stringify({');
    expect(generateCode(plain, 'python')).toContain('json=payload');
  });

  it('fetch: run by Node, the bytes sent are the bytes of the request', () => {
    const out = join(dir, 'fetch.json');
    const file = join(dir, 'fetch.mjs');
    writeFileSync(
      file,
      `import { writeFileSync } from 'node:fs';\nglobalThis.fetch = async (url, o) => { writeFileSync(process.env.TP_OUT, JSON.stringify({ url, body: o.body, headers: o.headers })); return { status: 200, text: async () => '' }; };\n${generateCode({ ...json, headers: [...json.headers, ['X-Hostile', HOSTILE]] }, 'fetch')}\n`,
    );
    const run = spawnSync(process.execPath, [file], { ...RUN, env: { ...process.env, TP_OUT: out } });
    expect(run.status, run.stderr).toBe(0);
    const got = JSON.parse(readFileSync(out, 'utf8'));
    expect(got.body).toBe(EXACT);
    expect(got.headers['X-Hostile']).toBe(HOSTILE);
  });

  it.runIf(has('python', ['--version']))('Python: run by Python, the bytes sent are the bytes of the request', () => {
    const pyDir = mkdtempSync(join(dir, 'py-'));
    // a stand-in for the requests package that writes down what it was asked to send
    writeFileSync(
      join(pyDir, 'requests.py'),
      [
        'import json, os',
        'class R:',
        '    status_code = 200',
        '    text = ""',
        'def request(method, url, headers=None, data=None, json=None, files=None):',
        '    body = data.decode("utf-8") if isinstance(data, bytes) else data',
        '    open(os.environ["TP_OUT"], "w", encoding="utf-8").write(__import__("json").dumps({"method": method, "url": url, "headers": headers, "data": body, "json": json}))',
        '    return R()',
        '',
      ].join('\n'),
    );
    const out = join(pyDir, 'out.json');
    writeFileSync(join(pyDir, 'snippet.py'), generateCode({ ...json, headers: [...json.headers, ['X-Hostile', HOSTILE]] }, 'python'));
    const run = spawnSync('python', [join(pyDir, 'snippet.py')], { ...RUN, cwd: pyDir, env: { ...process.env, TP_OUT: out, PYTHONIOENCODING: 'utf-8' } });
    expect(run.status, run.stderr).toBe(0);
    const got = JSON.parse(readFileSync(out, 'utf8'));
    expect(got.data).toBe(EXACT);
    expect(got.json).toBeNull();
    expect(got.headers['X-Hostile']).toBe(HOSTILE);
  });

  // PHP, Ruby and Go are on GitHub's Ubuntu machines (CI runs these there); a computer without them passes over them
  const SEEN = { method: 'POST', url: json.url, body: EXACT, hostile: HOSTILE };
  const hostile = { ...json, headers: [...json.headers, ['X-Hostile', HOSTILE]] as Array<[string, string]> };
  const runIn = (cmd: string, args: string[], out: string) => {
    const run = spawnSync(cmd, args, { ...RUN, timeout: 90_000, env: { ...process.env, TP_OUT: out } });
    expect(run.status, `${run.error ?? ''}${run.stderr}`).toBe(0);
    return JSON.parse(readFileSync(out, 'utf8')) as Record<string, string>;
  };

  it.runIf(has('php', ['--version']))('PHP: run by PHP, the request is the request', () => {
    const file = join(dir, 'snippet.php');
    // in a namespace of its own, curl_* are the functions written here
    const stub = `namespace Tp;\nfunction curl_init() { return 1; }\nfunction curl_setopt_array($c, $o) { $h = array_values(array_filter($o[CURLOPT_HTTPHEADER], fn($x) => str_starts_with($x, 'X-Hostile: '))); file_put_contents(getenv('TP_OUT'), json_encode(['method' => $o[CURLOPT_CUSTOMREQUEST], 'url' => $o[CURLOPT_URL], 'body' => $o[CURLOPT_POSTFIELDS], 'hostile' => substr($h[0], 11)])); }\nfunction curl_exec($c) { return ''; }\nfunction curl_close($c) {}\n`;
    const consts = `foreach (['CURLOPT_URL' => 1, 'CURLOPT_RETURNTRANSFER' => 2, 'CURLOPT_FOLLOWLOCATION' => 3, 'CURLOPT_CUSTOMREQUEST' => 4, 'CURLOPT_POSTFIELDS' => 5, 'CURLOPT_HTTPHEADER' => 6] as $k => $v) if (!defined($k)) define($k, $v);\n`;
    writeFileSync(file, generateCode(hostile, 'php').replace('<?php\n', () => `<?php\n${stub}${consts}`));
    expect(runIn('php', [file], join(dir, 'php.json'))).toEqual(SEEN);
  });

  it.runIf(has('ruby', ['--version']))('Ruby: run by Ruby, the request is the request', () => {
    const file = join(dir, 'snippet.rb');
    const stub = `require 'net/http'\nrequire 'json'\nclass Net::HTTP\n  def request(r)\n    File.write(ENV['TP_OUT'], JSON.generate({ method: r.method, url: r.uri.to_s, body: r.body, hostile: r['X-Hostile'] }))\n    Struct.new(:code, :read_body).new('200', '')\n  end\nend\n`;
    writeFileSync(file, stub + generateCode(hostile, 'ruby'));
    expect(runIn('ruby', [file], join(dir, 'ruby.json'))).toEqual(SEEN);
  });

  it.runIf(has('go', ['version']))('Go: run by Go, the request is the request', { timeout: 120_000 }, () => {
    const goDir = mkdtempSync(join(dir, 'go-'));
    writeFileSync(join(goDir, 'main.go'), generateCode(hostile, 'go'));
    const stub = ['package main', 'import (', '\t"encoding/json"', '\t"io"', '\t"net/http"', '\t"os"', '\t"strings"', ')', 'type down struct{}', 'func (down) RoundTrip(r *http.Request) (*http.Response, error) {', '\tb, _ := io.ReadAll(r.Body)', '\tj, _ := json.Marshal(map[string]string{"method": r.Method, "url": r.URL.String(), "body": string(b), "hostile": r.Header.Get("X-Hostile")})', '\tos.WriteFile(os.Getenv("TP_OUT"), j, 0o600)', '\treturn &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{}, Request: r}, nil', '}', 'func init() { http.DefaultClient.Transport = down{} }', ''];
    writeFileSync(join(goDir, 'stub.go'), stub.join('\n'));
    expect(runIn('go', ['run', join(goDir, 'main.go'), join(goDir, 'stub.go')], join(goDir, 'out.json'))).toEqual(SEEN);
  });

  it('a multipart form is in the snippet of every language, not silently left out', () => {
    const form = {
      method: 'POST',
      url: 'https://api.test/upload',
      headers: [['X-Trace', '1']] as Array<[string, string]>,
      form: [
        { key: 'title', value: 'A "report" $1' },
        { key: 'file', value: 'C:\\docs\\r.pdf', file: true },
      ],
    };
    const go = generateCode(form, 'go');
    expect(go).toContain('form := multipart.NewWriter(body)');
    expect(go).toContain('_ = form.WriteField("title", "A \\"report\\" $1")');
    expect(go).toContain('os.Open("C:\\\\docs\\\\r.pdf")');
    expect(go).toContain('http.NewRequest("POST", "https://api.test/upload", body)');
    expect(go).toContain('req.Header.Set("Content-Type", form.FormDataContentType())');
    for (const pkg of ['"bytes"', '"mime/multipart"', '"os"', '"path/filepath"']) expect(go, pkg).toContain(`\t${pkg}\n`);
    expect(go).not.toContain('"strings"');

    const axios = generateCode(form, 'axios');
    expect(axios).toContain('form.append("title", "A \\"report\\" $1");');
    expect(axios).toContain('form.append("file", new Blob([await readFile("C:\\\\docs\\\\r.pdf")]), "r.pdf");');
    expect(axios).toContain('  data: form,');

    const ruby = generateCode(form, 'ruby');
    expect(ruby).toContain(`request.set_form([['title', 'A "report" $1'], ['file', File.open('C:\\\\docs\\\\r.pdf')]], 'multipart/form-data')`);

    const rust = generateCode(form, 'rust');
    expect(rust).toContain('let form = reqwest::multipart::Form::new()\n    .text("title", "A \\"report\\" $1")\n    .file("file", "C:\\\\docs\\\\r.pdf")\n    .await?;');
    expect(rust).toContain('    .multipart(form)');

    const swift = generateCode(form, 'swift');
    expect(swift).toContain('part("title", Data("A \\"report\\" $1".utf8))');
    expect(swift).toContain('part("file", try Data(contentsOf: URL(fileURLWithPath: "C:\\\\docs\\\\r.pdf")), fileName: URL(fileURLWithPath: "C:\\\\docs\\\\r.pdf").lastPathComponent)');
    expect(swift).toContain('request.httpBody = body');

    // a text-only form needs no file imports
    const text = generateCode({ ...form, form: [form.form[0]!] }, 'go');
    expect(text).not.toContain('"os"');
    expect(generateCode({ ...form, form: [form.form[0]!] }, 'axios')).not.toContain('readFile');
  });

  it('Go: a body with a carriage return is an escaped string (a raw string drops it)', () => {
    expect(generateCode({ method: 'POST', url: 'https://api.test/x', headers: [], body: 'a\r\nb`c' }, 'go')).toContain('strings.NewReader("a\\r\\nb`c")');
    expect(generateCode({ method: 'POST', url: 'https://api.test/x', headers: [], body: 'a\nb' }, 'go')).toContain('strings.NewReader(`a\nb`)');
  });
});
