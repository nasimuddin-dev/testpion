import { describe, expect, it } from 'vitest';
import { runScript } from '../../packages/core/src/index.js';
import { selectionValue, type SelectionSource } from '../../packages/shared/src/index.js';

/** "Save to variable…" from selected text: the rule that is written finds the same place in the next answer, or none is written. */
const read = (expression: string | undefined, answer: { text?: string; headers?: Record<string, string>; cookies?: Record<string, string> }) => {
  const headers = Object.fromEntries(Object.entries(answer.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const tp = { response: { text: () => answer.text ?? '', json: () => JSON.parse(answer.text ?? 'null'), headers: { get: (n: string) => headers[n.toLowerCase()] } }, cookies: { get: (n: string) => answer.cookies?.[n] } };
  return new Function('tp', `return ${expression}`)(tp) as unknown;
};
const body = (text: string, before?: string): SelectionSource => {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { kind: 'body', text, json, before };
};

describe('selected text of a JSON body', () => {
  const text = '{"user":{"id":7,"name":"Ada"},"pets":[{"name":"Rex","tag":"Ada"}],"auth":"Bearer abc.def","token":"abc.def"}';
  it('is the field it is the value of', () => {
    expect(selectionValue('Rex', body(text, '0: name: "'))).toEqual({ name: 'name', value: 'Rex', read: 'tp.response.json().pets[0].name' });
    expect(selectionValue(' 7', body(text, '"id":'))).toMatchObject({ value: 7, read: 'tp.response.json().user.id' });
  });
  it('is told apart from an equal value by its key', () => {
    expect(selectionValue('Ada', body(text, '"tag": "'))?.read).toBe('tp.response.json().pets[0].tag');
    expect(selectionValue('"Ada"', body(text, '"name": '))?.read).toBe('tp.response.json().user.name');
  });
  it('is a pattern when only a part of a value is selected, also when another field has that value', () => {
    const v = selectionValue('abc.def', body(text, '"auth":"Bearer '))!;
    expect(v.read).toContain('tp.response.text()');
    expect(read(v.read, { text: text.replace('Bearer abc.def', 'Bearer new') })).toBe('new');
  });
});

describe('selected text of any other body', () => {
  const html = '<form>\n  <input name="csrf" value="a1/b2+c3">\n  <input name="next" value="/home">\n</form>\nOrder no. 4711 is ready';
  it.each([
    ['a1/b2+c3', '  <input name="csrf" value="', 'z9'],
    ['4711', 'Order no. ', '12'],
    ['/home', '  <input name="next" value="', '/x'],
  ])('%s is found again after it changed', (selected, before, next) => {
    const v = selectionValue(selected, body(html, before))!;
    expect(read(v.read, { text: html })).toBe(selected);
    expect(read(v.read, { text: html.replace(selected, next) })).toBe(next);
    expect(read(v.read, { text: 'something else' })).toBeUndefined();
  });
  it('keeps the value only where nothing says which one is meant', () => {
    expect(selectionValue('a', body('a a a'))).toEqual({ name: 'value', value: 'a' });
    expect(selectionValue('one\ntwo', body('x one\ntwo y'))?.read).toBeUndefined();
    expect(selectionValue('  ', body('x'))).toBeUndefined();
  });
  it('takes the second of two equal pieces by what stands before it', () => {
    const v = selectionValue('5', body('min=5;max=5;', 'min=5;max='))!;
    expect(v.name).toBe('max');
    expect(read(v.read, { text: 'min=5;max=9;' })).toBe('9');
  });
  it('is the whole body', () => expect(selectionValue('tok-1\n', body('tok-1\n'))).toMatchObject({ value: 'tok-1', read: 'tp.response.text().trim()' }));
  it('always reads back what was selected, or offers no rule', () => {
    const texts = [html, 'a/b/c\\d "e" (f) [g] {h} $i ^j\r\nk|l*m?n+o.p', 'x=1&y=2&x=3', '<a>1</a><a>2</a>'];
    let rules = 0;
    for (const text of texts)
      for (let i = 0; i < text.length; i++)
        for (const n of [1, 3, 8]) {
          const line = text.lastIndexOf('\n', i - 1) + 1;
          const v = selectionValue(text.slice(i, i + n), { kind: 'body', text, before: text.slice(line, i) });
          if (!v?.read) continue;
          rules++;
          expect(read(v.read, { text }), JSON.stringify(text.slice(i, i + n))).toBe(v.value);
        }
    expect(rules).toBeGreaterThan(200);
  });
});

describe('headers and cookies', () => {
  it('reads a whole header, or a part of it', () => {
    expect(selectionValue('abc', { kind: 'header', name: 'x-request-id', value: 'abc' })).toEqual({ name: 'xRequestId', value: 'abc', read: 'tp.response.headers.get("x-request-id")' });
    const v = selectionValue('42', { kind: 'header', name: 'location', value: 'https://api.test/orders/42?full=1', before: 'https://api.test/orders/' })!;
    expect(v.name).toBe('orders');
    expect(read(v.read, { headers: { Location: 'https://api.test/orders/77?full=1' } })).toBe('77');
    expect(read(v.read, {})).toBeUndefined();
  });
  it('reads a cookie', () => expect(selectionValue('s1', { kind: 'cookie', name: 'sid', value: 's1' })?.read).toBe('tp.cookies.get("sid")'));
});

it('runs in the script engine as it is written', async () => {
  const text = 'Order no. 4711 is ready';
  const v = selectionValue('4711', body(text, 'Order no. '))!;
  const script = `{ const found = ${v.read}; if (found) tp.environment.set('no', found); }\n{ const found = tp.response.headers.get("X-Id"); if (found) tp.environment.set('id', found); }\n{ const found = tp.cookies.get("none"); if (found) tp.environment.set('none', found); }`;
  const out = await runScript(script, { variables: {}, response: { status: 200, body: 'Order no. 12 is ready', headers: [['x-id', 'h1']] } } as never);
  expect(out.error).toBeUndefined();
  expect(JSON.stringify(out)).toContain('"no":"12"');
  expect(JSON.stringify(out)).toContain('"id":"h1"');
  expect(JSON.stringify(out)).not.toContain('"none"');
});

it('takes the whole of a long value the tree shows shortened', () => {
  const token = 'x'.repeat(900);
  expect(selectionValue(`${'x'.repeat(500)}…`, body(JSON.stringify({ token, short: 'x' }), 'token: "'))).toEqual({ name: 'token', value: token, read: 'tp.response.json().token' });
});
